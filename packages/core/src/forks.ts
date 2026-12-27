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
 * States in which `GET` still describes the head (D55): its title, hash, size
 * and `head.assets`. Once rejected or withdrawn these are `null`. An accepted
 * head keeps them (it is the next proposal's merge base), but only what
 * `HEAD_CONTENT_STATES` and `shownHeadAssets` allow is served.
 */
export const HEAD_SHOWN_STATES = [
  "open",
  "accepted",
] as const satisfies readonly MergeProposalState[];

export function showsHead(state: MergeProposalState): boolean {
  return (HEAD_SHOWN_STATES as readonly string[]).includes(state);
}

/**
 * States in which the head's body is served (`compare`, `content`): only while
 * the proposal is open. Once it is closed, accepted included, those routes
 * answer `409 proposal_state`: what an accept took is in the target's version,
 * and what the reviewer left out of it is not shown to the target's present and
 * future editors any more (D55).
 */
export const HEAD_CONTENT_STATES = ["open"] as const satisfies readonly MergeProposalState[];

export function showsHeadContent(state: MergeProposalState): boolean {
  return (HEAD_CONTENT_STATES as readonly string[]).includes(state);
}

/**
 * The assets a proposal lists in `head.assets` and serves at
 * `/merge-proposals/{id}/assets/{asset_id}` (D55), or null when it serves none:
 *
 * - `open`: every asset the head version shows (its `version_assets`).
 * - `accepted`: only those of them that the version accepting made or kept
 *   (`result`) shows too, so an asset the reviewer left out stops being
 *   reachable.
 * - `rejected`, `withdrawn`: none (`null`; the route answers `409
 *   proposal_state`).
 *
 * Order follows `headAssets`. `resultAssets` is ignored unless accepted.
 */
export function shownHeadAssets(
  state: MergeProposalState,
  headAssets: readonly string[],
  resultAssets: readonly string[],
): string[] | null {
  if (state === "open") return [...headAssets];
  if (state === "accepted") {
    const inResult = new Set(resultAssets);
    return headAssets.filter((a) => inResult.has(a));
  }
  return null;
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
