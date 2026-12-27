/**
 * Forks and merge proposals: the shared constants (design §7.10, D55). Who may
 * do what is in `permissions-forks.ts`; the three-way merge is `merge3` in
 * `diff/` (D15). The schema is migration 0024, the wire shapes are
 * `api/openapi.yaml`, and `test/contract.test.ts` keeps them equal to these.
 */
import type { PageKind } from "./rendition/types.js";

/**
 * Kinds whose versions can be forked and merged in v0.7. A fork copies one
 * version's body by hash, so any text body could be copied; `app` is left out
 * because its body is a manifest of files that count against a space quota
 * and have no line-based merge (D55, "Needs a decision"). A version of
 * another kind is `400 invalid_argument` with `reason: "unsupported_kind"`,
 * and nothing is created.
 */
export const FORKABLE_KINDS = ["html", "md", "slides"] as const satisfies readonly PageKind[];
export type ForkableKind = (typeof FORKABLE_KINDS)[number];

export function isForkableKind(kind: string): kind is ForkableKind {
  return (FORKABLE_KINDS as readonly string[]).includes(kind);
}

/**
 * A proposal is `open` until it is accepted or rejected (by an editor of the
 * target) or withdrawn (by a manager of the fork, or by deleting the fork).
 * The three closed states are final: a new proposal is made instead.
 */
export const MERGE_PROPOSAL_STATES = ["open", "accepted", "rejected", "withdrawn"] as const;
export type MergeProposalState = (typeof MERGE_PROPOSAL_STATES)[number];

/**
 * States in which a proposal still shows its head's content (D55): the head's
 * title, hash, size and assets in `GET`, and the `compare`, `content` and
 * `assets` routes. Once rejected or withdrawn, the fork's content is no longer
 * shown to anyone through the proposal (those routes answer `409
 * proposal_state`); an accepted head stays, since what it brought is in the
 * target already and it is the next proposal's merge base.
 */
export const HEAD_SHOWN_STATES = [
  "open",
  "accepted",
] as const satisfies readonly MergeProposalState[];

export function showsHead(state: MergeProposalState): boolean {
  return (HEAD_SHOWN_STATES as readonly string[]).includes(state);
}

/**
 * Rejected and withdrawn proposals are deleted this long after they closed
 * (§18.4): the same 30 days a deleted page waits in the trash, so a proposal
 * withdrawn by deleting its fork and later gone with the fork's purge looks the
 * same as one withdrawn by hand (D55). Accepted proposals are kept while both
 * pages exist: the newest one is the fork's merge base.
 */
export const CLOSED_PROPOSAL_RETENTION_DAYS = 30;

/**
 * How a proposal's head would merge into the target's live version now
 * (`GET /merge-proposals/{id}/compare`):
 *
 * - `unchanged`: the head adds nothing the live version doesn't have.
 * - `fast_forward`: the target hasn't changed since the merge base; the head is
 *   taken as it is.
 * - `clean`: both changed and `merge3` merged them without conflicts.
 * - `conflict`: `merge3` found conflicts; accepting needs resolved `content`.
 */
export const MERGE_STATUSES = ["unchanged", "fast_forward", "clean", "conflict"] as const;
export type MergeStatus = (typeof MERGE_STATUSES)[number];

/** Limits (D18 style): the proposer's note, and the note of whoever closes it. */
export const MERGE_PROPOSAL_NOTE_MAX = 2000;
export const MERGE_PROPOSAL_CLOSED_NOTE_MAX = 500;
