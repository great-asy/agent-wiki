/**
 * Proposing, moving the head, rejecting and withdrawing (§7.10, D55).
 * Accepting is `accept.ts`. Each runs inside the caller's write transaction,
 * with its `merge_proposal.*` event.
 *
 * Nothing here grants access to anyone, on either page.
 */
import {
  type Actor,
  AwikiError,
  canSeeForkSource,
  newId,
  proposalDecideDenial,
  proposalUpdateDenial,
  proposeDenial,
  type VersionRef,
  type WithdrawAnswer,
  withdrawOutcome,
} from "@awiki/core";
import { sql } from "kysely";
import type { MergeProposalsTable, PagesTable } from "../db/schema.js";
import { denialError, notFound, resolveVersion } from "../http/pages.js";
import type { Writer } from "../publish.js";
import type { Ctx } from "../store/context.js";
import { appendEvent } from "../store/events.js";
import { loadPageAccess, pageAccessMap } from "../store/pages.js";
import { getVersion } from "../store/versions.js";
import { assertMergeable, proposalDenialError, staleHead } from "./errors.js";
import { type LoadedProposal, loadProposal, mergeBase, stateConflict } from "./load.js";

/**
 * `merge_proposal.created` / `.updated` on the target (D55): ids, state and
 * version refs only, never the fork, a title, a body or a note. `auditActor`
 * is the real actor of a withdrawal caused by deleting the fork; it stays in
 * the outbox row and `eventJson` never serializes it.
 */
export async function proposalEvent(
  ctx: Ctx,
  row: MergeProposalsTable,
  o: { created?: boolean; actorId: string; auditActor?: string },
): Promise<void> {
  const head = await getVersion(ctx, row.head_version_id);
  const result = row.result_version_id ? await getVersion(ctx, row.result_version_id) : undefined;
  await appendEvent(ctx, {
    type: o.created ? "merge_proposal.created" : "merge_proposal.updated",
    pageId: row.target_page_id,
    actorId: o.actorId,
    payload: {
      page: row.target_page_id,
      proposal: row.id,
      state: row.state,
      head: head ? { id: head.id, number: head.number } : null,
      ...(result ? { result: { id: result.id, number: result.number } } : {}),
      ...(o.auditActor ? { audit_actor: o.auditActor } : {}),
    },
  });
}

const getRow = (ctx: Ctx, id: string) =>
  ctx.q.selectFrom("merge_proposals").selectAll().where("id", "=", id).executeTakeFirstOrThrow();

function sourceUnavailable(forkId: string): AwikiError {
  return new AwikiError(
    "conflict",
    `${forkId} has no source page you can propose to: it isn't a fork, or its source isn't available to you.`,
    {
      hint: "Proposals go to the page a fork was made from, and only while you can read it.",
      next: [`awiki get ${forkId}`],
      details: { reason: "fork_source_unavailable" },
    },
  );
}

function noChanges(): AwikiError {
  return new AwikiError("invalid_argument", "This version adds nothing to the merge base.", {
    hint: "Publish your changes on the fork first, then propose the new version.",
    details: { field: "head", reason: "no_changes" },
  });
}

async function openProposalOf(ctx: Ctx, forkId: string) {
  return ctx.q
    .selectFrom("merge_proposals")
    .select(["id", "state"])
    .where("fork_page_id", "=", forkId)
    .where("state", "=", "open")
    .executeTakeFirst();
}

function proposalOpen(open: { id: string; state: string }): AwikiError {
  return new AwikiError("conflict", `This fork already has an open proposal, ${open.id}.`, {
    hint: "Move its head instead of proposing again.",
    next: [`awiki proposal update ${open.id} --head <N>`],
    details: { reason: "proposal_open", proposal: { id: open.id, state: open.state } },
  });
}

/** `POST /pages/:fork/merge-proposals`. */
export async function createProposal(
  ctx: Ctx,
  w: Writer,
  forkId: string,
  input: { head?: VersionRef; note?: string },
): Promise<MergeProposalsTable> {
  const fork = await loadPageAccess(ctx, w.actor, forkId);
  if (!fork) throw notFound(forkId);
  const denial = proposeDenial(w.actor, fork.access);
  if (denial) throw denialError(denial, fork.page);
  const lineage = await ctx.q
    .selectFrom("page_forks")
    .selectAll()
    .where("page_id", "=", fork.page.id)
    .executeTakeFirst();
  const source = lineage ? await loadPageAccess(ctx, w.actor, lineage.source_page_id) : null;
  // One answer whether it isn't a fork, or its source is deleted, purged or unreadable.
  if (!lineage || !canSeeForkSource(w.actor, source?.access ?? null))
    throw sourceUnavailable(fork.page.id);
  const head = await resolveVersion(ctx, fork.page, input.head);
  assertMergeable(head);
  if (ctx.dialect === "pg") {
    await ctx.q
      .selectFrom("pages")
      .select("id")
      .where("id", "=", fork.page.id)
      .forUpdate()
      .execute();
  }
  const open = await openProposalOf(ctx, fork.page.id);
  if (open) throw proposalOpen(open);
  const now = ctx.now();
  const base = (await mergeBase(ctx, fork.page.id, { id: "", at: now })).version;
  if (base.body_sha256 === head.body_sha256 && base.title === head.title && base.kind === head.kind)
    throw noChanges();
  const row: MergeProposalsTable = {
    id: newId("merge_proposal"),
    fork_page_id: fork.page.id,
    target_page_id: lineage.source_page_id,
    head_version_id: head.id,
    state: "open",
    note: input.note ?? null,
    proposed_by: w.actor.userId,
    token_id: w.tokenId,
    closed_by: null,
    closed_note: null,
    closed_at: null,
    result_version_id: null,
    created_at: now,
    updated_at: now,
  };
  // The fork's row lock (taken above) queues proposers of one fork, so the
  // partial unique index is only a second line of defence here.
  await ctx.q.insertInto("merge_proposals").values(row).execute();
  await proposalEvent(ctx, row, { created: true, actorId: w.actor.userId });
  return row;
}

/** Loads a proposal for a write and applies `deny`, answering as an unknown id where it says so. */
async function forWrite(
  ctx: Ctx,
  actor: Actor,
  id: string,
  deny: typeof proposalUpdateDenial,
): Promise<LoadedProposal> {
  const loaded = await loadProposal(ctx, actor, id, { lock: true });
  if (!loaded) throw proposalDenialError(id, { code: "not_found" });
  const denial = deny(actor, loaded.target.access, loaded.fork?.access ?? null);
  if (denial) throw proposalDenialError(id, denial);
  return loaded;
}

/** `PATCH /merge-proposals/:id`: a newer head and/or a new note. */
export async function updateProposal(
  ctx: Ctx,
  w: Writer,
  id: string,
  input: { head?: VersionRef; note?: string },
): Promise<LoadedProposal> {
  const loaded = await forWrite(ctx, w.actor, id, proposalUpdateDenial);
  const { row } = loaded;
  if (row.state !== "open") throw await stateConflict(ctx, row);
  const set: Partial<MergeProposalsTable> = { updated_at: ctx.now() };
  if (input.head !== undefined) {
    const fork = loaded.fork as NonNullable<LoadedProposal["fork"]>;
    const head = await resolveVersion(ctx, fork.page, input.head);
    const current = (await getVersion(ctx, row.head_version_id)) as { number: number };
    if (head.number <= current.number) {
      throw new AwikiError(
        "invalid_argument",
        `The head can only move forward: v${head.number} is not newer than v${current.number}.`,
        {
          hint: "Publish a new version on the fork, then move the head to it.",
          details: { field: "head", reason: "head_not_newer" },
        },
      );
    }
    assertMergeable(head);
    set.head_version_id = head.id;
  }
  if (input.note !== undefined) set.note = input.note;
  const r = await ctx.q
    .updateTable("merge_proposals")
    .set(set)
    .where("id", "=", row.id)
    .where("state", "=", "open")
    .executeTakeFirst();
  const updated = await getRow(ctx, row.id);
  // Closed by someone else since the lookup: nothing changed, no event.
  if (Number(r.numUpdatedRows) !== 1) throw await stateConflict(ctx, updated);
  await proposalEvent(ctx, updated, { actorId: w.actor.userId });
  return { ...loaded, row: updated };
}

/** `POST /merge-proposals/:id/reject`. */
export async function rejectProposal(
  ctx: Ctx,
  w: Writer,
  id: string,
  input: { head: string; note?: string },
): Promise<LoadedProposal> {
  const loaded = await forWrite(ctx, w.actor, id, proposalDecideDenial);
  const { row } = loaded;
  if (row.state !== "open") throw await stateConflict(ctx, row);
  if (row.head_version_id !== input.head) throw await staleHead(ctx, row);
  const now = ctx.now();
  const r = await ctx.q
    .updateTable("merge_proposals")
    .set({
      state: "rejected",
      closed_by: w.actor.userId,
      closed_note: input.note ?? null,
      closed_at: now,
      updated_at: now,
    })
    .where("id", "=", row.id)
    .where("state", "=", "open")
    .executeTakeFirst();
  const updated = await getRow(ctx, row.id);
  if (Number(r.numUpdatedRows) !== 1) throw await stateConflict(ctx, updated);
  await proposalEvent(ctx, updated, { actorId: w.actor.userId });
  return { ...loaded, row: updated };
}

/**
 * `POST /merge-proposals/:id/withdraw` (`withdrawOutcome`).
 *
 * D55, "What is left: timing": past the 401/403 checks (which don't look at
 * the id), every path does the same work, whatever `id` names (nothing, a
 * malformed id, or a proposal in any state on a live or deleted target):
 *
 * 1. one `SELECT` of the proposal row, without a lock, also for a malformed id;
 * 2. one access query for two pages (`pageAccessMap`): the proposal's target
 *    and fork, or for an id that names nothing two ids that name no page, so
 *    the statement and its parameters have the same shape;
 * 3. one conditional `UPDATE … WHERE id AND state = 'open' AND <withdraws>`.
 *    `<withdraws>` is a constant, so when it is false Postgres scans and
 *    locks nothing. When it is true (the caller manages the fork and it was
 *    open) the `UPDATE` takes the row lock, and only then can the call wait
 *    for a concurrent accept or reject; nobody else ever waits on that lock.
 *    "Scans and locks nothing" holds for Postgres only. SQLite has no row
 *    locks: every transaction here runs one at a time on the one connection
 *    (`transaction()` in `store/tx.ts`), and a write locks the whole database
 *    file, so every path already waits the same way and the constant changes
 *    nothing about locking there.
 *
 * What still differs, and is not removed here: steps 1 and 2 find rows or
 * don't (index hits, not extra statements), and a call that withdraws also
 * writes the event (D55 accepts that bit, for the fork's managers only).
 * Callers who see the proposal get 200/403/409 and are then loaded in full.
 */
export async function withdrawProposal(
  ctx: Ctx,
  w: Writer,
  id: string,
  input: { note?: string },
): Promise<{ answer: WithdrawAnswer; row: MergeProposalsTable | null }> {
  const actor = w.actor;
  const early = withdrawOutcome(actor, null);
  if (early.answer.status !== 204) return { answer: early.answer, row: null };
  const found = await ctx.q
    .selectFrom("merge_proposals")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
  const ids: [string, string] = found
    ? [found.target_page_id, found.fork_page_id]
    : [`${id}#target`, `${id}#fork`];
  const access = await pageAccessMap(ctx, actor, ids);
  const target = access.get(ids[0]);
  const outcome = withdrawOutcome(
    actor,
    found && target ? { state: found.state, target, fork: access.get(ids[1]) ?? null } : null,
  );
  const now = ctx.now();
  const r = await ctx.q
    .updateTable("merge_proposals")
    .set({
      state: "withdrawn",
      closed_by: actor.userId,
      closed_note: input.note ?? null,
      closed_at: now,
      updated_at: now,
    })
    .where("id", "=", id)
    .where("state", "=", "open")
    .where(sql<boolean>`${outcome.withdrawn ? 1 : 0} = 1`)
    .executeTakeFirst();
  if (Number(r.numUpdatedRows) === 1) {
    const updated = await getRow(ctx, id);
    await proposalEvent(ctx, updated, { actorId: actor.userId });
    return { answer: outcome.answer, row: updated };
  }
  if (outcome.answer.status === 200 && found) {
    // Closed by someone else between the lookup and the update.
    throw await stateConflict(ctx, await getRow(ctx, id));
  }
  return { answer: outcome.answer, row: outcome.answer.status === 204 ? null : (found ?? null) };
}

/**
 * Deleting a fork withdraws its open proposal in the same transaction (D55):
 * `closed_by` and the event's actor are the fork's owner, with no note, so it
 * looks like a withdrawal by hand. The real deleter is kept only as the
 * outbox row's `audit_actor` (§16.6), never serialized.
 */
export async function withdrawOnForkDelete(
  ctx: Ctx,
  fork: PagesTable,
  deleterId: string,
): Promise<void> {
  const open = await openProposalOf(ctx, fork.id);
  if (!open) return;
  const now = ctx.now();
  const r = await ctx.q
    .updateTable("merge_proposals")
    .set({
      state: "withdrawn",
      closed_by: fork.owner_id,
      closed_note: null,
      closed_at: now,
      updated_at: now,
    })
    .where("id", "=", open.id)
    .where("state", "=", "open")
    .executeTakeFirst();
  if (Number(r.numUpdatedRows) !== 1) return;
  await proposalEvent(ctx, await getRow(ctx, open.id), {
    actorId: fork.owner_id,
    auditActor: deleterId,
  });
}
