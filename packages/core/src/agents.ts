/**
 * Named agent targets and the requests people send them: fixes, questions and
 * reviews (design §11.8, D58). Pure rules, no I/O. Who may do what is in
 * `permissions-agents.ts`; the schema is migration 0027, the wire shapes are
 * `api/openapi.yaml`, and `test/contract-agents.test.ts` keeps them equal to
 * these.
 *
 * Named requests are a separate model from the author handoffs of §11.5
 * (`handoffs.ts`, D21): their own table, routes and watch. They reuse the
 * claim lease and the pending lifetime, and nothing else. In particular there
 * is no first-claim window and no fallback to "any watcher of the same user":
 * only the watcher bound to the named agent may ever claim (D58).
 */
import { HANDOFF_TIMING } from "./handoffs.js";

// Agents. --------------------------------------------------------------------------

/**
 * An agent's name: `[a-z0-9]` with inner hyphens, 1–32 characters, unique per
 * owner. Two owners may use the same name; clients show `owner/name`
 * (`agentLabel`) so they can be told apart.
 */
export const AGENT_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
export const AGENT_NAME_MAX = 32;

export function isAgentName(name: string): boolean {
  return AGENT_NAME_PATTERN.test(name);
}

/** `alice/reviewer`: what a picker shows, so equal names of two owners differ. */
export function agentLabel(ownerHandle: string, name: string): string {
  return `${ownerHandle}/${name}`;
}

/** `disabled` agents get no new requests, and disabling cancels the open ones. */
export const AGENT_STATES = ["active", "disabled"] as const;
export type AgentState = (typeof AGENT_STATES)[number];

/**
 * Who may find the agent in a page's list of eligible recipients (D58):
 * `owner` only its owner; `members` also the editors of pages where its owner
 * has an explicit place (owns the page, is in its space, or holds a grant).
 */
export const AGENT_DISCOVERABILITY = ["owner", "members"] as const;
export type AgentDiscoverability = (typeof AGENT_DISCOVERABILITY)[number];

/**
 * What a requester sees: `online` when the bound watcher was seen within
 * `onlineMs`, otherwise `offline` (also when no watcher is bound: requests
 * wait until one is). Owners also see `unbound` and `disabled`.
 */
export const AGENT_AVAILABILITY = ["online", "offline"] as const;
export type AgentAvailability = (typeof AGENT_AVAILABILITY)[number];
export const AGENT_OWNER_AVAILABILITY = ["online", "offline", "unbound", "disabled"] as const;
export type AgentOwnerAvailability = (typeof AGENT_OWNER_AVAILABILITY)[number];

export const AGENT_TIMING = {
  /** A watcher seen this recently counts as online. Watch polls last at most 25 s. */
  onlineMs: 2 * 60_000,
  /** `last_seen_at` is written at most this often per agent. */
  seenCoalesceMs: 60_000,
} as const;

export interface AgentPresence {
  state: AgentState;
  /** The bound token, or null when none is bound or it was revoked or has expired. */
  boundTokenId: string | null;
  lastSeenAt: number | null;
}

/** The owner's view of an agent's availability. */
export function ownerAvailability(a: AgentPresence, now: number): AgentOwnerAvailability {
  if (a.state === "disabled") return "disabled";
  if (a.boundTokenId === null) return "unbound";
  return a.lastSeenAt !== null && now - a.lastSeenAt < AGENT_TIMING.onlineMs ? "online" : "offline";
}

/** A requester's view: never says whether a watcher is bound, only whether one is about. */
export function availability(a: AgentPresence, now: number): AgentAvailability {
  return ownerAvailability(a, now) === "online" ? "online" : "offline";
}

// Requests. ------------------------------------------------------------------------

/**
 * - `fix`: the existing handoff semantics, for a named agent: change the page,
 *   publish, `done --version` links the version.
 * - `question`: answer only. `done` posts one reply; the page and the thread's
 *   resolution never change.
 * - `review`: independent feedback; `done` posts one reply. A group review is
 *   one request per recipient, all on the same recorded version.
 */
export const AGENT_REQUEST_KINDS = ["fix", "question", "review"] as const;
export type AgentRequestKind = (typeof AGENT_REQUEST_KINDS)[number];

/**
 * Like handoff states, plus `cancelled` (by the requester, or by disabling the
 * agent). `expired` and a lapsed claim are computed when read
 * (`effectiveRequestState`), as for handoffs (D36).
 */
export const AGENT_REQUEST_STATES = [
  "pending",
  "claimed",
  "working",
  "done",
  "failed",
  "expired",
  "cancelled",
] as const;
export type AgentRequestState = (typeof AGENT_REQUEST_STATES)[number];

/** A (thread, agent) pair has at most one request in these (`agent_requests_open`). */
export const OPEN_AGENT_REQUEST_STATES = [
  "pending",
  "claimed",
  "working",
] as const satisfies readonly AgentRequestState[];

export const CANCEL_REASONS = ["requester", "agent_disabled"] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];

export const AGENT_REQUEST_LIMITS = {
  /** Distinct agents in one create call; more is `400 invalid_argument`. */
  recipients: 8,
  /** The requester's note, as a handoff note. */
  note: 500,
  /** The agent's working, done or failed note. */
  agentNote: 500,
  /** A question's answer or a review's feedback: a comment body (D32). */
  reply: 10_000,
} as const;

/** The lease and the lifetime of a handoff (D21); no first-claim window. */
export const AGENT_REQUEST_TIMING = {
  leaseMs: HANDOFF_TIMING.leaseMs,
  pendingMs: HANDOFF_TIMING.pendingMs,
} as const;

export interface AgentRequestClock {
  state: AgentRequestState;
  leaseUntil: number | null;
  expiresAt: number;
}

/**
 * The state a reader sees at `now`: a claim whose lease ran out is `pending`
 * again, and a pending request past `expiresAt` is `expired`. Finished states
 * never change.
 */
export function effectiveRequestState(r: AgentRequestClock, now: number): AgentRequestState {
  let state = r.state;
  if (
    (state === "claimed" || state === "working") &&
    (r.leaseUntil === null || now >= r.leaseUntil)
  ) {
    state = "pending";
  }
  if (state === "pending" && now >= r.expiresAt) return "expired";
  return state;
}

export function isOpenRequest(state: AgentRequestState): boolean {
  return (OPEN_AGENT_REQUEST_STATES as readonly string[]).includes(state);
}

export type AgentRequestAction = "claim" | "working" | "done" | "failed" | "cancel" | "retry";

/**
 * Whether `action` is allowed from the effective `state`: claim from
 * `pending`; working, done and failed from `claimed` or `working`; cancel
 * while unfinished; retry from `failed`, `expired` or `cancelled`. A `done`
 * request is never retried, so a retry can't repeat completed work. Refused
 * transitions are `409 conflict` with `reason: "request_state"`.
 */
export function canRequestTransition(
  state: AgentRequestState,
  action: AgentRequestAction,
): boolean {
  switch (action) {
    case "claim":
      return state === "pending";
    case "working":
    case "done":
    case "failed":
      return state === "claimed" || state === "working";
    case "cancel":
      return isOpenRequest(state);
    case "retry":
      return state === "failed" || state === "expired" || state === "cancelled";
  }
}

/** What `done` carries. */
export interface DoneFields {
  version?: unknown;
  reply?: unknown;
  keepOpen?: unknown;
}

/**
 * Why a `done` body doesn't fit the request's kind, or null. A fix may link a
 * `version` and may `keep_open`, and never carries a `reply` (the server
 * writes "Fixed in vN" as for a handoff). A question or a review must carry a
 * `reply` and nothing else: they publish nothing and never resolve. Refused
 * bodies are `400 invalid_argument` with this reason and `field`.
 */
export function doneFieldsError(
  kind: AgentRequestKind,
  done: DoneFields,
): { reason: "reply_required" | "not_for_kind"; field: "reply" | "version" | "keep_open" } | null {
  if (kind === "fix") {
    return done.reply !== undefined ? { reason: "not_for_kind", field: "reply" } : null;
  }
  if (done.version !== undefined) return { reason: "not_for_kind", field: "version" };
  if (done.keepOpen !== undefined) return { reason: "not_for_kind", field: "keep_open" };
  if (typeof done.reply !== "string" || done.reply.trim() === "") {
    return { reason: "reply_required", field: "reply" };
  }
  return null;
}

/**
 * Whether finishing a request resolves its thread. Only a `fix`, only without
 * `keep_open`, and only when no other request or handoff on the thread is
 * unfinished: one recipient's work never closes a thread a sibling is still
 * working on. Questions and reviews never resolve; neither does resolving a
 * thread change any request (D58).
 */
export function resolvesThread(
  kind: AgentRequestKind,
  keepOpen: boolean,
  othersUnfinished: number,
): boolean {
  return kind === "fix" && !keepOpen && othersUnfinished === 0;
}

/**
 * The outcome of a group (one create call) from its members' effective
 * states: `open` while any is unfinished; then `complete` when all are done,
 * `failed` when none is, `partial` otherwise. Only a summary: every member is
 * claimed, retried and finished on its own, and a retry counts in place of
 * the request it retries (pass the latest attempt of each recipient).
 */
export type GroupOutcome = "open" | "complete" | "partial" | "failed";

export function groupOutcome(states: readonly AgentRequestState[]): GroupOutcome {
  if (states.some(isOpenRequest)) return "open";
  const done = states.filter((s) => s === "done").length;
  if (done === states.length && done > 0) return "complete";
  return done === 0 ? "failed" : "partial";
}

/**
 * The distinct agent ids of a create call, in the order given. Repeats of one
 * id count once. `null` when there are none or more than `recipients`.
 */
export function distinctRecipients(ids: readonly string[]): string[] | null {
  const out = [...new Set(ids)];
  return out.length === 0 || out.length > AGENT_REQUEST_LIMITS.recipients ? null : out;
}

/**
 * Whether a watcher's token holds the claim: the claim's token, and still the
 * token bound to the agent. Rebinding the agent releases the old token's
 * claims, so a stale holder gets `409 conflict` with
 * `reason: "handoff_claimed_elsewhere"`.
 */
export function holdsRequest(
  claimedByToken: string | null,
  boundTokenId: string | null,
  requestToken: string | null,
): boolean {
  return requestToken !== null && claimedByToken === requestToken && boundTokenId === requestToken;
}
