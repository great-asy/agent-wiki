import { describe, expect, it } from "vitest";
import { MERGE_PROPOSAL_STATES } from "../src/forks.js";
import type { PageAccess } from "../src/permissions.js";
import {
  canViewProposal,
  proposalWithdrawDenial,
  type WithdrawTarget,
  withdrawOutcome,
} from "../src/permissions-forks.js";
import {
  ACTORS,
  anonymous,
  FORK,
  page,
  pages,
  SOURCE,
  SPACE_F,
  SPACE_S,
  session,
  token,
} from "./permissions-forks-fixtures.js";

// What withdrawing answers (D55, §12.11): a caller who can't see the proposal
// gets the same answer whatever the id names, so it can't tell an unknown id
// from a proposal that is open, decided, withdrawn, or on a deleted target.

const targets = pages(SOURCE, SPACE_S);
const forks: (PageAccess | null)[] = [null, ...pages(FORK, SPACE_F)];

describe("withdraw answers (D55)", () => {
  // One pass over every actor × target × fork × state (311k cases), collecting
  // what breaks each rule; an expect per case would take too long.
  const broken = {
    sameAsUnknown: [] as string[],
    withdraws: [] as string[],
    tells: [] as string[],
  };
  let unseen = 0;
  for (const a of ACTORS) {
    const unknown = JSON.stringify(withdrawOutcome(a, null).answer);
    const scopes = a.kind === "user" && a.token !== null ? a.token.scopes : null;
    const scoped = !scopes || (scopes.includes("read") && scopes.includes("share"));
    for (const t of targets)
      for (const f of forks) {
        const sees = canViewProposal(a, t, f);
        const may = proposalWithdrawDenial(a, t, f) === null;
        for (const state of MERGE_PROPOSAL_STATES) {
          const { answer, withdrawn } = withdrawOutcome(a, { state, target: t, fork: f });
          const where = () => JSON.stringify({ a, t, f, state, answer, withdrawn });
          if (!sees) {
            unseen++;
            if (JSON.stringify(answer) !== unknown) broken.sameAsUnknown.push(where());
          }
          if (withdrawn !== (a.kind === "user" && scoped && state === "open" && may))
            broken.withdraws.push(where());
          const toViewersOnly =
            answer.status === 200 ||
            answer.status === 409 ||
            (answer.status === 403 && answer.denial.code === "forbidden" && !answer.denial.reason);
          if (![200, 204, 401, 403, 409].includes(answer.status) || (toViewersOnly && !sees))
            broken.tells.push(where());
        }
      }
  }

  it("answers a caller who can't see the proposal exactly as for an unknown id", () => {
    expect(unseen).toBeGreaterThan(0);
    expect(broken.sameAsUnknown.slice(0, 3)).toEqual([]);
  });

  it("withdraws exactly when the proposal is open and the caller may withdraw it", () => {
    expect(broken.withdraws.slice(0, 3)).toEqual([]);
  });

  it("never answers 404, and says more than 204 only to those who see the proposal", () => {
    expect(broken.tells.slice(0, 3)).toEqual([]);
  });

  it("gives the fork owner who lost the target 204 for every case, and withdraws only an open one", () => {
    const me = session();
    const fork = page(FORK, SPACE_F, "owner");
    const lost = [
      page(SOURCE, SPACE_S, "none"),
      page(SOURCE, SPACE_S, "none", "password"),
      page(SOURCE, SPACE_S, "grant_read", "internal", true),
    ];
    expect(withdrawOutcome(me, null)).toEqual({ answer: { status: 204 }, withdrawn: false });
    for (const target of lost) {
      const at = (state: WithdrawTarget["state"]) => withdrawOutcome(me, { state, target, fork });
      expect(at("open")).toEqual({ answer: { status: 204 }, withdrawn: true });
      for (const s of ["accepted", "rejected", "withdrawn"] as const)
        expect(at(s)).toEqual({ answer: { status: 204 }, withdrawn: false });
    }
  });

  it("gives someone with nothing to do with either page the same 204, and withdraws nothing", () => {
    const me = session();
    const target = page(SOURCE, SPACE_S, "grant_read");
    const fork = page(FORK, SPACE_F, "grant_edit");
    for (const state of MERGE_PROPOSAL_STATES)
      expect(withdrawOutcome(me, { state, target, fork })).toEqual({
        answer: { status: 204 },
        withdrawn: false,
      });
  });

  it("tells those who see it what happened", () => {
    const target = page(SOURCE, SPACE_S, "grant_read");
    const mine = page(FORK, SPACE_F, "owner");
    const me = session();
    expect(withdrawOutcome(me, { state: "open", target, fork: mine })).toEqual({
      answer: { status: 200 },
      withdrawn: true,
    });
    expect(withdrawOutcome(me, { state: "rejected", target, fork: mine })).toEqual({
      answer: { status: 409, reason: "proposal_state", state: "rejected" },
      withdrawn: false,
    });
    // A reviewer who doesn't manage the fork.
    const reviewed = page(SOURCE, SPACE_S, "owner");
    expect(
      withdrawOutcome(me, { state: "open", target: reviewed, fork: page(FORK, SPACE_F, "none") }),
    ).toEqual({
      answer: { status: 403, denial: { code: "forbidden", need: "manage" } },
      withdrawn: false,
    });
  });

  it("decides authentication and token scopes before looking at the proposal", () => {
    const target = page(SOURCE, SPACE_S, "owner");
    const fork = page(FORK, SPACE_F, "owner");
    const cases = [null, { state: "open", target, fork } as const];
    for (const p of cases) {
      expect(withdrawOutcome(anonymous, p)).toEqual({ answer: { status: 401 }, withdrawn: false });
      expect(withdrawOutcome(token(["read", "write"]), p)).toEqual({
        answer: { status: 403, denial: { code: "forbidden", need: "share", reason: "scope" } },
        withdrawn: false,
      });
      expect(withdrawOutcome(token(["share"]), p).answer).toEqual({
        status: 403,
        denial: { code: "forbidden", need: "read", reason: "scope" },
      });
    }
  });
});
