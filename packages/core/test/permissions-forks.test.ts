import { describe, expect, it } from "vitest";
import {
  type Actor,
  canCreateIn,
  canEdit,
  canManage,
  canRead,
  type GrantScope,
  type PageAccess,
  type SpaceAccess,
  type TokenScope,
  type Visibility,
} from "../src/permissions.js";
import {
  canFork,
  canSeeForkSource,
  canViewProposal,
  forkDenial,
  proposalChangeDenial,
  proposalDecideDenial,
  proposalViewDenial,
  proposeDenial,
} from "../src/permissions-forks.js";

// Table tests for the fork and merge-proposal predicates (design §12.11, D55).
// The matrix rows pin the decisions; the sweep checks the privacy rules over
// every combination of actor, page relation, visibility and deletion.

const ME = "usr_me0000000000";
const OTHER = "usr_other0000000";
const SOURCE = "pg_source0000000";
const FORK = "pg_fork000000000";
const SPACE_S = "sp_srcspace00000";
const SPACE_F = "sp_frkspace00000";

type Relation = "none" | "grant_read" | "grant_edit" | "space_editor" | "owner";

function page(
  id: string,
  spaceId: string,
  rel: Relation,
  visibility: Visibility = "private",
  deleted = false,
): PageAccess {
  const grant: GrantScope | null =
    rel === "grant_read" ? "read" : rel === "grant_edit" ? "edit" : null;
  return {
    id,
    spaceId,
    ownerId: rel === "owner" ? ME : OTHER,
    visibility,
    linkEdit: false,
    deleted,
    spaceRole: rel === "space_editor" ? "editor" : null,
    grant,
  };
}

const session = (role: "admin" | "member" | "visitor" = "member"): Actor => ({
  kind: "user",
  userId: ME,
  role,
  token: null,
  unlocked: [],
});
const token = (scopes: TokenScope[], spaceId: string | null = null): Actor => ({
  kind: "user",
  userId: ME,
  role: "member",
  token: { id: "tk_token00000000", scopes, spaceId },
  unlocked: [],
});
const anonymous: Actor = { kind: "anonymous", unlocked: [] };

const mySpace: SpaceAccess = { id: SPACE_F, kind: "personal", ownerId: ME, role: null };
const othersSpace: SpaceAccess = { id: SPACE_F, kind: "personal", ownerId: OTHER, role: null };

describe("forking (D55)", () => {
  const granted = page(SOURCE, SPACE_S, "grant_read");
  const publicPage = page(SOURCE, SPACE_S, "none", "public");
  const privatePage = page(SOURCE, SPACE_S, "none");
  it.each([
    ["a reader, into their own space", session(), granted, mySpace, null],
    ["a visitor, a public page, into their space", session("visitor"), publicPage, mySpace, null],
    ["an unreadable source is not_found", session(), privatePage, mySpace, { code: "not_found" }],
    [
      "into someone else's personal space",
      session(),
      granted,
      othersSpace,
      { code: "forbidden", need: "write" },
    ],
    [
      "a token without write",
      token(["read"]),
      granted,
      mySpace,
      { code: "forbidden", need: "write", reason: "scope" },
    ],
    ["a token with read and write", token(["read", "write"]), granted, mySpace, null],
    [
      "a token restricted to the source's space, into another",
      token(["read", "write"], SPACE_S),
      granted,
      mySpace,
      { code: "forbidden", need: "write" },
    ],
  ] as const)("%s", (_name, actor, source, dest, want) => {
    expect(forkDenial(actor, source, dest)).toEqual(want);
  });

  it("refuses a deleted source as a read would: gone to its managers, not_found to others", () => {
    expect(forkDenial(session(), page(SOURCE, SPACE_S, "owner", "private", true), mySpace)).toEqual(
      {
        code: "gone",
      },
    );
    expect(
      forkDenial(session(), page(SOURCE, SPACE_S, "grant_read", "public", true), mySpace),
    ).toEqual({ code: "not_found" });
  });

  it("anonymous readers of a public page can't fork", () => {
    const source = page(SOURCE, SPACE_S, "none", "public");
    expect(canRead(anonymous, source)).toBe(true);
    expect(canFork(anonymous, source, mySpace)).toBe(false);
  });
});

describe("seeing a fork's source (D55)", () => {
  it("shows it exactly when the caller can read the source now", () => {
    for (const actor of ACTORS) {
      for (const s of pages(SOURCE, SPACE_S)) {
        expect(canSeeForkSource(actor, s)).toBe(canRead(actor, s));
      }
      expect(canSeeForkSource(actor, null)).toBe(false);
    }
  });
});

describe("merge proposal matrix (§12.11)", () => {
  // [who, relation to target, relation to fork, view, propose (fork side), change, decide]
  type Row = [string, Relation, Relation, boolean, boolean, boolean, boolean];
  const rows: Row[] = [
    ["target owner, no fork access", "owner", "none", true, false, false, true],
    ["target editor (grant), no fork access", "grant_edit", "none", true, false, false, true],
    ["target space editor", "space_editor", "none", true, false, false, true],
    ["target reader only", "grant_read", "none", false, false, false, false],
    ["fork owner who can read the target", "grant_read", "owner", true, true, true, false],
    ["fork owner who can't read the target", "none", "owner", false, true, false, false],
    ["fork editor (not manager)", "grant_read", "grant_edit", false, false, false, false],
    ["owner of both", "owner", "owner", true, true, true, true],
    ["nobody", "none", "none", false, false, false, false],
  ];
  it.each(rows)("%s", (_who, t, f, view, propose, change, decide) => {
    const target = page(SOURCE, SPACE_S, t);
    const fork = page(FORK, SPACE_F, f);
    const me = session();
    expect(canViewProposal(me, target, fork)).toBe(view);
    expect(proposeDenial(me, fork) === null).toBe(propose);
    expect(proposalChangeDenial(me, target, fork) === null).toBe(change);
    expect(proposalDecideDenial(me, target, fork) === null).toBe(decide);
  });

  it("answers not_found, never forbidden, to those who can't see a proposal", () => {
    const me = session();
    const reader = proposalViewDenial(
      me,
      page(SOURCE, SPACE_S, "grant_read"),
      page(FORK, SPACE_F, "none"),
    );
    expect(reader).toEqual({ code: "not_found" });
    // A manager of a deleted target sees no proposal either: not `gone`.
    const deleted = page(SOURCE, SPACE_S, "owner", "private", true);
    expect(proposalViewDenial(me, deleted, page(FORK, SPACE_F, "none"))).toEqual({
      code: "not_found",
    });
  });

  it("keeps a deleted fork's proposal visible to reviewers, so they don't learn of the deletion", () => {
    const me = session();
    const deletedFork = page(FORK, SPACE_F, "owner", "private", true);
    // A reviewer of the target: the fork's state changes nothing they see.
    const target = page(SOURCE, SPACE_S, "grant_edit");
    expect(canViewProposal(me, target, deletedFork)).toBe(true);
    expect(canViewProposal(me, target, page(FORK, SPACE_F, "none"))).toBe(true);
    // The fork's side loses its view with the fork.
    const readable = page(SOURCE, SPACE_S, "grant_read");
    expect(canViewProposal(me, readable, page(FORK, SPACE_F, "owner"))).toBe(true);
    expect(canViewProposal(me, readable, deletedFork)).toBe(false);
  });

  it("tells a visible proposal's reviewer `need: manage`, not whether they can read the fork", () => {
    const me = session();
    const target = page(SOURCE, SPACE_S, "owner");
    for (const f of ["none", "grant_read", "grant_edit"] as const) {
      expect(proposalChangeDenial(me, target, page(FORK, SPACE_F, f))).toEqual({
        code: "forbidden",
        need: "manage",
      });
    }
    expect(proposalChangeDenial(me, target, null)).toEqual({ code: "forbidden", need: "manage" });
  });

  it("tells the fork's side `need: edit` when they can't decide", () => {
    const me = session();
    const d = proposalDecideDenial(
      me,
      page(SOURCE, SPACE_S, "grant_read"),
      page(FORK, SPACE_F, "owner"),
    );
    expect(d).toEqual({ code: "forbidden", need: "edit" });
  });

  it("asks tokens for read to see, share to propose or change, write to decide", () => {
    const target = page(SOURCE, SPACE_S, "owner");
    const fork = page(FORK, SPACE_F, "owner");
    expect(proposalViewDenial(token([]), target, fork)).toEqual({
      code: "forbidden",
      need: "read",
      reason: "scope",
    });
    expect(canViewProposal(token(["read"]), target, fork)).toBe(true);
    expect(proposeDenial(token(["read", "write"]), fork)).toEqual({
      code: "forbidden",
      need: "share",
      reason: "scope",
    });
    expect(proposalChangeDenial(token(["read", "write"]), target, fork)).toEqual({
      code: "forbidden",
      need: "share",
      reason: "scope",
    });
    expect(proposalChangeDenial(token(["read", "share"]), target, fork)).toBeNull();
    expect(proposalDecideDenial(token(["read", "share"]), target, fork)).toEqual({
      code: "forbidden",
      need: "write",
      reason: "scope",
    });
    expect(proposalDecideDenial(token(["read", "write"]), target, fork)).toBeNull();
  });

  it("hides proposals from a token restricted to another space than the target's", () => {
    const target = page(SOURCE, SPACE_S, "owner");
    const fork = page(FORK, SPACE_F, "owner");
    expect(proposalViewDenial(token(["read"], SPACE_F), target, fork)).toEqual({
      code: "not_found",
    });
    expect(canViewProposal(token(["read"], SPACE_S), target, fork)).toBe(true);
  });
});

// The sweep: every actor against every pair of pages.

const ACTORS: Actor[] = [
  anonymous,
  session("member"),
  session("visitor"),
  session("admin"),
  token(["read"]),
  token(["read", "write"]),
  token(["read", "share"]),
  token(["read", "write", "share", "comment"]),
  token(["read", "write", "share"], SPACE_S),
  token(["read", "write", "share"], SPACE_F),
];
const RELATIONS: Relation[] = ["none", "grant_read", "grant_edit", "space_editor", "owner"];
const VISIBILITY: Visibility[] = ["private", "internal", "public"];

function pages(id: string, spaceId: string): PageAccess[] {
  const out: PageAccess[] = [];
  for (const rel of RELATIONS)
    for (const v of VISIBILITY)
      for (const deleted of [false, true]) out.push(page(id, spaceId, rel, v, deleted));
  return out;
}

describe("privacy sweep (hard rules 6 and 9)", () => {
  const targets = pages(SOURCE, SPACE_S);
  const forks: (PageAccess | null)[] = [null, ...pages(FORK, SPACE_F)];

  it("never shows a proposal to someone who can't read the target, or on a deleted target", () => {
    for (const a of ACTORS)
      for (const t of targets)
        for (const f of forks) {
          if (!canViewProposal(a, t, f)) continue;
          expect(canRead(a, t)).toBe(true);
          expect(t.deleted).toBe(false);
        }
  });

  it("answers every refusal to see with not_found, or the token's missing read scope", () => {
    for (const a of ACTORS)
      for (const t of targets)
        for (const f of forks) {
          const d = proposalViewDenial(a, t, f);
          if (d === null || d.code === "not_found") continue;
          expect(d).toEqual({ code: "forbidden", need: "read", reason: "scope" });
          // Only someone who would see it with a read scope is told about the scope.
          expect(canViewProposal({ ...a, token: null } as Actor, t, f)).toBe(true);
        }
  });

  it("shows a proposal to the target's editors whatever the fork is", () => {
    for (const a of ACTORS)
      for (const t of targets) {
        const answers = new Set(forks.map((f) => canViewProposal(a, t, f)));
        if (canEdit(a, t)) expect([...answers]).toEqual([true]);
      }
  });

  it("lets only the target's editors decide and only the fork's managers change", () => {
    for (const a of ACTORS)
      for (const t of targets)
        for (const f of forks) {
          if (proposalDecideDenial(a, t, f) === null) expect(canEdit(a, t)).toBe(true);
          if (proposalChangeDenial(a, t, f) === null) {
            expect(f).not.toBeNull();
            expect(canManage(a, f as PageAccess, "share")).toBe(true);
            expect(canRead(a, t)).toBe(true);
          }
        }
  });

  it("forks only what the caller can read, only where the caller can create", () => {
    const spaces: SpaceAccess[] = [
      mySpace,
      othersSpace,
      { id: SPACE_F, kind: "team", ownerId: OTHER, role: "viewer" },
      { id: SPACE_F, kind: "team", ownerId: OTHER, role: "editor" },
    ];
    for (const a of ACTORS)
      for (const s of targets)
        for (const d of spaces) expect(canFork(a, s, d)).toBe(canRead(a, s) && canCreateIn(a, d));
  });
});
