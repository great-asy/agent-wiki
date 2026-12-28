import { CLOSED_PROPOSAL_RETENTION_DAYS } from "@awiki/core";
import { describe, expect, it } from "vitest";
import { runCleanup, transaction } from "../../src/index.js";
import { useProposals } from "../http/proposals-helpers.js";
import { makeUser } from "../store/fixtures.js";
import { ENGINES, useDb } from "../store/harness.js";
import { count, DAY, seedPage } from "./cleanup-fixtures.js";

const HOUR = 60 * 60 * 1000;

// D55, §18.4: a fork deleted at t withdraws its proposal at t and is purged at
// t + the trash time. A proposal withdrawn by hand at t must go in the same
// hour, or reviewers could tell the two apart. The first describe goes through
// the real routes (`DELETE /pages`, withdraw); the second pins each state on
// seeded rows.
for (const engine of ENGINES) {
  describe(`closed merge proposals through the routes and the cleanup (D55, ${engine.name})`, () => {
    const fx = useProposals(engine);
    const { a, ok, proposed, reject, withdraw, proposalRow } = fx;
    const cleanup = (o: Partial<Parameters<typeof runCleanup>[0]> = {}) =>
      runCleanup({ db: a.db(), clock: a.clock, ...o });

    it("removes a proposal withdrawn by deleting its fork and one withdrawn by hand in the same hour", async () => {
      const byDelete = await proposed();
      const byHand = await proposed();
      await fx.deletePage(byDelete.bob, byDelete.fork);
      ok(await withdraw(byHand.bob, byHand.mp));
      const rows = [await proposalRow(byDelete.mp), await proposalRow(byHand.mp)];
      expect(rows.map((r) => r?.state)).toEqual(["withdrawn", "withdrawn"]);
      const closedAt = rows[0]?.closed_at as number;
      expect(rows[1]?.closed_at).toBe(closedAt);

      a.clock.advance(CLOSED_PROPOSAL_RETENTION_DAYS * DAY - HOUR);
      let r = await cleanup();
      expect(r.merge_proposals).toBe(0);
      expect(await proposalRow(byDelete.mp)).toBeDefined();
      expect(await proposalRow(byHand.mp)).toBeDefined();
      expect(await count(a.db(), "pages", "id", byDelete.fork)).toBe(1);

      a.clock.advance(HOUR);
      r = await cleanup();
      // Both by the proposal step, which runs before the purge takes the fork.
      expect(r.merge_proposals).toBe(2);
      expect(await proposalRow(byDelete.mp)).toBeUndefined();
      expect(await proposalRow(byHand.mp)).toBeUndefined();
      expect(await count(a.db(), "pages", "id", byDelete.fork)).toBe(0);
      expect(a.clock.now() - closedAt).toBe(CLOSED_PROPOSAL_RETENTION_DAYS * DAY);
    });

    it("deletes them in batches of the cleanup's size, before purging pages", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        const p = await proposed();
        ok(await reject(p.alice, p.mp, { head: p.head.id }));
        ids.push(p.mp);
      }
      a.clock.advance(CLOSED_PROPOSAL_RETENTION_DAYS * DAY);
      const batches: [string, number][] = [];
      const r = await cleanup({
        batchSize: 1,
        afterBatch: (kind, n) => {
          batches.push([kind, n]);
        },
      });
      const mine = batches.filter(([k]) => k === "merge_proposals").map(([, n]) => n);
      expect(mine).toEqual([1, 1, 1, 0]);
      expect(r.merge_proposals).toBe(3);
      const kinds = batches.map(([k]) => k);
      expect(kinds.lastIndexOf("merge_proposals")).toBeLessThan(kinds.indexOf("pages"));
      for (const id of ids) expect(await proposalRow(id)).toBeUndefined();
    });
  });

  describe(`closed merge proposal retention (D55, ${engine.name})`, () => {
    const t = useDb(engine);

    for (const state of ["rejected", "withdrawn"] as const) {
      it(`deletes a proposal ${state} by hand exactly CLOSED_PROPOSAL_RETENTION_DAYS after it closed, and keeps accepted ones`, async () => {
        const db = t.db();
        const owner = (await makeUser(db, t.clock)).user;
        const other = (await makeUser(db, t.clock)).user;
        const { page, fork } = await seedPage(db, t.clock, owner.id, other.id);
        t.clock.advance(5 * HOUR);
        const closedAt = t.clock.now();
        await transaction(
          db,
          (ctx) =>
            ctx.q
              .updateTable("merge_proposals")
              .set({ state, closed_by: owner.id, closed_at: closedAt, updated_at: closedAt })
              .where("fork_page_id", "=", fork.id)
              .execute(),
          t.clock,
        );
        t.clock.advance(CLOSED_PROPOSAL_RETENTION_DAYS * DAY - HOUR);
        let r = await runCleanup({ db, clock: t.clock });
        expect(r.merge_proposals).toBe(0);
        expect(await count(db, "merge_proposals", "fork_page_id", fork.id)).toBe(1);

        t.clock.advance(HOUR);
        r = await runCleanup({ db, clock: t.clock });
        expect(r.merge_proposals).toBe(1);
        expect(await count(db, "merge_proposals", "fork_page_id", fork.id)).toBe(0);
        // The accepted one (the page's own, to its source) stays while both pages exist.
        expect(await count(db, "merge_proposals", "fork_page_id", page.id)).toBe(1);
        // Both pages are untouched.
        expect(await count(db, "pages", "id", fork.id)).toBe(1);
      });
    }
  });
}
