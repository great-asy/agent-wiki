import { describe, expect, it } from "vitest";
import { type Actor, canEdit, canRead, type PageAccess } from "../src/permissions.js";
import {
  canFork,
  canSeeForkSource,
  canViewProposal,
  forkDenial,
  proposalDecideDenial,
  proposalUpdateDenial,
  proposalViewDenial,
  proposalWithdrawDenial,
  proposeDenial,
} from "../src/permissions-forks.js";
import {
  ACTORS,
  anonymous,
  FORK,
  ME,
  mySpace,
  othersSpace,
  page,
  pages,
  type Relation,
  SOURCE,
  SPACE_F,
  SPACE_S,
  session,
  token,
} from "./permissions-forks-fixtures.js";

// Table tests for the fork and merge-proposal predicates (design §12.11, D55).
// The matrix rows pin the decisions; permissions-forks-sweep.test.ts checks the
// privacy rules over every combination of actor, page relation, visibility,
// deletion and link_edit.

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
  // [who, relation to target, relation to fork, view, propose (fork side), update, withdraw, decide]
  type Row = [string, Relation, Relation, boolean, boolean, boolean, boolean, boolean];
  const rows: Row[] = [
    ["target owner, no fork access", "owner", "none", true, false, false, false, true],
    [
      "target editor (grant), no fork access",
      "grant_edit",
      "none",
      true,
      false,
      false,
      false,
      true,
    ],
    ["target space editor", "space_editor", "none", true, false, false, false, true],
    ["target reader only", "grant_read", "none", false, false, false, false, false],
    ["fork owner who can read the target", "grant_read", "owner", true, true, true, true, false],
    // Lost the target (or never could read it): can still take the proposal back.
    ["fork owner who can't read the target", "none", "owner", false, true, false, true, false],
    ["fork editor (not manager)", "grant_read", "grant_edit", false, false, false, false, false],
    ["owner of both", "owner", "owner", true, true, true, true, true],
    ["nobody", "none", "none", false, false, false, false, false],
  ];
  it.each(rows)("%s", (_who, t, f, view, propose, update, withdraw, decide) => {
    const target = page(SOURCE, SPACE_S, t);
    const fork = page(FORK, SPACE_F, f);
    const me = session();
    expect(canViewProposal(me, target, fork)).toBe(view);
    expect(proposeDenial(me, fork) === null).toBe(propose);
    expect(proposalUpdateDenial(me, target, fork) === null).toBe(update);
    expect(proposalWithdrawDenial(me, target, fork) === null).toBe(withdraw);
    expect(proposalDecideDenial(me, target, fork) === null).toBe(decide);
  });

  it("lets the fork's manager withdraw after losing the target, however it was lost", () => {
    const me = session();
    const fork = page(FORK, SPACE_F, "owner");
    const lost: [string, PageAccess][] = [
      ["grant revoked, or made private", page(SOURCE, SPACE_S, "none")],
      ["now behind a password", page(SOURCE, SPACE_S, "none", "password")],
      ["deleted", page(SOURCE, SPACE_S, "grant_read", "internal", true)],
    ];
    for (const [why, target] of lost) {
      expect(canViewProposal(me, target, fork), why).toBe(false);
      expect(proposalUpdateDenial(me, target, fork), why).toEqual({ code: "not_found" });
      expect(proposalWithdrawDenial(me, target, fork), why).toBeNull();
    }
    // A token restricted to the fork's space doesn't reach the target, but may withdraw.
    const readable = page(SOURCE, SPACE_S, "grant_read");
    expect(canViewProposal(token(["read", "share"], SPACE_F), readable, fork)).toBe(false);
    expect(proposalWithdrawDenial(token(["read", "share"], SPACE_F), readable, fork)).toBeNull();
    // A token of that manager without `share` is told about the scope only.
    const t = page(SOURCE, SPACE_S, "none");
    expect(proposalWithdrawDenial(token(["read", "write"]), t, fork)).toEqual({
      code: "forbidden",
      need: "share",
      reason: "scope",
    });
    // Someone who neither manages the fork nor sees the proposal still gets 404.
    expect(proposalWithdrawDenial(me, t, page(FORK, SPACE_F, "grant_edit"))).toEqual({
      code: "not_found",
    });
    // A deleted fork (it withdrew its proposal already) gives its manager no way in.
    expect(proposalWithdrawDenial(me, t, page(FORK, SPACE_F, "owner", "private", true))).toEqual({
      code: "not_found",
    });
  });

  it("makes every editor of a link_edit target a reviewer, and nobody who only reads", () => {
    for (const v of ["internal", "public"] as const) {
      const target = page(SOURCE, SPACE_S, "none", v, false, true);
      const nobodyFork = page(FORK, SPACE_F, "none");
      // Any signed-in member who can read it can edit it, so they review proposals to it.
      expect(canEdit(session(), target), v).toBe(true);
      expect(canViewProposal(session(), target, nobodyFork), v).toBe(true);
      expect(proposalDecideDenial(session(), target, nobodyFork), v).toBeNull();
      // Visitors can't use link_edit: they don't see or decide proposals.
      expect(canViewProposal(session("visitor"), target, nobodyFork), v).toBe(false);
      // Without link_edit the same members are only readers.
      const plain = page(SOURCE, SPACE_S, "none", v);
      expect(canViewProposal(session(), plain, nobodyFork), v).toBe(false);
    }
    // link_edit does nothing on private and password pages.
    for (const v of ["private", "password"] as const) {
      const target = page(SOURCE, SPACE_S, "none", v, false, true);
      expect(canViewProposal(session("member", [SOURCE]), target, null), v).toBe(false);
    }
  });

  it("treats a password target like any other: unlocking makes a reader, not a reviewer", () => {
    const fork = page(FORK, SPACE_F, "none");
    const locked = page(SOURCE, SPACE_S, "none", "password");
    expect(proposalViewDenial(session(), locked, fork)).toEqual({ code: "not_found" });
    // Unlocked: a reader of the target, still not one of its editors.
    expect(canRead(session("member", [SOURCE]), locked)).toBe(true);
    expect(canViewProposal(session("member", [SOURCE]), locked, fork)).toBe(false);
    // An editor by grant reviews it without unlocking.
    const granted = page(SOURCE, SPACE_S, "grant_edit", "password");
    expect(canViewProposal(session(), granted, fork)).toBe(true);
    // The fork's manager sees their proposal while they can read the target, unlocked included.
    const mine = page(FORK, SPACE_F, "owner");
    expect(canViewProposal(session(), locked, mine)).toBe(false);
    expect(canViewProposal(session("member", [SOURCE]), locked, mine)).toBe(true);
  });

  it("makes deployment admins reviewers of every proposal they can reach", () => {
    const admin = session("admin");
    for (const v of ["private", "password", "internal", "public"] as const) {
      const target = page(SOURCE, SPACE_S, "none", v);
      expect(canViewProposal(admin, target, null), v).toBe(true);
      expect(proposalDecideDenial(admin, target, null), v).toBeNull();
    }
    // An admin's token without the `admin` scope is an ordinary member.
    const noAdmin: Actor = {
      kind: "user",
      userId: ME,
      role: "admin",
      token: { id: "tk_token00000000", scopes: ["read", "write"], spaceId: null },
      unlocked: [],
    };
    expect(canViewProposal(noAdmin, page(SOURCE, SPACE_S, "none"), null)).toBe(false);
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
    for (const deny of [proposalUpdateDenial, proposalWithdrawDenial]) {
      for (const f of ["none", "grant_read", "grant_edit"] as const) {
        expect(deny(me, target, page(FORK, SPACE_F, f))).toEqual({
          code: "forbidden",
          need: "manage",
        });
      }
      expect(deny(me, target, null)).toEqual({ code: "forbidden", need: "manage" });
    }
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
    for (const deny of [proposalUpdateDenial, proposalWithdrawDenial]) {
      expect(deny(token(["read", "write"]), target, fork)).toEqual({
        code: "forbidden",
        need: "share",
        reason: "scope",
      });
      expect(deny(token(["read", "share"]), target, fork)).toBeNull();
    }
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
