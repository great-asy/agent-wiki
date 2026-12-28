/**
 * The hourly cleanup's step for merge proposals (§18.4, D55): rejected and
 * withdrawn proposals go `CLOSED_PROPOSAL_RETENTION_DAYS` after they closed,
 * the same 30 days a deleted page waits before it is purged, so a proposal
 * withdrawn by deleting its fork (gone with the fork's purge) and one
 * withdrawn by hand at the same time disappear in the same hour. Open and
 * accepted proposals stay while both pages exist (the purge removes them).
 */
import { CLOSED_PROPOSAL_RETENTION_DAYS } from "@awiki/core";
import type { Ctx } from "../store/context.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export const CLOSED_PROPOSAL_RETENTION_MS = CLOSED_PROPOSAL_RETENTION_DAYS * DAY_MS;

/** Deletes up to `limit` closed proposals past their days; returns how many. */
export async function deleteClosedProposals(ctx: Ctx, now: number, limit: number): Promise<number> {
  const cutoff = now - CLOSED_PROPOSAL_RETENTION_MS;
  const ids = ctx.q
    .selectFrom("merge_proposals")
    .select("id")
    .where("state", "in", ["rejected", "withdrawn"])
    .where("closed_at", "<=", cutoff)
    .limit(limit);
  // The outer DELETE repeats the condition, as the other steps do.
  const r = await ctx.q
    .deleteFrom("merge_proposals")
    .where("id", "in", ids)
    .where("state", "in", ["rejected", "withdrawn"])
    .where("closed_at", "<=", cutoff)
    .executeTakeFirst();
  return Number(r.numDeletedRows);
}
