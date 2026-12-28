/**
 * Forking (§7.10, D55): one version of a page copied into a new private page
 * owned by the caller. Everything here runs in one transaction, so a refused
 * or failed fork leaves nothing behind (no page, version, lineage row, asset
 * row, folder place or event).
 *
 * Who may fork is `forkDenial` (core/permissions-forks.ts); who is shown the
 * source afterwards is `canSeeForkSource` (`forkSourceJson`, below).
 */
import {
  type Actor,
  AwikiError,
  canSeeForkSource,
  FORKABLE_KINDS,
  forkDenial,
  isForkableKind,
  isId,
  readDenial,
  type VersionRef,
} from "@awiki/core";
import type { PagesTable, SpacesTable, VersionsTable } from "./db/schema.js";
import { denialError, notFound, resolveVersion } from "./http/pages.js";
import { chooseSlug, type Writer } from "./publish.js";
import type { Ctx } from "./store/context.js";
import { appendEvent } from "./store/events.js";
import { getPage, insertPage, loadPageAccess, pageAccessMap } from "./store/pages.js";
import { getPersonalSpace, getSpace, getSpaceByName, spaceRole } from "./store/spaces.js";
import { appendVersion, type Provenance } from "./store/versions.js";

export interface ForkInput {
  /** The base; the live version when absent. */
  version?: VersionRef;
  /** The destination; the caller's personal space when absent. */
  spaceName?: string;
  slug?: string;
  /** Version 1's title; the base's when absent. */
  title?: string;
  /** Client-supplied provenance, already validated (`parseProvenance`). */
  provenance: Record<string, unknown>;
}

export interface ForkSourceRef {
  page: { id: string; address: string };
  version: { id: string; number: number };
}

export interface ForkOutcome {
  page: PagesTable;
  version: VersionsTable;
  space: SpacesTable;
  forkedFrom: ForkSourceRef;
  /** Assets the base showed that the fork can't, because they were deleted since. */
  missingAssets: string[];
}

/** `POST /pages/:id/forks`. Run in a transaction. */
export async function forkPage(
  ctx: Ctx,
  w: Writer,
  sourceId: string,
  input: ForkInput,
): Promise<ForkOutcome> {
  // The source first: whoever can't read it learns nothing else (§12.9).
  const loaded = isId("page", sourceId) ? await loadPageAccess(ctx, w.actor, sourceId) : null;
  if (!loaded) throw notFound(sourceId);
  const read = readDenial(w.actor, loaded.access);
  if (read) throw denialError(read, loaded.page);
  const source = loaded.page;
  const base = await resolveVersion(ctx, source, input.version);
  if (!isForkableKind(base.kind)) {
    throw new AwikiError(
      "invalid_argument",
      `Pages of kind ${base.kind} can't be forked; only ${FORKABLE_KINDS.join(", ")} can.`,
      {
        hint:
          base.kind === "app"
            ? "Web app pages can't be forked. Ask the owner for the source, or publish your own build with `awiki publish <dir> --app`."
            : "Fork a version of another kind.",
        details: { field: "version", reason: "unsupported_kind", kind: base.kind },
      },
    );
  }

  const space = input.spaceName
    ? await getSpaceByName(ctx, input.spaceName)
    : await getPersonalSpace(ctx, w.actor.userId);
  if (!space) {
    throw new AwikiError("not_found", `No space named ${input.spaceName}.`, {
      hint: "List your spaces with `awiki space list`.",
    });
  }
  const role = await spaceRole(ctx, space, w.actor.userId);
  const denial = forkDenial(w.actor, loaded.access, {
    id: space.id,
    kind: space.kind,
    ownerId: space.owner_id,
    role,
  });
  if (denial?.code === "forbidden" && denial.need === "write") {
    throw new AwikiError("forbidden", `You can't create pages in ${space.name}.`, {
      hint: "Fork into your personal space (leave out --space), or ask a space admin to make you an editor.",
      details: { need: "write", ...(denial.reason ? { reason: denial.reason } : {}) },
    });
  }
  if (denial) throw denialError(denial, source);

  const title = input.title ?? base.title;
  const slug = await chooseSlug(ctx, space, input.slug, title, `awiki fork ${source.id}`);
  const created = await insertPage(ctx, {
    spaceId: space.id,
    slug,
    title,
    kind: base.kind,
    ownerId: w.actor.userId,
    visibility: "private",
  });
  // Reader settings travel with the copy; sharing settings don't (D55).
  await ctx.q
    .updateTable("pages")
    .set({ display: source.display })
    .where("id", "=", created.id)
    .execute();
  const version = await appendVersion(
    ctx,
    { ...created, display: source.display },
    {
      kind: base.kind,
      title,
      // The same body by hash: no bytes are copied (the blob row exists for the base).
      bodySha256: base.body_sha256,
      bodySize: base.body_size,
      note: null,
      authorId: w.actor.userId,
      tokenId: w.tokenId,
      baseVersionId: null,
      forced: false,
      // The caller's provenance only: version 1 never names the source (D55).
      provenance: {
        ...input.provenance,
        actor_id: w.actor.userId,
        token_id: w.tokenId,
        via: w.via,
        forced: false,
      } as Provenance,
    },
  );
  const missingAssets = await showBaseAssets(ctx, base.id, version.id);
  await ctx.q
    .insertInto("page_forks")
    .values({
      page_id: created.id,
      source_page_id: source.id,
      source_version_id: base.id,
      created_by: w.actor.userId,
      created_at: ctx.now(),
    })
    .execute();
  // On the fork only, without the source: the source is not told (D55).
  await appendEvent(ctx, {
    type: "page.created",
    pageId: created.id,
    actorId: w.actor.userId,
    payload: {
      page: created.id,
      version: { id: version.id, number: version.number },
      note: null,
    },
  });
  const sourceSpace = await getSpace(ctx, source.space_id);
  return {
    page: (await getPage(ctx, created.id)) as PagesTable,
    version,
    space,
    forkedFrom: {
      page: { id: source.id, address: `awiki://${sourceSpace?.name ?? "unknown"}/${source.slug}` },
      version: { id: base.id, number: base.number },
    },
    missingAssets,
  };
}

/**
 * The fork's version 1 shows exactly the assets the base shows (D44, D55):
 * the caller can read them through the base, so nothing new is given. None is
 * copied or moved, and none counts against the destination's quota. Ones
 * deleted since are left out and returned.
 */
async function showBaseAssets(ctx: Ctx, baseId: string, versionId: string): Promise<string[]> {
  const rows = await ctx.q
    .selectFrom("version_assets as va")
    .innerJoin("assets as a", "a.id", "va.asset_id")
    .select(["a.id", "a.deleted_at"])
    .where("va.version_id", "=", baseId)
    .orderBy("a.id")
    .execute();
  const shown = rows.filter((r) => r.deleted_at === null).map((r) => r.id);
  if (shown.length > 0) {
    await ctx.q
      .insertInto("version_assets")
      .values(shown.map((asset_id) => ({ version_id: versionId, asset_id })))
      .execute();
  }
  return rows.filter((r) => r.deleted_at !== null).map((r) => r.id);
}

/**
 * `Page.forked_from` (D55): the source and the pinned base, only while `actor`
 * can read the source now (`canSeeForkSource`); `null` otherwise, exactly as
 * for a page that isn't a fork. So a reader of a shared fork never learns that
 * a private, deleted or purged source exists (hard rule 9).
 */
export async function forkSourceJson(
  ctx: Ctx,
  actor: Actor,
  pageId: string,
): Promise<ForkSourceRef | null> {
  return (await forkSourcesJson(ctx, actor, [pageId])).get(pageId) ?? null;
}

/** Ids per `… in (…)`. */
const BATCH = 500;

/**
 * `forkSourceJson` for a whole list: a fixed number of queries per 500 pages
 * (lineage, then the sources' access, rows, spaces and bases only if any is a
 * fork), not several per page. Pages missing from the map show `null`.
 */
export async function forkSourcesJson(
  ctx: Ctx,
  actor: Actor,
  pageIds: Iterable<string>,
): Promise<Map<string, ForkSourceRef>> {
  const ids = [...new Set(pageIds)];
  const out = new Map<string, ForkSourceRef>();
  for (let i = 0; i < ids.length; i += BATCH) {
    const lineage = await ctx.q
      .selectFrom("page_forks")
      .select(["page_id", "source_page_id", "source_version_id"])
      .where("page_id", "in", ids.slice(i, i + BATCH))
      .execute();
    if (lineage.length === 0) continue;
    const access = await pageAccessMap(
      ctx,
      actor,
      lineage.map((r) => r.source_page_id),
    );
    const seen = lineage.filter((r) =>
      canSeeForkSource(actor, access.get(r.source_page_id) ?? null),
    );
    if (seen.length === 0) continue;
    const sources = await ctx.q
      .selectFrom("pages as p")
      .innerJoin("spaces as s", "s.id", "p.space_id")
      .select(["p.id", "p.slug", "s.name as space"])
      .where(
        "p.id",
        "in",
        seen.map((r) => r.source_page_id),
      )
      .execute();
    const bases = await ctx.q
      .selectFrom("versions")
      .select(["id", "number"])
      .where(
        "id",
        "in",
        seen.map((r) => r.source_version_id),
      )
      .execute();
    const sourceById = new Map(sources.map((s) => [s.id, s]));
    const baseById = new Map(bases.map((b) => [b.id, b]));
    for (const r of seen) {
      const source = sourceById.get(r.source_page_id);
      const base = baseById.get(r.source_version_id);
      if (!source || !base) continue;
      out.set(r.page_id, {
        page: { id: source.id, address: `awiki://${source.space}/${source.slug}` },
        version: { id: base.id, number: base.number },
      });
    }
  }
  return out;
}
