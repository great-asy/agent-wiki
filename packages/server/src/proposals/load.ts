/**
 * Loading merge proposals and turning them into the API's `MergeProposal`
 * (§7.10, D55). Who sees one is decided only by `proposalViewDenial` and its
 * siblings in `core/permissions-forks.ts` (hard rule 6); what each state shows
 * by `showsHead` and `shownHeadAssets` in `core/forks.ts`.
 *
 * A proposal names its fork only to callers who can read the fork. Everything
 * here that could tell someone a proposal exists answers like an unknown id.
 */
import {
  type Actor,
  AwikiError,
  canRead,
  type Denial,
  isId,
  type PageAccess,
  proposalViewDenial,
  shownHeadAssets,
  showsHead,
} from "@awiki/core";
import type { MergeProposalsTable, PagesTable, VersionsTable } from "../db/schema.js";
import { userRef } from "../http/serialize.js";
import type { Ctx } from "../store/context.js";
import { loadPageAccess } from "../store/pages.js";
import { getUser } from "../store/users.js";
import { getVersion } from "../store/versions.js";

export interface LoadedSide {
  page: PagesTable;
  access: PageAccess;
}

export interface LoadedProposal {
  row: MergeProposalsTable;
  target: LoadedSide;
  /** Null only if the fork's row is gone, which a purge never leaves behind. */
  fork: LoadedSide | null;
}

export function proposalNotFound(id: string): AwikiError {
  return new AwikiError("not_found", `No merge proposal ${id} that you can see.`, {
    hint: "Check the id. Proposals are shown to the target page's editors and to the fork's managers who can read the target.",
  });
}

function scopeError(denial: Denial): AwikiError {
  const need = denial.code === "forbidden" ? denial.need : "read";
  return new AwikiError("forbidden", `This token lacks the \`${need}\` scope.`, {
    hint: `Create a token that includes ${need} (\`awiki token create --scopes …\`), or sign in with \`awiki login <url>\`.`,
    details: { need, reason: "scope" },
  });
}

/** The row and both pages, or null for an id that names nothing. `lock`: `FOR UPDATE` on Postgres. */
export async function loadProposal(
  ctx: Ctx,
  actor: Actor,
  id: string,
  o: { lock?: boolean } = {},
): Promise<LoadedProposal | null> {
  if (!isId("merge_proposal", id)) return null;
  let q = ctx.q.selectFrom("merge_proposals").selectAll().where("id", "=", id);
  if (o.lock && ctx.dialect === "pg") q = q.forUpdate();
  const row = await q.executeTakeFirst();
  if (!row) return null;
  const target = await loadPageAccess(ctx, actor, row.target_page_id);
  if (!target) return null;
  const fork = await loadPageAccess(ctx, actor, row.fork_page_id);
  return { row, target, fork };
}

/**
 * The proposal if `actor` may see it (`proposalViewDenial`); otherwise the
 * error an unknown id gets, or `403 scope` for a token without `read`.
 */
export async function viewProposal(
  ctx: Ctx,
  actor: Actor,
  id: string,
  o: { lock?: boolean } = {},
): Promise<LoadedProposal> {
  const loaded = await loadProposal(ctx, actor, id, o);
  if (!loaded) throw proposalNotFound(id);
  const denial = proposalViewDenial(actor, loaded.target.access, loaded.fork?.access ?? null);
  if (denial?.code === "forbidden" && denial.reason === "scope") throw scopeError(denial);
  if (denial) throw proposalNotFound(id);
  return loaded;
}

export interface MergeBase {
  version: VersionsTable;
  on: "target" | "fork";
}

/**
 * The merge base (D55): the head of the fork's newest proposal accepted before
 * `before` (on the fork), or the fork's pinned source version (on the target).
 * Computed, never stored. On purpose not the target version accepting made.
 */
export async function mergeBase(
  ctx: Ctx,
  forkId: string,
  before: { id: string; at: number },
): Promise<MergeBase> {
  const accepted = await ctx.q
    .selectFrom("merge_proposals")
    .select("head_version_id")
    .where("fork_page_id", "=", forkId)
    .where("state", "=", "accepted")
    .where("id", "!=", before.id)
    .where("closed_at", "<=", before.at)
    .orderBy("closed_at", "desc")
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();
  if (accepted) {
    const v = await getVersion(ctx, accepted.head_version_id);
    if (v) return { version: v, on: "fork" };
  }
  const lineage = await ctx.q
    .selectFrom("page_forks")
    .select("source_version_id")
    .where("page_id", "=", forkId)
    .executeTakeFirstOrThrow();
  return {
    version: (await getVersion(ctx, lineage.source_version_id)) as VersionsTable,
    on: "target",
  };
}

export const baseOf = (ctx: Ctx, row: MergeProposalsTable) =>
  mergeBase(ctx, row.fork_page_id, { id: row.id, at: row.created_at });

/** The assets a version shows (its `version_assets`), deleted ones left out, by id. */
export async function versionAssetIds(ctx: Ctx, versionId: string): Promise<string[]> {
  const rows = await ctx.q
    .selectFrom("version_assets as va")
    .innerJoin("assets as a", "a.id", "va.asset_id")
    .select("a.id")
    .where("va.version_id", "=", versionId)
    .where("a.deleted_at", "is", null)
    .orderBy("a.id")
    .execute();
  return rows.map((r) => r.id);
}

/** `head.assets` as the proposal's state has it (`shownHeadAssets`), or null. */
export async function shownAssets(ctx: Ctx, row: MergeProposalsTable): Promise<string[] | null> {
  if (row.state === "rejected" || row.state === "withdrawn") return null;
  const head = await versionAssetIds(ctx, row.head_version_id);
  const result =
    row.state === "accepted" && row.result_version_id
      ? await versionAssetIds(ctx, row.result_version_id)
      : [];
  return shownHeadAssets(row.state, head, result);
}

/** `409 conflict`, `proposal_state`: it isn't open (or no longer serves its head). */
export async function stateConflict(
  ctx: Ctx,
  row: MergeProposalsTable,
  o: { serving?: boolean } = {},
): Promise<AwikiError> {
  const result = row.result_version_id ? await getVersion(ctx, row.result_version_id) : undefined;
  const proposal = {
    id: row.id,
    state: row.state,
    ...(result ? { result: { id: result.id, number: result.number } } : {}),
  };
  const what = o.serving ? "its head is no longer shown" : "it is no longer open";
  return new AwikiError("conflict", `${row.id} was ${row.state}: ${what}.`, {
    hint:
      row.state === "accepted"
        ? "What it brought is in the target's version."
        : "The fork's managers may propose again.",
    next:
      row.state === "accepted" && result
        ? [`awiki pull ${row.target_page_id}@${result.id}`]
        : [`awiki proposal show ${row.id}`],
    details: { reason: "proposal_state", proposal },
  });
}

async function locator(ctx: Ctx, page: PagesTable) {
  const space = await ctx.q
    .selectFrom("spaces")
    .select("name")
    .where("id", "=", page.space_id)
    .executeTakeFirst();
  return { id: page.id, address: `awiki://${space?.name ?? "unknown"}/${page.slug}` };
}

async function userJson(ctx: Ctx, id: string | null) {
  if (id === null) return null;
  const u = await getUser(ctx, id);
  return u ? userRef(u) : { id, handle: "unknown", display_name: "Unknown user", avatar_url: null };
}

/** `MergeProposal` for a caller who may see it. Names the fork only if they can read it. */
export async function proposalJson(ctx: Ctx, actor: Actor, loaded: LoadedProposal) {
  const { row, target, fork } = loaded;
  const [head, base, result, assets] = await Promise.all([
    getVersion(ctx, row.head_version_id) as Promise<VersionsTable>,
    baseOf(ctx, row),
    row.result_version_id ? getVersion(ctx, row.result_version_id) : undefined,
    shownAssets(ctx, row),
  ]);
  const shown = showsHead(row.state);
  return {
    id: row.id,
    state: row.state,
    target: await locator(ctx, target.page),
    fork: fork && canRead(actor, fork.access) ? await locator(ctx, fork.page) : null,
    base: { id: base.version.id, number: base.version.number, on: base.on },
    head: {
      id: head.id,
      number: head.number,
      kind: head.kind,
      title: shown ? head.title : null,
      sha256: shown ? head.body_sha256 : null,
      size: shown ? head.body_size : null,
      assets,
      created_at: head.created_at,
    },
    proposed_by: await userJson(ctx, row.proposed_by),
    note: row.note,
    closed_by: await userJson(ctx, row.closed_by),
    closed_note: row.closed_note,
    closed_at: row.closed_at,
    result: result ? { id: result.id, number: result.number } : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export type ProposalJson = Awaited<ReturnType<typeof proposalJson>>;
