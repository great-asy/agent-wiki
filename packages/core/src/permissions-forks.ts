/**
 * Who may fork a page, see where a fork came from, and propose, see, change
 * and decide merge proposals (design §12.11, D55).
 *
 * These are built only from the predicates of `permissions.ts` (`readDenial`,
 * `editDenial`, `manageDenial`, `canCreateIn`, `accessLevel`); they add no
 * rule of their own about pages (AGENTS.md hard rule 6). None of them, and
 * nothing that follows from them, gives anyone access to a page: a proposal
 * shows its target's editors one pinned version of the fork and nothing else
 * of it, and accepting writes a version of the target as the person who
 * accepts.
 *
 * Every refusal that could tell someone that a proposal, a fork or a source
 * exists is `not_found`, the same answer as for an id that was never used.
 */
import {
  type Actor,
  accessLevel,
  canCreateIn,
  canRead,
  type Denial,
  editDenial,
  hasScope,
  manageDenial,
  type PageAccess,
  readDenial,
  type SpaceAccess,
} from "./permissions.js";

const NOT_FOUND: Denial = { code: "not_found" };

/**
 * Why `actor` may not fork `source` into `destination`, or null. Forking needs
 * what reading and then publishing a copy by hand needs (`awiki pull` +
 * `awiki publish`): `canRead` on the source and `canCreateIn` the
 * destination, so tokens need `read` and `write`. It is refused exactly as
 * those are: the source as for a read (§12.9), the space as for a new page.
 * Which kinds can be forked is `isForkableKind`.
 */
export function forkDenial(
  actor: Actor,
  source: PageAccess,
  destination: SpaceAccess,
): Denial | null {
  const read = readDenial(actor, source);
  if (read) return read;
  if (!canCreateIn(actor, destination)) {
    return actor.kind === "user" && !hasScope(actor, "write")
      ? { code: "forbidden", need: "write", reason: "scope" }
      : { code: "forbidden", need: "write" };
  }
  return null;
}

/**
 * Whether `actor` is shown a fork's source (`Page.forked_from`): only while
 * they can read the source now. `source` is null when the page is not a fork,
 * or its source was purged. A caller who can't read the source gets
 * `forked_from: null`, exactly as for a page that isn't a fork (hard rule 9).
 */
export function canSeeForkSource(actor: Actor, source: PageAccess | null): boolean {
  return source !== null && canRead(actor, source);
}

/**
 * Why `actor` may not see a merge proposal from `fork` to `target`, or null.
 * This also decides its comparison, its head's content, its events and its
 * notifications. Two kinds of people see it:
 *
 * - **Reviewers**: whoever may edit the target (edit or manage, before token
 *   scopes). Readers of the target who can't edit it don't see proposals, so a
 *   proposal shows the fork's head to no wider audience than could publish it.
 * - **The fork's side**: whoever may manage the fork and can read both pages.
 *
 * Either way the target must be readable now (live, in the token's space, not
 * behind a password). A token needs `read`. Everything else is `not_found`,
 * also for a deleted target. A deleted fork only ends the fork side's view:
 * reviewers keep seeing the proposal (withdrawn by the deletion), so they never
 * learn that the fork was deleted.
 */
export function proposalViewDenial(
  actor: Actor,
  target: PageAccess,
  fork: PageAccess | null,
): Denial | null {
  const read = readDenial(actor, target);
  if (read && !(read.code === "forbidden" && read.reason === "scope")) return NOT_FOUND;
  const level = accessLevel(actor, target);
  const reviewer = level === "edit" || level === "manage";
  const forkSide =
    fork !== null && readDenial(actor, fork) === null && accessLevel(actor, fork) === "manage";
  if (!reviewer && !forkSide) return NOT_FOUND;
  return read; // null, or the token's missing `read` scope
}

/**
 * Why `actor` may not propose a version of `fork` to its source, or null:
 * `canManage(fork, "share")`, because a proposal shows a version of the fork to
 * the source's editors, who may not be able to read the fork. Tokens need
 * `read` and `share`. That the source exists and is readable by the caller is
 * checked separately (`canSeeForkSource`); when it isn't, the answer is
 * `409 fork_source_unavailable` whatever the reason, so it never says whether
 * the page is not a fork, or its source was deleted, purged or made private.
 */
export function proposeDenial(actor: Actor, fork: PageAccess): Denial | null {
  return manageDenial(actor, fork, "share");
}

/**
 * Why `actor` may not move the head of, or withdraw, a proposal, or null: they
 * must see it, and pass `proposeDenial` on the fork now (not only be the person
 * who proposed it). A reviewer who can't manage the fork is told `forbidden`
 * with `need: "manage"`, never whether they can read the fork.
 */
export function proposalChangeDenial(
  actor: Actor,
  target: PageAccess,
  fork: PageAccess | null,
): Denial | null {
  const view = proposalViewDenial(actor, target, fork);
  if (view) return view;
  if (fork === null) return { code: "forbidden", need: "manage" };
  const manage = proposeDenial(actor, fork);
  if (manage === null) return null;
  if (manage.code === "forbidden" && manage.reason === "scope") return manage;
  return { code: "forbidden", need: "manage" };
}

/**
 * Why `actor` may not accept or reject a proposal, or null: they must see it
 * and pass `canEdit` on the target (tokens need `write`), as publishing a
 * version there does. Someone on the fork's side who can't edit the target is
 * told `forbidden` with `need: "edit"`.
 */
export function proposalDecideDenial(
  actor: Actor,
  target: PageAccess,
  fork: PageAccess | null,
): Denial | null {
  const view = proposalViewDenial(actor, target, fork);
  if (view) return view;
  return editDenial(actor, target);
}

export function canFork(actor: Actor, source: PageAccess, destination: SpaceAccess): boolean {
  return forkDenial(actor, source, destination) === null;
}

export function canViewProposal(
  actor: Actor,
  target: PageAccess,
  fork: PageAccess | null,
): boolean {
  return proposalViewDenial(actor, target, fork) === null;
}
