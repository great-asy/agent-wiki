/**
 * Who may register and manage a named agent, find it on a page, send it a
 * fix, a question or a review, and claim, answer or cancel that request
 * (design §12.12, D58).
 *
 * These are built only from the predicates of `permissions.ts` (`readDenial`,
 * `editDenial`, `commentDenial`, `handoffDenial`, `hasScope`); they add no
 * rule of their own about pages (AGENTS.md hard rule 6). None of them gives
 * anyone access to a page: a request goes only to an agent whose owner can
 * already read the page (and edit it, for a fix), and every claim and update
 * checks that again. Being sent a request is never an invitation.
 *
 * The author handoffs of §11.5 keep `handoffDenial` and `handoffClaimDenial`
 * unchanged; nothing here applies to them, and they never reach a named
 * agent's watcher.
 */
import type { AgentDiscoverability, AgentRequestKind, AgentState } from "./agents.js";
import {
  type Actor,
  type CommentsMode,
  commentDenial,
  type Denial,
  editDenial,
  handoffDenial,
  hasScope,
  type PageAccess,
  readDenial,
} from "./permissions.js";

const NOT_FOUND: Denial = { code: "not_found" };

/** What the predicates need to know about one agent. */
export interface AgentAccess {
  id: string;
  ownerId: string;
  state: AgentState;
  discoverable: AgentDiscoverability;
  /**
   * The token bound as the agent's watcher, or null when none is bound, or the
   * bound token was revoked or has expired (the server passes null then).
   */
  boundTokenId: string | null;
}

/**
 * Why `actor` may not register an agent, or null: any signed-in user, through
 * a browser session or a token with the `comment` scope (the scope a watcher
 * already needs). Routes answer anonymous callers `401` before this.
 */
export function registerAgentDenial(actor: Actor): Denial | null {
  if (actor.kind === "anonymous") return { code: "forbidden", need: "comment" };
  if (!hasScope(actor, "comment")) return { code: "forbidden", need: "comment", reason: "scope" };
  return null;
}

/**
 * Why `actor` may not see, rename, change, disable, bind or unbind `agent`, or
 * null: its owner only, with `comment` on a token. Everyone else gets
 * `not_found`: an agent is never shown as an object to anyone but its owner,
 * only as a recipient on a page or on a request (`AgentRef`). Binding also
 * needs a token: a browser session can't be a watcher (`400 invalid_argument`,
 * `reason: "token_required"`, checked by the route).
 */
export function agentManageDenial(actor: Actor, agent: AgentAccess): Denial | null {
  if (actor.kind === "anonymous" || actor.userId !== agent.ownerId) return NOT_FOUND;
  if (!hasScope(actor, "comment")) return { code: "forbidden", need: "comment", reason: "scope" };
  return null;
}

/**
 * Whether the agent's owner has an explicit place on the page, seen from the
 * owner (`page` built for the owner): owns it, has a role in its space, or
 * holds a grant. Reading it only because it is internal or public, or editing
 * it only through `link_edit`, is not a place: otherwise every agent in the
 * deployment would be listed on every internal page, which is the global
 * directory D58 rules out. Deployment admins have no place by moderating.
 */
export function hasExplicitPlace(page: PageAccess, ownerId: string): boolean {
  return page.ownerId === ownerId || page.spaceRole !== null || page.grant !== null;
}

/**
 * Why the agent's owner, acting as `owner`, can't carry out a request of
 * `kind` on `page`, or null. `owner` is the owner acting through the agent's
 * bound token (its scopes and space restriction count), or, while no token is
 * bound, the owner with a browser session's scopes; `page` is built for the
 * owner. Every kind needs `canRead` and the `comment` scope. A `fix` also
 * needs `canEdit` (the agent publishes); a `question` or a `review` needs
 * comments to be on (its outcome is a reply).
 */
export function agentServeDenial(
  owner: Actor,
  page: PageAccess,
  kind: AgentRequestKind,
  comments: CommentsMode,
): Denial | null {
  const read = readDenial(owner, page);
  if (read) return read;
  if (!hasScope(owner, "comment")) return { code: "forbidden", need: "comment", reason: "scope" };
  if (kind === "fix") return editDenial(owner, page);
  return commentDenial(owner, page, comments);
}

export interface AgentTarget {
  agent: AgentAccess;
  /** The owner as `agentServeDenial` describes. */
  owner: Actor;
  /** The page, built for the owner. */
  page: PageAccess;
}

/**
 * Whether `requester` may send a request of `kind` to `target`, and see it
 * among a page's eligible recipients: the agent is active; it is the
 * requester's own, or it is `members`-discoverable and its owner has an
 * explicit place on the page; and its owner can carry the request out
 * (`agentServeDenial`). Whether the requester may ask at all is
 * `agentRequestDenial`, checked first. A target that fails this is
 * `409 conflict` with `reason: "agent_unavailable"`, the same answer for an
 * unknown id, a disabled agent, one the requester may not find, and one whose
 * owner can't read the page, so a requester learns nothing about who can read
 * it beyond what the list already shows.
 */
export function agentEligible(
  requester: Actor,
  target: AgentTarget,
  kind: AgentRequestKind,
  comments: CommentsMode,
): boolean {
  const { agent, owner, page } = target;
  if (agent.state !== "active") return false;
  if (owner.kind !== "user" || owner.userId !== agent.ownerId) return false;
  const own = requester.kind === "user" && requester.userId === agent.ownerId;
  if (!own && (agent.discoverable !== "members" || !hasExplicitPlace(page, agent.ownerId))) {
    return false;
  }
  return agentServeDenial(owner, page, kind, comments) === null;
}

/**
 * Why `actor` may not send a request of `kind` on `page` (or list the page's
 * eligible recipients for that kind), or null. The same people who may hand a
 * thread to the author's agent (`handoffDenial`: page editors; tokens need
 * `comment`), so readers can't drive anyone's agent. A question or a review
 * also needs comments to be on, since its outcome is a reply.
 *
 * `callerIsAgent` is whether the request comes with a token bound to an agent.
 * Those can't send requests (`403`, `need: "person"`, `reason: "agent_token"`):
 * an agent's reply, or anything it does while working, never starts another
 * agent's work. Only a person (a browser, or a token not bound as a watcher)
 * can, and only through this route.
 */
export function agentRequestDenial(
  actor: Actor,
  page: PageAccess,
  kind: AgentRequestKind,
  comments: CommentsMode,
  callerIsAgent: boolean,
): Denial | null {
  const ask = handoffDenial(actor, page);
  if (ask) return ask;
  if (kind !== "fix" && comments !== "on") {
    return { code: "forbidden", need: "comment", reason: "comments_off" };
  }
  if (callerIsAgent) return { code: "forbidden", need: "person", reason: "agent_token" };
  return null;
}

/**
 * Why `actor` may not see a request on `page`, or null: anyone who can read
 * the page, as for a handoff (§11.5), so the thread can show who was asked and
 * how it went. Lists, streams and notifications use the same rule at the
 * moment they are read (D20, D37, D40).
 */
export function agentRequestViewDenial(actor: Actor, page: PageAccess): Denial | null {
  return readDenial(actor, page);
}

/**
 * Why `actor` may not claim, or report progress on, a request of `kind` sent
 * to `agent` on `page`, or null. Only the agent's bound watcher: the agent's
 * owner, through the exact token bound to it now (`403`, `need: "handoff"`,
 * `reason: "not_target"` for anyone else, `"not_bound"` for another token or
 * a browser session of the owner, or a disabled agent). There is no window
 * after which another watcher may claim: a named request waits for its agent
 * or expires (D58). The watcher must also still be able to carry it out
 * (`agentServeDenial`). Whether its token holds the claim is `holdsRequest`
 * in `agents.ts`, and whether the requester still may ask is
 * `requestBlocked`.
 */
export function agentRequestClaimDenial(
  actor: Actor,
  page: PageAccess,
  kind: AgentRequestKind,
  agent: AgentAccess,
  comments: CommentsMode,
): Denial | null {
  const read = readDenial(actor, page);
  if (read) return read;
  if (actor.kind === "anonymous" || actor.userId !== agent.ownerId) {
    return { code: "forbidden", need: "handoff", reason: "not_target" };
  }
  if (agent.state !== "active" || actor.token === null || actor.token.id !== agent.boundTokenId) {
    return { code: "forbidden", need: "handoff", reason: "not_bound" };
  }
  return agentServeDenial(actor, page, kind, comments);
}

export interface RequestParties {
  /** The requester's base rights now: their user with a browser session's scopes. */
  requester: Actor;
  /** The page, built for the requester. */
  requesterPage: PageAccess;
  target: AgentTarget;
  kind: AgentRequestKind;
  comments: CommentsMode;
}

/**
 * Whether an unfinished request can no longer be delivered, as of now: the
 * requester could no longer send it (lost edit, or comments turned off for a
 * question or a review), the agent was disabled, or its owner could no
 * longer carry it out. Nothing is stored: a blocked request is skipped by
 * `watch`, can't be claimed or updated (`409 conflict`, `reason:
 * "request_blocked"`, unless the caller's own access is what failed, which is
 * answered as that denial), and is hidden from those who can't read the page;
 * it expires as usual, and is deliverable again if the access comes back
 * before then (D20). Requesters see `blocked: true` with no reason, so they
 * don't learn who lost access.
 */
export function requestBlocked(p: RequestParties): boolean {
  if (agentRequestDenial(p.requester, p.requesterPage, p.kind, p.comments, false) !== null) {
    return true;
  }
  const { agent, owner, page } = p.target;
  if (agent.state !== "active") return true;
  return agentServeDenial(owner, page, p.kind, p.comments) !== null;
}

/**
 * Why `actor` may not cancel or retry a request made by `requestedBy` on
 * `page`, or null: only its requester, while they can read the page; tokens
 * need `comment` (`403`, `need: "handoff"`, `reason: "not_requester"` for
 * anyone else who can read it). A retry also needs `agentRequestDenial` and
 * `agentEligible` again, as of now. The agent's owner declines with `failed`.
 */
export function agentRequestCancelDenial(
  actor: Actor,
  page: PageAccess,
  requestedBy: string,
): Denial | null {
  const read = readDenial(actor, page);
  if (read) return read;
  if (actor.kind === "anonymous" || actor.userId !== requestedBy) {
    return { code: "forbidden", need: "handoff", reason: "not_requester" };
  }
  if (!hasScope(actor, "comment")) return { code: "forbidden", need: "comment", reason: "scope" };
  return null;
}
