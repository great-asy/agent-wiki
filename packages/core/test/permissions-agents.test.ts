import { describe, expect, it } from "vitest";
import type { AgentRequestKind } from "../src/agents.js";
import { AGENT_REQUEST_KINDS } from "../src/agents.js";
import type {
  Actor,
  CommentsMode,
  GrantScope,
  PageAccess,
  TokenScope,
  Visibility,
} from "../src/permissions.js";
import {
  type AgentAccess,
  type AgentTarget,
  agentEligible,
  agentManageDenial,
  agentRequestCancelDenial,
  agentRequestClaimDenial,
  agentRequestDenial,
  agentRequestViewDenial,
  agentServeDenial,
  hasExplicitPlace,
  registerAgentDenial,
  requestBlocked,
} from "../src/permissions-agents.js";

// Named agents and their requests (§12.12, D58). Pages are built from the
// point of view of whoever the predicate is about: the requester, or the
// agent's owner.

const REQ = "usr_requester000"; // asks
const OWN = "usr_agentowner00"; // owns the agent
const PAGEOWNER = "usr_pageowner000";
const PAGE = "pg_page00000000";
const SPACE = "sp_space0000000";
const OTHER_SPACE = "sp_other0000000";
const BOUND = "tk_bound00000000";
const LOOSE = "tk_loose00000000";

type Relation = "none" | "owner" | "grant_read" | "grant_edit" | "space_viewer" | "space_editor";

function page(
  me: string,
  rel: Relation,
  visibility: Visibility = "private",
  o: { deleted?: boolean | undefined; linkEdit?: boolean | undefined } = {},
): PageAccess {
  const grant: GrantScope | null =
    rel === "grant_read" ? "read" : rel === "grant_edit" ? "edit" : null;
  return {
    id: PAGE,
    spaceId: SPACE,
    ownerId: rel === "owner" ? me : PAGEOWNER,
    visibility,
    linkEdit: o.linkEdit ?? false,
    deleted: o.deleted ?? false,
    spaceRole: rel === "space_editor" ? "editor" : rel === "space_viewer" ? "viewer" : null,
    grant,
  };
}

const session = (userId: string, role: "admin" | "member" | "visitor" = "member"): Actor => ({
  kind: "user",
  userId,
  role,
  token: null,
  unlocked: [],
});
const viaToken = (
  userId: string,
  id: string,
  scopes: TokenScope[] = ["read", "write", "comment"],
  spaceId: string | null = null,
): Actor => ({
  kind: "user",
  userId,
  role: "member",
  token: { id, scopes, spaceId },
  unlocked: [],
});
const anonymous: Actor = { kind: "anonymous", unlocked: [] };

const agent = (o: Partial<AgentAccess> = {}): AgentAccess => ({
  id: "ag_agent0000000",
  ownerId: OWN,
  state: "active",
  discoverable: "members",
  boundTokenId: BOUND,
  ...o,
});
const target = (
  rel: Relation,
  o: {
    agent?: Partial<AgentAccess>;
    owner?: Actor;
    visibility?: Visibility;
    linkEdit?: boolean;
  } = {},
): AgentTarget => ({
  agent: agent(o.agent),
  owner: o.owner ?? viaToken(OWN, BOUND),
  page: page(OWN, rel, o.visibility, { linkEdit: o.linkEdit }),
});

describe("registering and managing agents", () => {
  it("lets any signed-in user register, with comment on a token", () => {
    expect(registerAgentDenial(session(OWN))).toBeNull();
    expect(registerAgentDenial(session(OWN, "visitor"))).toBeNull();
    expect(registerAgentDenial(viaToken(OWN, LOOSE, ["read", "comment"]))).toBeNull();
    expect(registerAgentDenial(viaToken(OWN, LOOSE, ["read", "write"]))).toEqual({
      code: "forbidden",
      need: "comment",
      reason: "scope",
    });
    expect(registerAgentDenial(anonymous)).toEqual({ code: "forbidden", need: "comment" });
  });

  it("shows an agent to its owner only; everyone else gets not_found", () => {
    expect(agentManageDenial(session(OWN), agent())).toBeNull();
    expect(agentManageDenial(viaToken(OWN, LOOSE, ["comment"]), agent())).toBeNull();
    expect(agentManageDenial(session(REQ), agent())).toEqual({ code: "not_found" });
    expect(agentManageDenial(session(REQ, "admin"), agent())).toEqual({ code: "not_found" });
    expect(agentManageDenial(anonymous, agent())).toEqual({ code: "not_found" });
    expect(agentManageDenial(viaToken(OWN, LOOSE, ["read"]), agent())).toEqual({
      code: "forbidden",
      need: "comment",
      reason: "scope",
    });
  });
});

describe("explicit place", () => {
  it.each([
    ["owner", true],
    ["grant_read", true],
    ["grant_edit", true],
    ["space_viewer", true],
    ["space_editor", true],
    ["none", false],
  ] as [Relation, boolean][])("%s → %s", (rel, ok) => {
    expect(hasExplicitPlace(page(OWN, rel, "internal"), OWN)).toBe(ok);
  });

  it("is not given by an internal or public page, link_edit, or moderating", () => {
    expect(hasExplicitPlace(page(OWN, "none", "public", { linkEdit: true }), OWN)).toBe(false);
    // Deployment admins pass canManage everywhere, but that is no place.
    expect(hasExplicitPlace(page(OWN, "none", "private"), OWN)).toBe(false);
  });
});

describe("what the agent's owner needs to serve a request", () => {
  it.each([
    // [relation, visibility, kind, allowed]
    ["grant_read", "private", "question", true],
    ["grant_read", "private", "review", true],
    ["grant_read", "private", "fix", false], // a fix publishes: edit
    ["grant_edit", "private", "fix", true],
    ["none", "private", "question", false],
    ["none", "internal", "question", true], // can read, though not discoverable (below)
  ] as [Relation, Visibility, AgentRequestKind, boolean][])(
    "%s on a %s page, %s → %s",
    (rel, vis, kind, ok) => {
      expect(agentServeDenial(viaToken(OWN, BOUND), page(OWN, rel, vis), kind, "on") === null).toBe(
        ok,
      );
    },
  );

  it("needs comment, write for a fix, comments on for a reply, and the token's space", () => {
    const p = page(OWN, "grant_edit");
    expect(agentServeDenial(viaToken(OWN, BOUND, ["read", "write"]), p, "fix", "on")).toEqual({
      code: "forbidden",
      need: "comment",
      reason: "scope",
    });
    expect(agentServeDenial(viaToken(OWN, BOUND, ["read", "comment"]), p, "fix", "on")).toEqual({
      code: "forbidden",
      need: "write",
      reason: "scope",
    });
    expect(
      agentServeDenial(viaToken(OWN, BOUND, ["read", "comment"]), p, "review", "on"),
    ).toBeNull();
    expect(agentServeDenial(viaToken(OWN, BOUND), p, "question", "readonly")).toEqual({
      code: "forbidden",
      need: "comment",
      reason: "comments_off",
    });
    expect(agentServeDenial(viaToken(OWN, BOUND), p, "fix", "off")).toBeNull();
    expect(
      agentServeDenial(viaToken(OWN, BOUND, undefined, OTHER_SPACE), p, "question", "on"),
    ).toEqual({ code: "not_found" });
  });
});

describe("eligible recipients (discovery and dispatch)", () => {
  const editor = session(REQ);

  it("lists a members agent where its owner has an explicit place and can serve", () => {
    expect(agentEligible(editor, target("grant_read"), "review", "on")).toBe(true);
    expect(agentEligible(editor, target("space_viewer"), "question", "on")).toBe(true);
    expect(agentEligible(editor, target("grant_edit"), "fix", "on")).toBe(true);
  });

  it("never lists an agent whose owner can't read the page: an invitation grants nothing", () => {
    expect(agentEligible(editor, target("none"), "question", "on")).toBe(false);
    expect(agentEligible(editor, target("none", { visibility: "public" }), "question", "on")).toBe(
      false,
    );
  });

  it("keeps internal and public pages from becoming a directory of everyone's agents", () => {
    // The owner can read (internal), but has no place on the page.
    expect(agentEligible(editor, target("none", { visibility: "internal" }), "review", "on")).toBe(
      false,
    );
    // Nor does link_edit make a place for a fix.
    expect(
      agentEligible(
        editor,
        target("none", { visibility: "internal", linkEdit: true }),
        "fix",
        "on",
      ),
    ).toBe(false);
  });

  it("checks the kind against the owner's rights", () => {
    expect(agentEligible(editor, target("grant_read"), "fix", "on")).toBe(false);
    expect(agentEligible(editor, target("grant_read"), "question", "off")).toBe(false);
  });

  it("hides owner-only agents from everyone but their owner, who can always pick them", () => {
    const t = target("grant_edit", { agent: { discoverable: "owner" } });
    expect(agentEligible(editor, t, "review", "on")).toBe(false);
    expect(agentEligible(session(OWN), t, "review", "on")).toBe(true);
    // Their own agent on an internal page they only read through visibility.
    const mine = target("none", { agent: { discoverable: "owner" }, visibility: "internal" });
    expect(agentEligible(session(OWN), mine, "question", "on")).toBe(true);
  });

  it("drops disabled agents, mismatched owners and tokens restricted elsewhere", () => {
    expect(
      agentEligible(editor, target("grant_read", { agent: { state: "disabled" } }), "review", "on"),
    ).toBe(false);
    expect(
      agentEligible(editor, target("grant_read", { owner: viaToken(REQ, BOUND) }), "review", "on"),
    ).toBe(false);
    expect(
      agentEligible(
        editor,
        target("grant_read", { owner: viaToken(OWN, BOUND, undefined, OTHER_SPACE) }),
        "review",
        "on",
      ),
    ).toBe(false);
  });

  it("keeps an unbound agent eligible: requests wait for a watcher", () => {
    const t = target("grant_read", { agent: { boundTokenId: null }, owner: session(OWN) });
    expect(agentEligible(editor, t, "review", "on")).toBe(true);
  });

  it("tells two owners' agents with the same name apart by id and owner", () => {
    const a = target("grant_read");
    const b: AgentTarget = {
      agent: agent({ id: "ag_other00000000", ownerId: PAGEOWNER }),
      owner: viaToken(PAGEOWNER, LOOSE),
      page: page(PAGEOWNER, "owner"),
    };
    expect(agentEligible(editor, a, "review", "on")).toBe(true);
    expect(agentEligible(editor, b, "review", "on")).toBe(true);
    expect(a.agent.id).not.toBe(b.agent.id);
  });
});

describe("asking", () => {
  const kinds = AGENT_REQUEST_KINDS;

  it.each(kinds)("lets page editors ask for a %s, with comment on tokens", (kind) => {
    expect(agentRequestDenial(session(REQ), page(REQ, "grant_edit"), kind, "on", false)).toBeNull();
    expect(agentRequestDenial(session(REQ), page(REQ, "owner"), kind, "on", false)).toBeNull();
    expect(
      agentRequestDenial(
        viaToken(REQ, LOOSE, ["read", "comment"]),
        page(REQ, "space_editor"),
        kind,
        "on",
        false,
      ),
    ).toBeNull();
    expect(
      agentRequestDenial(
        viaToken(REQ, LOOSE, ["read", "write"]),
        page(REQ, "grant_edit"),
        kind,
        "on",
        false,
      ),
    ).toEqual({ code: "forbidden", need: "comment", reason: "scope" });
  });

  it.each(kinds)("refuses readers a %s, and unreadable pages are not_found", (kind) => {
    expect(agentRequestDenial(session(REQ), page(REQ, "grant_read"), kind, "on", false)).toEqual({
      code: "forbidden",
      need: "edit",
    });
    expect(agentRequestDenial(session(REQ), page(REQ, "none"), kind, "on", false)).toEqual({
      code: "not_found",
    });
    expect(agentRequestDenial(anonymous, page(REQ, "none", "public"), kind, "on", false)).toEqual({
      code: "forbidden",
      need: "edit",
    });
  });

  it("needs comments on for questions and reviews, not for fixes", () => {
    const p = page(REQ, "grant_edit");
    expect(agentRequestDenial(session(REQ), p, "fix", "off", false)).toBeNull();
    for (const kind of ["question", "review"] as const) {
      expect(agentRequestDenial(session(REQ), p, kind, "readonly", false)).toEqual({
        code: "forbidden",
        need: "comment",
        reason: "comments_off",
      });
    }
  });

  it.each(kinds)("never lets an agent's own token ask for a %s (no reply loops)", (kind) => {
    expect(
      agentRequestDenial(viaToken(REQ, BOUND), page(REQ, "grant_edit"), kind, "on", true),
    ).toEqual({ code: "forbidden", need: "person", reason: "agent_token" });
    // An unreadable page is still not_found first: the refusal never confirms it.
    expect(agentRequestDenial(viaToken(REQ, BOUND), page(REQ, "none"), kind, "on", true)).toEqual({
      code: "not_found",
    });
  });
});

describe("seeing a request", () => {
  it("follows canRead, deleted pages included", () => {
    expect(agentRequestViewDenial(session(REQ), page(REQ, "grant_read"))).toBeNull();
    expect(agentRequestViewDenial(session(REQ), page(REQ, "none"))).toEqual({ code: "not_found" });
    expect(
      agentRequestViewDenial(session(REQ), page(REQ, "grant_edit", "private", { deleted: true })),
    ).toEqual({
      code: "not_found",
    });
  });
});

describe("claiming and updating", () => {
  const p = page(OWN, "grant_edit");

  it("lets only the bound watcher claim", () => {
    expect(agentRequestClaimDenial(viaToken(OWN, BOUND), p, "review", agent(), "on")).toBeNull();
    expect(agentRequestClaimDenial(viaToken(OWN, LOOSE), p, "review", agent(), "on")).toEqual({
      code: "forbidden",
      need: "handoff",
      reason: "not_bound",
    });
    expect(agentRequestClaimDenial(session(OWN), p, "review", agent(), "on")).toEqual({
      code: "forbidden",
      need: "handoff",
      reason: "not_bound",
    });
    expect(
      agentRequestClaimDenial(
        viaToken(OWN, BOUND),
        p,
        "review",
        agent({ boundTokenId: null }),
        "on",
      ),
    ).toEqual({ code: "forbidden", need: "handoff", reason: "not_bound" });
    expect(
      agentRequestClaimDenial(
        viaToken(OWN, BOUND),
        p,
        "review",
        agent({ state: "disabled" }),
        "on",
      ),
    ).toEqual({ code: "forbidden", need: "handoff", reason: "not_bound" });
  });

  it("refuses another user even with the right token id, and reads first", () => {
    expect(
      agentRequestClaimDenial(
        viaToken(REQ, BOUND),
        page(REQ, "grant_edit"),
        "review",
        agent(),
        "on",
      ),
    ).toEqual({
      code: "forbidden",
      need: "handoff",
      reason: "not_target",
    });
    expect(
      agentRequestClaimDenial(viaToken(OWN, BOUND), page(OWN, "none"), "review", agent(), "on"),
    ).toEqual({
      code: "not_found",
    });
  });

  it("rechecks what the kind needs at every claim and update", () => {
    const reader = page(OWN, "grant_read");
    expect(
      agentRequestClaimDenial(viaToken(OWN, BOUND), reader, "question", agent(), "on"),
    ).toBeNull();
    expect(agentRequestClaimDenial(viaToken(OWN, BOUND), reader, "fix", agent(), "on")).toEqual({
      code: "forbidden",
      need: "edit",
    });
    expect(agentRequestClaimDenial(viaToken(OWN, BOUND), p, "question", agent(), "off")).toEqual({
      code: "forbidden",
      need: "comment",
      reason: "comments_off",
    });
  });
});

describe("blocked requests: lost access", () => {
  const parties = (o: {
    requesterRel?: Relation;
    ownerRel?: Relation;
    agentState?: "active" | "disabled";
    kind?: AgentRequestKind;
    comments?: CommentsMode;
  }) => ({
    requester: session(REQ),
    requesterPage: page(REQ, o.requesterRel ?? "grant_edit"),
    target: target(o.ownerRel ?? "grant_edit", { agent: { state: o.agentState ?? "active" } }),
    kind: o.kind ?? "review",
    comments: o.comments ?? "on",
  });

  it("delivers while both sides keep their access", () => {
    expect(requestBlocked(parties({}))).toBe(false);
  });

  it.each([
    ["the requester lost edit", { requesterRel: "grant_read" as Relation }],
    ["the requester lost the page", { requesterRel: "none" as Relation }],
    ["the owner lost the page", { ownerRel: "none" as Relation }],
    [
      "the owner lost edit, for a fix",
      { ownerRel: "grant_read" as Relation, kind: "fix" as const },
    ],
    ["comments were turned off", { comments: "off" as CommentsMode }],
    ["the agent was disabled", { agentState: "disabled" as const }],
  ])("blocks when %s", (_name, o) => {
    expect(requestBlocked(parties(o))).toBe(true);
  });

  it("doesn't need the owner's place on the page any more, only their access", () => {
    // Discoverability decides who may send, not whether a sent request is delivered.
    const p = parties({});
    p.target = target("none", { visibility: "internal" });
    expect(requestBlocked(p)).toBe(false);
  });
});

describe("cancel and retry", () => {
  it("is the requester's, while they can read the page", () => {
    expect(agentRequestCancelDenial(session(REQ), page(REQ, "grant_read"), REQ)).toBeNull();
    expect(agentRequestCancelDenial(session(OWN), page(OWN, "grant_edit"), REQ)).toEqual({
      code: "forbidden",
      need: "handoff",
      reason: "not_requester",
    });
    expect(agentRequestCancelDenial(session(REQ), page(REQ, "none"), REQ)).toEqual({
      code: "not_found",
    });
    expect(
      agentRequestCancelDenial(viaToken(REQ, LOOSE, ["read"]), page(REQ, "owner"), REQ),
    ).toEqual({
      code: "forbidden",
      need: "comment",
      reason: "scope",
    });
  });
});
