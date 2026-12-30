import { describe, expect, it } from "vitest";
import {
  AGENT_REQUEST_LIMITS,
  AGENT_REQUEST_STATES,
  AGENT_REQUEST_TIMING,
  AGENT_TIMING,
  type AgentRequestAction,
  type AgentRequestState,
  agentLabel,
  availability,
  canRequestTransition,
  distinctRecipients,
  doneFieldsError,
  effectiveRequestState,
  groupOutcome,
  holdsRequest,
  isAgentName,
  isOpenRequest,
  ownerAvailability,
  resolvesThread,
} from "../src/agents.js";
import { HANDOFF_TIMING } from "../src/handoffs.js";

// Named agents and their requests (D58): the pure rules. Who may do what is
// permissions-agents.test.ts; the wire shapes are contract-agents.test.ts.

const T = 1_766_000_000_000;

describe("agent names", () => {
  it.each([
    ["reviewer", true],
    ["a", true],
    ["claude-2", true],
    ["a".repeat(32), true],
    ["a".repeat(33), false],
    ["", false],
    ["-x", false],
    ["x-", false],
    ["Reviewer", false],
    ["re viewer", false],
    ["ag_0123456789ab", false],
    ["reviewer\n", false],
  ])("%j → %s", (name, ok) => {
    expect(isAgentName(name)).toBe(ok);
  });

  it("labels an agent with its owner, so equal names of two owners differ", () => {
    expect(agentLabel("alice", "reviewer")).toBe("alice/reviewer");
    expect(agentLabel("alice", "reviewer")).not.toBe(agentLabel("bob", "reviewer"));
  });
});

describe("availability", () => {
  const bound = { state: "active" as const, boundTokenId: "tk_aaaaaaaaaaaa" };

  it("is online only while the bound watcher was seen recently", () => {
    expect(ownerAvailability({ ...bound, lastSeenAt: T }, T + 1000)).toBe("online");
    expect(ownerAvailability({ ...bound, lastSeenAt: T }, T + AGENT_TIMING.onlineMs)).toBe(
      "offline",
    );
    expect(ownerAvailability({ ...bound, lastSeenAt: null }, T)).toBe("offline");
  });

  it("tells the owner about unbound and disabled agents, and requesters only online/offline", () => {
    const unbound = { state: "active" as const, boundTokenId: null, lastSeenAt: T };
    const disabled = { ...bound, state: "disabled" as const, lastSeenAt: T };
    expect(ownerAvailability(unbound, T)).toBe("unbound");
    expect(ownerAvailability(disabled, T)).toBe("disabled");
    expect(availability(unbound, T)).toBe("offline");
    expect(availability(disabled, T)).toBe("offline");
    expect(availability({ ...bound, lastSeenAt: T }, T)).toBe("online");
  });
});

describe("request states", () => {
  const clock = (state: AgentRequestState, leaseUntil: number | null = null) => ({
    state,
    leaseUntil,
    expiresAt: T + AGENT_REQUEST_TIMING.pendingMs,
  });

  it("reuses the handoff lease and lifetime, with no first-claim window", () => {
    expect(AGENT_REQUEST_TIMING).toEqual({
      leaseMs: HANDOFF_TIMING.leaseMs,
      pendingMs: HANDOFF_TIMING.pendingMs,
    });
    expect(AGENT_REQUEST_TIMING).not.toHaveProperty("firstClaimMs");
  });

  it("lapses a claim back to pending and expires pending requests", () => {
    expect(effectiveRequestState(clock("claimed", T + 10), T + 5)).toBe("claimed");
    expect(effectiveRequestState(clock("working", T + 10), T + 10)).toBe("pending");
    expect(effectiveRequestState(clock("claimed", null), T)).toBe("pending");
    expect(effectiveRequestState(clock("pending"), T + AGENT_REQUEST_TIMING.pendingMs)).toBe(
      "expired",
    );
    expect(
      effectiveRequestState(clock("working", T + 1), T + AGENT_REQUEST_TIMING.pendingMs + 1),
    ).toBe("expired");
  });

  it.each(["done", "failed", "expired", "cancelled"] as const)("never changes %s", (s) => {
    expect(effectiveRequestState(clock(s), T + AGENT_REQUEST_TIMING.pendingMs * 2)).toBe(s);
    expect(isOpenRequest(s)).toBe(false);
  });

  const ALLOWED: Record<AgentRequestAction, AgentRequestState[]> = {
    claim: ["pending"],
    working: ["claimed", "working"],
    done: ["claimed", "working"],
    failed: ["claimed", "working"],
    cancel: ["pending", "claimed", "working"],
    retry: ["failed", "expired", "cancelled"],
  };
  const cases = Object.entries(ALLOWED).flatMap(([action, ok]) =>
    AGENT_REQUEST_STATES.map((s) => [action, s, ok.includes(s)] as const),
  );
  it.each(cases)("%s from %s → %s", (action, state, ok) => {
    expect(canRequestTransition(state, action as AgentRequestAction)).toBe(ok);
  });

  it("never retries completed work", () => {
    expect(canRequestTransition("done", "retry")).toBe(false);
  });
});

describe("done bodies by kind", () => {
  it("lets a fix link a version and stay open, but not carry a reply", () => {
    expect(doneFieldsError("fix", {})).toBeNull();
    expect(doneFieldsError("fix", { version: "3", keepOpen: true })).toBeNull();
    expect(doneFieldsError("fix", { reply: "x" })).toEqual({
      reason: "not_for_kind",
      field: "reply",
    });
  });

  it.each(["question", "review"] as const)(
    "makes a %s answer with a reply and nothing else",
    (k) => {
      expect(doneFieldsError(k, { reply: "Because p99 is per region." })).toBeNull();
      expect(doneFieldsError(k, {})).toEqual({ reason: "reply_required", field: "reply" });
      expect(doneFieldsError(k, { reply: "  " })).toEqual({
        reason: "reply_required",
        field: "reply",
      });
      expect(doneFieldsError(k, { reply: "x", version: "3" })).toEqual({
        reason: "not_for_kind",
        field: "version",
      });
      expect(doneFieldsError(k, { reply: "x", keepOpen: false })).toEqual({
        reason: "not_for_kind",
        field: "keep_open",
      });
    },
  );
});

describe("thread resolution", () => {
  it("resolves only for a fix, without keep_open, when nothing else on the thread is open", () => {
    expect(resolvesThread("fix", false, 0)).toBe(true);
    expect(resolvesThread("fix", true, 0)).toBe(false);
    expect(resolvesThread("fix", false, 1)).toBe(false);
    expect(resolvesThread("question", false, 0)).toBe(false);
    expect(resolvesThread("review", false, 0)).toBe(false);
  });
});

describe("group reviews", () => {
  it.each([
    [["pending", "done"], "open"],
    [["working", "failed"], "open"],
    [["done", "done"], "complete"],
    [["done", "failed"], "partial"],
    [["done", "expired", "cancelled"], "partial"],
    [["failed", "expired"], "failed"],
    [["cancelled"], "failed"],
    [[], "failed"],
  ] as [AgentRequestState[], string][])("%j → %s", (states, outcome) => {
    expect(groupOutcome(states)).toBe(outcome);
  });

  it("counts a repeated recipient once and caps the recipients", () => {
    expect(distinctRecipients(["ag_a", "ag_b", "ag_a"])).toEqual(["ag_a", "ag_b"]);
    expect(distinctRecipients([])).toBeNull();
    const many = Array.from({ length: AGENT_REQUEST_LIMITS.recipients }, (_, i) => `ag_${i}`);
    expect(distinctRecipients(many)).toHaveLength(AGENT_REQUEST_LIMITS.recipients);
    expect(distinctRecipients([...many, "ag_more"])).toBeNull();
    expect(distinctRecipients([...many, ...many])).toHaveLength(AGENT_REQUEST_LIMITS.recipients);
  });
});

describe("claim holder", () => {
  const A = "tk_aaaaaaaaaaaa";
  const B = "tk_bbbbbbbbbbbb";
  it.each([
    [A, A, A, true],
    [A, A, B, false], // another token
    [A, B, A, false], // rebound since the claim: the old token holds nothing
    [A, null, A, false], // unbound, or its token revoked
    [null, A, A, false], // not claimed
    [A, A, null, false], // a browser session
  ])("claimed by %s, bound %s, caller %s → %s", (claimed, bound, caller, ok) => {
    expect(holdsRequest(claimed, bound, caller)).toBe(ok);
  });
});
