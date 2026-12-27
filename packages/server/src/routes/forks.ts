/**
 * `POST /pages/:id/forks` (§7.10, D55, api/openapi.yaml › forks › forkPage).
 * The proposal routes come with #233.
 */
import { API_PREFIX, AwikiError, isId } from "@awiki/core";
import type { Context, Hono } from "hono";
import { type ForkInput, forkPage } from "../fork.js";
import { requireUser } from "../http/auth.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { idempotentWrite } from "../http/idempotent.js";
import { pageJson, versionJson } from "../http/page-json.js";
import { notFound, parseVersionSelector } from "../http/pages.js";
import { parseProvenance, parseSlug, writerOf } from "../http/publish-body.js";
import { addToFolder } from "../store/folders.js";
import { loadPageAccess } from "../store/pages.js";
import { assertCanChange, visibleFolder } from "./folders.js";
import { MAX_REQUEST_BYTES, rawJson } from "./pages.js";

const FIELDS = ["version", "space", "slug", "title", "folder", "provenance"];

const bad = (field: string, message: string, reason = "invalid") =>
  new AwikiError("invalid_argument", message, { details: { field, reason } });

/** `CreateForkRequest`; the body is optional, so an empty one is `{}`. */
async function forkBody(
  c: Context<AppEnv>,
): Promise<{ raw: string; input: ForkInput; folderId?: string }> {
  const length = Number(c.req.header("Content-Length") ?? "0");
  // rawJson refuses an oversized body unread; Hono keeps the text, so reading it twice is fine.
  const empty = length <= MAX_REQUEST_BYTES && (await c.req.text()).trim() === "";
  const { raw, body } = empty ? { raw: "", body: {} as Record<string, unknown> } : await rawJson(c);
  const unknown = Object.keys(body).filter((k) => !FIELDS.includes(k));
  if (unknown.length > 0) {
    throw new AwikiError("invalid_argument", `Unknown field: ${unknown.join(", ")}.`, {
      hint: `Send any of: ${FIELDS.join(", ")}.`,
      details: { field: unknown[0], reason: "unknown" },
    });
  }
  const input: ForkInput = { provenance: parseProvenance(body.provenance) };
  if (body.version !== undefined && body.version !== null) {
    if (typeof body.version !== "string") throw bad("version", "`version` must be a string.");
    input.version = parseVersionSelector(body.version);
  }
  const space = parseSlug(body.space, "space");
  if (space !== undefined) input.spaceName = space;
  const slug = parseSlug(body.slug);
  if (slug !== undefined) input.slug = slug;
  if (body.title !== undefined && body.title !== null) {
    if (typeof body.title !== "string" || body.title.length < 1 || body.title.length > 500)
      throw bad("title", "`title` must be a string of 1–500 characters.");
    input.title = body.title;
  }
  let folderId: string | undefined;
  if (body.folder !== undefined && body.folder !== null) {
    if (typeof body.folder !== "string" || !isId("folder", body.folder))
      throw bad("folder", "`folder` must be a folder id (fd_…).", "pattern");
    folderId = body.folder;
  }
  return { raw, input, ...(folderId ? { folderId } : {}) };
}

export function forkRoutes(app: Hono<AppEnv>, deps: AppDeps): void {
  app.post(`${API_PREFIX}/pages/:page_id/forks`, async (c) => {
    const auth = requireUser(c);
    const sourceId = c.req.param("page_id");
    const { raw, input, folderId } = await forkBody(c);
    const writer = writerOf(auth, input.provenance);
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: `POST /pages/${sourceId}/forks`, rawBody: raw },
      async (tx) => {
        const out = await forkPage(tx, writer, sourceId, input);
        if (folderId) {
          // After the source and the space are checked, so a bad folder says nothing
          // about them; the transaction undoes the fork if the folder is refused.
          const target = await visibleFolder(tx, auth.actor, folderId);
          if (target.space.id !== out.space.id) {
            // `reason` stays one docs/errors.md already lists; the message says why.
            throw bad("folder", `The folder is not in ${out.space.name}, where the fork goes.`);
          }
          assertCanChange(auth.actor, target.space, target.access);
          await addToFolder(tx, target.folder.id, out.page.id, auth.user.id);
        }
        const loaded = await loadPageAccess(tx, auth.actor, out.page.id);
        if (!loaded) throw notFound(out.page.id);
        return {
          status: 201,
          body: {
            page: await pageJson(tx, deps.config, auth.actor, loaded.page, loaded.access),
            version: await versionJson(tx, out.version, {
              actor: auth.actor,
              access: loaded.access,
            }),
            forked_from: out.forkedFrom,
            ...(out.missingAssets.length > 0 ? { missing_assets: out.missingAssets } : {}),
          },
        };
      },
    );
  });
}
