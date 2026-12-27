import {
  type Actor,
  API_PREFIX,
  AwikiError,
  isId,
  type KbChange,
  type KbChanges,
  type KbUpsert,
  NAME_PATTERN,
} from "@awiki/core";
import type { Hono } from "hono";
import { sql } from "kysely";
import { publicPages } from "../captions/service.js";
import { passKey } from "../config.js";
import { signKbCursor, verifyKbCursor } from "../content/pass.js";
import { requireScope } from "../http/auth.js";
import { pageLimit } from "../http/body.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { RENDERER } from "../rendition.js";
import { type SearchScope, scopeIds } from "../search/query.js";
import type { Ctx } from "../store/context.js";
import { listFolders } from "../store/folders.js";
import { baseline, type Mount, saveCheckpoint, stale } from "../store/kb-checkpoints.js";
import { hashSecret } from "../store/secrets.js";
import { transaction } from "../store/tx.js";
import { visibleFolder } from "./folders.js";

const CURSOR_TTL = 15 * 60 * 1000;

async function currentPages(
  ctx: Ctx,
  actor: Actor,
  scope: string,
  publicUrl: string,
  captionProvider?: string,
): Promise<KbUpsert[]> {
  const filters: SearchScope = {};
  const folder = isId("folder", scope);
  if (folder) {
    try {
      const { space } = await visibleFolder(ctx, actor, scope);
      const folders = await listFolders(ctx, space.id);
      const root = folders.find((f) => f.id === scope);
      if (!root) return [];
      filters.folderIds = folders
        .filter((f) => f.id === scope || f.path.startsWith(`${root.path}/`))
        .map((f) => f.id);
    } catch (error) {
      if (error instanceof AwikiError && error.code === "not_found") return [];
      throw error;
    }
  }
  let query = ctx.q
    .selectFrom("pages")
    .innerJoin("spaces", "spaces.id", "pages.space_id")
    .innerJoin("versions", "versions.id", "pages.live_version_id")
    .leftJoin("renditions", "renditions.version_id", "versions.id")
    .where("pages.id", "in", scopeIds(ctx, actor, filters))
    .select([
      "pages.id",
      "pages.slug",
      "pages.title",
      "pages.updated_at",
      "spaces.name",
      "versions.id as version",
      "versions.number",
      "versions.kind",
      "renditions.renderer",
      "renditions.markdown_sha256",
      "renditions.data_sha256",
    ])
    .orderBy("pages.id");
  if (!folder) query = query.where("spaces.name", "=", scope);
  const withRevision = captionProvider
    ? query
        .leftJoin("rendition_captions as c", (j) =>
          j
            .onRef("c.version_id", "=", "versions.id")
            .on("c.provider", "=", captionProvider)
            .on("pages.id", "in", publicPages(ctx)),
        )
        .select("c.revision as captionRevision")
    : query.select(sql<null>`null`.as("captionRevision"));
  return (await withRevision.execute()).map((r) => ({
    type: "upsert",
    page: r.id,
    version: { id: r.version, number: r.number },
    address: `awiki://${r.name}/${r.slug}`,
    url: new URL(`/p/${r.id}`, publicUrl).href,
    title: r.title,
    updated_at: r.updated_at,
    // Ordinary pages render identically before and after the cache fills. Apps
    // acquire their browser-rendered Markdown asynchronously at the same version.
    rendition_revision:
      (r.kind === "app" && r.renderer !== null
        ? hashSecret(JSON.stringify([r.renderer, r.markdown_sha256, r.data_sha256]))
        : RENDERER) + (r.captionRevision ? `+captions.${r.captionRevision}` : ""),
  }));
}

export function changesRoutes(app: Hono<AppEnv>, deps: AppDeps) {
  app.get(`${API_PREFIX}/changes`, async (c) => {
    c.header("Cache-Control", "no-store");
    const auth = requireScope(c, "read");
    const scope = c.req.query("scope");
    if (!scope || !(isId("folder", scope) || NAME_PATTERN.test(scope))) {
      throw new AwikiError("invalid_argument", "Supply a space name or folder id.", {
        details: { field: "scope" },
      });
    }
    const credential = auth.token?.id ?? auth.session?.id;
    if (!credential) throw new AwikiError("unauthenticated", "A credential is required.");
    const mount: Mount = { user: auth.user.id, credential, scope };
    const since = c.req.query("since");
    const cursor = c.req.query("cursor");
    const limit = pageLimit(c);
    const key = passKey(deps.config);
    const { previous, pages, now } = await transaction(
      deps.db,
      async (ctx) => {
        // Folder visibility, subtree and pages must describe the same database snapshot.
        if (ctx.dialect === "pg")
          await sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`.execute(ctx.q);
        return {
          previous: await baseline(ctx, mount, since),
          pages: await currentPages(
            ctx,
            auth.actor,
            scope,
            deps.config.publicUrl,
            deps.captions?.fingerprint,
          ),
          now: ctx.now(),
        };
      },
      deps.clock,
    );
    const manifest = Object.fromEntries(
      pages.map((item) => [item.page, hashSecret(JSON.stringify(item))]),
    );
    const serialized = JSON.stringify(manifest);
    const digest = hashSecret(serialized);
    const binding = hashSecret(
      JSON.stringify([mount.user, credential, scope, since ?? null, digest]),
    );
    const continuation = cursor === undefined ? null : verifyKbCursor(key, cursor, now);
    if (cursor !== undefined && continuation?.binding !== binding) throw stale("cursor");

    const changes: KbChange[] = pages.filter((item) => previous[item.page] !== manifest[item.page]);
    for (const page of Object.keys(previous)) {
      if (!Object.hasOwn(manifest, page)) changes.push({ type: "remove", page });
    }
    changes.sort((a, b) => (a.page < b.page ? -1 : a.page > b.page ? 1 : 0));
    const offset = continuation?.offset ?? 0;
    const items = changes.slice(offset, offset + limit);
    let response: KbChanges;
    if (offset + items.length < changes.length) {
      response = {
        items,
        checkpoint: null,
        next_cursor: signKbCursor(key, {
          binding,
          offset: offset + items.length,
          exp: continuation?.exp ?? now + CURSOR_TTL,
        }),
      };
    } else {
      const checkpoint =
        since !== undefined && changes.length === 0
          ? since
          : await transaction(
              deps.db,
              (ctx) => saveCheckpoint(ctx, mount, key, serialized, digest),
              deps.clock,
            );
      response = { items, next_cursor: null, checkpoint };
    }
    return c.json(response);
  });
}
