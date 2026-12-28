/**
 * Merge proposal notifications (D55): a new proposal tells the target's owner
 * and followers, a decision tells whoever proposed it. Whether they may see
 * the proposal now (`proposalViewDenial`) is checked with the rest of access
 * in `list.ts`, through the fork id returned here.
 */
import {
  type Actor,
  type MergeProposalState,
  type PageAccess,
  proposalViewDenial,
} from "@awiki/core";
import type { MergeProposalsTable } from "../db/schema.js";
import type { Ctx } from "../store/context.js";
import { loadPageAccess } from "../store/pages.js";

/**
 * Whether `actor` may see a proposal from `forkId` to `targetId` now
 * (`proposalViewDenial`), with each page's access loaded once per listing.
 * Proposal notifications are shown only while it says yes (D55).
 */
export function proposalSeer(ctx: Ctx, actor: Actor) {
  const cache = new Map<string, Promise<PageAccess | null>>();
  const access = (id: string) => {
    let p = cache.get(id);
    if (!p) {
      p = loadPageAccess(ctx, actor, id).then((l) => l?.access ?? null);
      cache.set(id, p);
    }
    return p;
  };
  return async (targetId: string, forkId: string): Promise<boolean> => {
    const target = await access(targetId);
    return target !== null && proposalViewDenial(actor, target, await access(forkId)) === null;
  };
}

export interface ProposalNotice {
  kind: "merge_proposal" | "merge_proposal_result";
  proposal: { id: string; state: MergeProposalState };
  text: string | null;
  forkId: string;
}

/** The proposals named by a chunk of events, by id. */
export async function proposalsNamed(
  ctx: Ctx,
  ids: string[],
): Promise<Map<string, MergeProposalsTable>> {
  const rows = ids.length
    ? await ctx.q.selectFrom("merge_proposals").selectAll().where("id", "in", ids).execute()
    : [];
  return new Map(rows.map((p) => [p.id, p]));
}

/** What a `merge_proposal.*` event tells `userId`, if anything. `mine`: they own or follow the target. */
export function proposalNotice(
  type: string,
  data: Record<string, unknown>,
  p: MergeProposalsTable | undefined,
  userId: string,
  mine: boolean,
): ProposalNotice | null {
  if (!p) return null;
  const about = { proposal: { id: p.id, state: p.state }, forkId: p.fork_page_id };
  if (type === "merge_proposal.created")
    return mine ? { kind: "merge_proposal", text: p.note, ...about } : null;
  const decided = data.state === "accepted" || data.state === "rejected";
  if (type === "merge_proposal.updated" && decided && p.proposed_by === userId)
    return { kind: "merge_proposal_result", text: p.closed_note, ...about };
  return null;
}
