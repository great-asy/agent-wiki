/**
 * Accepting a merge proposal (§7.10 pseudocode, D55): a publish on the target
 * as the caller, in one transaction with the state change. Never overwrites
 * silently (hard rule 4): the head the caller reviewed and the target version
 * they merged with must both still be current, and there is no `force`.
 *
 * Without `content` the server's merge is published (`unchanged`,
 * `fast_forward`, `clean`); a `conflict` is `409 merge_conflict` with a count.
 * With `content` (the reviewer's resolution) that body is published as it is;
 * the title and kind still merge as one-line fields. A conflict is resolved
 * from `compare`'s regions and `content?which=merged` (`splitMerge` /
 * `resolveMerge` in core): region by region in the reader, or in a file with
 * `awiki proposal pull --merged` and `accept --file`.
 */
import { AwikiError, assetRefs, proposalDecideDenial, type VersionRef } from "@awiki/core";
import { type BlobStore, sha256Hex } from "../blobs/index.js";
import type { PagesTable, VersionsTable } from "../db/schema.js";
import type { StoredBody, Writer } from "../publish.js";
import { storeBody } from "../publish.js";
import { linkAssets } from "../store/assets.js";
import { recordBlob } from "../store/blobs.js";
import type { Ctx } from "../store/context.js";
import { appendEvent } from "../store/events.js";
import { getPage, loadPageAccess } from "../store/pages.js";
import { appendVersion, getVersion, type Provenance } from "../store/versions.js";
import { assertMergeable, proposalDenialError, staleHead } from "./errors.js";
import { type LoadedProposal, loadProposal, stateConflict, versionAssetIds } from "./load.js";
import { type MergeSides, mergeNow, mergeSides } from "./merge.js";
import { proposalEvent } from "./write.js";

export interface AcceptInput {
  head: string;
  baseVersion: string;
  /** The caller's resolved body, published as it is (D55). */
  content?: string;
  title?: string;
  note?: string;
  closedNote?: string;
  provenance: Record<string, unknown>;
}

export interface AcceptOutcome {
  loaded: LoadedProposal;
  page: PagesTable;
  version: VersionsTable;
  unchanged: boolean;
  missingAssets: string[];
}

const ref = (v: VersionRef & { id: string; number: number }) => ({ id: v.id, number: v.number });

function mergeConflict(
  id: string,
  sides: MergeSides,
  conflicts: number,
  field: "body" | "title" | "kind",
): AwikiError {
  const { live, head } = sides;
  const what =
    field === "body"
      ? `${conflicts} conflict${conflicts === 1 ? "" : "s"}`
      : field === "title"
        ? "the title changed on both sides"
        : "the kind changed on both sides";
  const file = `merged.${live.kind === "md" ? "md" : "html"}`;
  const accept = `awiki proposal accept ${id} --head ${head.id} --base ${live.id}`;
  return new AwikiError("conflict", `${id} doesn't merge cleanly into v${live.number}: ${what}.`, {
    hint:
      field === "title"
        ? "Accept again with the title you want (`--title`)."
        : field === "body"
          ? "Pull the merge, resolve the conflicts, then accept with the resolved file."
          : "Pull the merge with conflict markers to see what conflicts; ask the fork's managers to merge the target's changes into a new head, then compare again.",
    next:
      field === "title"
        ? [`${accept} --title <title>`]
        : field === "body"
          ? [`awiki proposal pull ${id} --merged --out ${file}`, `${accept} --file ${file}`]
          : [`awiki proposal pull ${id} --merged --out ${file}`],
    details: {
      reason: "merge_conflict",
      proposal: { id, state: "open" },
      conflicts,
      live: { id: live.id, number: live.number },
      field,
    },
  });
}

async function staleBase(ctx: Ctx, id: string, page: PagesTable, given: string) {
  const [base, live] = await Promise.all([
    getVersion(ctx, given),
    page.live_version_id ? getVersion(ctx, page.live_version_id) : undefined,
  ]);
  return new AwikiError(
    "conflict",
    `The target changed since you compared: its live version is v${live?.number ?? "?"}.`,
    {
      hint: "Compare again against the new live version, then accept with it as --base.",
      next: [`awiki proposal show ${id} --compare`],
      details: {
        reason: "stale_base",
        base: base && base.page_id === page.id ? ref(base) : null,
        live: live ? ref(live) : null,
      },
    },
  );
}

/** The proposal, if `w` may decide it and the head and live version are the ones given. */
async function decidable(
  ctx: Ctx,
  w: Writer,
  id: string,
  input: AcceptInput,
  lock: boolean,
): Promise<LoadedProposal> {
  const loaded = await loadProposal(ctx, w.actor, id, { lock });
  if (!loaded) throw proposalDenialError(id, { code: "not_found" });
  const denial = proposalDecideDenial(w.actor, loaded.target.access, loaded.fork?.access ?? null);
  if (denial) throw proposalDenialError(id, denial);
  const { row, target } = loaded;
  if (row.state !== "open") throw await stateConflict(ctx, row);
  if (row.head_version_id !== input.head) throw await staleHead(ctx, row);
  if (target.page.live_version_id !== input.baseVersion)
    throw await staleBase(ctx, id, target.page, input.baseVersion);
  return loaded;
}

/** What accepting would publish: the body, title and kind, or that nothing changes. */
interface Plan {
  sides: MergeSides;
  text: string;
  title: string;
  kind: VersionsTable["kind"];
  unchanged: boolean;
}

async function plan(
  ctx: Ctx,
  blobs: BlobStore,
  loaded: LoadedProposal,
  input: AcceptInput,
): Promise<Plan> {
  const id = loaded.row.id;
  const sides = await mergeSides(ctx, loaded);
  assertMergeable(sides.head);
  assertMergeable(sides.live, "base_version");
  const outcome = await mergeNow(blobs, sides, id);
  // With `content` the caller has resolved the body; the body's conflicts are settled.
  if (input.content === undefined && outcome.conflicts.length > 0)
    throw mergeConflict(id, sides, outcome.conflicts.length, "body");
  if (outcome.kind.conflict) throw mergeConflict(id, sides, 0, "kind");
  if (outcome.title.conflict && input.title === undefined)
    throw mergeConflict(id, sides, 0, "title");
  const text = input.content ?? outcome.text;
  const title = input.title ?? outcome.title.merged ?? sides.live.title;
  const kind = outcome.kind.merged ?? sides.live.kind;
  const unchanged =
    text === outcome.texts.live && title === sides.live.title && kind === sides.live.kind;
  return { sides, text, title, kind, unchanged };
}

/**
 * Before the transaction, as a publish runs `storeBody` before its own: the
 * body accepting will publish, stored. `content` is stored as given (`413`
 * over the limit, as for a publish). Without it, a read-only pass makes the
 * merge the transaction will make and stores that; whatever this pass would
 * refuse is left to the transaction to answer, so it answers nothing itself.
 * Null when there is nothing to store first.
 */
export async function prepareAccept(
  ctx: Ctx,
  blobs: BlobStore,
  w: Writer,
  id: string,
  input: AcceptInput,
): Promise<StoredBody | null> {
  if (input.content !== undefined) return storeBody(blobs, input.content);
  try {
    const p = await plan(ctx, blobs, await decidable(ctx, w, id, input, false), input);
    return p.unchanged ? null : await storeBody(blobs, p.text);
  } catch (err) {
    if (err instanceof AwikiError) return null;
    throw err;
  }
}

/** `POST /merge-proposals/:id/accept`. Run in a transaction, after `prepareAccept`. */
export async function acceptProposal(
  ctx: Ctx,
  blobs: BlobStore,
  w: Writer,
  id: string,
  input: AcceptInput,
  stored: StoredBody | null,
): Promise<AcceptOutcome> {
  const loaded = await decidable(ctx, w, id, input, true);
  const { row, target } = loaded;
  const { sides, text, title, kind, unchanged } = await plan(ctx, blobs, loaded, input);

  let version: VersionsTable;
  let missingAssets: string[] = [];
  if (unchanged) {
    version = sides.live;
  } else {
    // The merge is a function of the head and live version checked above, so
    // what `prepareAccept` stored matches; storing here is only for a merge
    // that pass couldn't make (the proposal changed in between).
    const body =
      stored && stored.sha256 === sha256Hex(new TextEncoder().encode(text))
        ? stored
        : await storeBody(blobs, text);
    await recordBlob(ctx, body.sha256, body.bytes.byteLength);
    version = await appendVersion(ctx, target.page, {
      kind,
      title,
      bodySha256: body.sha256,
      bodySize: body.bytes.byteLength,
      note: input.note ?? null,
      authorId: w.actor.userId,
      tokenId: w.tokenId,
      baseVersionId: input.baseVersion,
      forced: false,
      // The accepter only, and the proposal's id: never the fork or the proposer (D55).
      provenance: {
        ...input.provenance,
        actor_id: w.actor.userId,
        token_id: w.tokenId,
        via: w.via,
        forced: false,
        merge_proposal: row.id,
      } as Provenance,
    });
    missingAssets = await showAssets(ctx, w, target.page, version.id, row.head_version_id, body);
    await appendEvent(ctx, {
      type: "page.published",
      pageId: target.page.id,
      actorId: w.actor.userId,
      payload: {
        page: target.page.id,
        version: ref(version),
        note: version.note,
        forced: false,
        unchanged: false,
      },
    });
  }

  const now = ctx.now();
  const r = await ctx.q
    .updateTable("merge_proposals")
    .set({
      state: "accepted",
      result_version_id: version.id,
      closed_by: w.actor.userId,
      closed_note: input.closedNote ?? null,
      closed_at: now,
      updated_at: now,
    })
    .where("id", "=", row.id)
    .where("state", "=", "open")
    .executeTakeFirst();
  const updated = await ctx.q
    .selectFrom("merge_proposals")
    .selectAll()
    .where("id", "=", row.id)
    .executeTakeFirstOrThrow();
  if (Number(r.numUpdatedRows) !== 1) throw await stateConflict(ctx, updated);
  await proposalEvent(ctx, updated, { actorId: w.actor.userId });
  const page = (await getPage(ctx, target.page.id)) as PagesTable;
  const access = (await loadPageAccess(ctx, w.actor, page.id))?.access ?? target.access;
  return {
    loaded: { ...loaded, row: updated, target: { page, access } },
    page,
    version,
    unchanged,
    missingAssets,
  };
}

/**
 * The new version shows what its body names that the accepter can read (D44)
 * and, besides, what it names of the head's assets (D55 amends D44): the
 * proposer disclosed those by proposing. Nothing is copied or charged.
 */
async function showAssets(
  ctx: Ctx,
  w: Writer,
  page: PagesTable,
  versionId: string,
  headId: string,
  body: { bytes: Uint8Array },
): Promise<string[]> {
  const named = assetRefs(new TextDecoder().decode(body.bytes));
  const missing = await linkAssets(ctx, w.actor, page, versionId, named);
  if (missing.length === 0) return [];
  const carried = new Set(await versionAssetIds(ctx, headId));
  const shown = missing.filter((a) => carried.has(a));
  if (shown.length > 0) {
    await ctx.q
      .insertInto("version_assets")
      .values(shown.map((asset_id) => ({ version_id: versionId, asset_id })))
      .onConflict((oc) => oc.columns(["version_id", "asset_id"]).doNothing())
      .execute();
  }
  return missing.filter((a) => !carried.has(a));
}
