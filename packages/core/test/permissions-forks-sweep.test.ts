import { describe, expect, it } from "vitest";
import {
  type Actor,
  canCreateIn,
  canEdit,
  canManage,
  canRead,
  type PageAccess,
  type SpaceAccess,
} from "../src/permissions.js";
import {
  canFork,
  canViewProposal,
  proposalDecideDenial,
  proposalUpdateDenial,
  proposalViewDenial,
  proposalWithdrawDenial,
  proposeDenial,
} from "../src/permissions-forks.js";
import {
  ACTORS,
  FORK,
  type LabelledPage,
  labelledPages,
  mySpace,
  OTHER,
  othersSpace,
  pages,
  type Relation,
  SOURCE,
  SPACE_F,
  SPACE_S,
} from "./permissions-forks-fixtures.js";

// The sweep (design §12.11, D55): every actor against every pair of pages, over
// relation, visibility (password included), deletion and link_edit. The
// matrix rows that pin each decision are in permissions-forks.test.ts.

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

  it("shows a proposal exactly to the target's editors and to the fork's managers", () => {
    // Written out from §12.11 for the fixture's actors and pages, not from the
    // predicates: who edits a target, who manages a fork.
    const EDITS: Record<Relation, boolean> = {
      none: false,
      grant_read: false,
      grant_edit: true,
      space_editor: true,
      owner: true,
    };
    const user = (a: Actor) => (a.kind === "user" ? a : null);
    const reaches = (a: Actor, spaceId: string) => {
      const t = user(a)?.token;
      return !t || ((t.spaceId === null || t.spaceId === spaceId) && t.scopes.includes("read"));
    };
    const admin = (a: Actor) => user(a)?.role === "admin" && !user(a)?.token;
    const reviews = (a: Actor, t: LabelledPage) =>
      user(a) !== null &&
      (admin(a) ||
        EDITS[t.rel] ||
        (t.page.linkEdit &&
          (t.visibility === "internal" || t.visibility === "public") &&
          user(a)?.role === "member"));
    const managesFork = (a: Actor, f: LabelledPage | null) =>
      f !== null &&
      !f.page.deleted &&
      user(a) !== null &&
      reaches(a, SPACE_F) &&
      (admin(a) || f.rel === "owner");
    const forkLabels: (LabelledPage | null)[] = [null, ...labelledPages(FORK, SPACE_F)];
    let seen = 0;
    for (const a of ACTORS)
      for (const t of labelledPages(SOURCE, SPACE_S))
        for (const f of forkLabels) {
          const expected =
            !t.page.deleted &&
            reaches(a, SPACE_S) &&
            (reviews(a, t) || (managesFork(a, f) && canRead(a, t.page)));
          const got = canViewProposal(a, t.page, f?.page ?? null);
          expect(got, `${JSON.stringify(a)} ${t.rel}/${t.visibility} ${f?.rel}`).toBe(expected);
          if (got) seen++;
        }
    expect(seen).toBeGreaterThan(0);
  });

  it("lets only the target's editors decide and only the fork's managers change", () => {
    for (const a of ACTORS)
      for (const t of targets)
        for (const f of forks) {
          if (proposalDecideDenial(a, t, f) === null) expect(canEdit(a, t)).toBe(true);
          if (proposalUpdateDenial(a, t, f) === null) {
            expect(f).not.toBeNull();
            expect(canManage(a, f as PageAccess, "share")).toBe(true);
            expect(canRead(a, t)).toBe(true);
          }
          // Withdrawing needs the fork only, not the target.
          const fm = f !== null && canManage(a, f, "share");
          expect(proposalWithdrawDenial(a, t, f) === null, "withdraw").toBe(fm);
        }
  });

  it("never tells someone who can't see a proposal more than 404 when they withdraw", () => {
    for (const a of ACTORS)
      for (const t of targets)
        for (const f of forks) {
          if (canViewProposal(a, t, f)) continue;
          const d = proposalWithdrawDenial(a, t, f);
          if (d === null || d.code === "not_found") continue;
          // Only a scope the token lacks on the fork, never anything about the target.
          expect(d.code === "forbidden" && d.reason === "scope").toBe(true);
          expect(proposeDenial(a, f as PageAccess)).toEqual(d);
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
