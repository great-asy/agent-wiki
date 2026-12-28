import { CLOSED_PROPOSAL_RETENTION_DAYS } from "@awiki/core";
import { describe, expect, it } from "vitest";
import { runCleanup, transaction } from "../../src/index.js";
import { makeUser } from "../store/fixtures.js";
import { ENGINES, useDb } from "../store/harness.js";
import { count, DAY, seedPage, softDelete } from "./cleanup-fixtures.js";

const HOUR = 60 * 60 * 1000;

// D55, §18.4: a fork deleted at t withdraws its proposal at t and is purged at
// t + the trash time, taking the proposal with it. A proposal withdrawn by hand
// at t must go at the same hour, or reviewers could tell the two apart. This
// pins the first half on the real cleanup: the purge removes a deleting fork's
// withdrawn proposal exactly CLOSED_PROPOSAL_RETENTION_DAYS after it closed.
// The second half is the cleanup step #233 adds with the first proposals.
for (const engine of ENGINES) {
  describe(`closed merge proposal retention (D55, ${engine.name})`, () => {
    const t = useDb(engine);

    it("removes a deleted fork's withdrawn proposal exactly CLOSED_PROPOSAL_RETENTION_DAYS after it closed", async () => {
      const db = t.db();
      const owner = (await makeUser(db, t.clock)).user;
      const other = (await makeUser(db, t.clock)).user;
      const { fork } = await seedPage(db, t.clock, owner.id, other.id);
      // Deleting the fork withdraws its open proposal at the same time (#231 and
      // #233 do this in the delete's transaction; here, at the same clock).
      await softDelete(db, t.clock, fork.id);
      const closedAt = t.clock.now();
      await transaction(
        db,
        (ctx) =>
          ctx.q
            .updateTable("merge_proposals")
            .set({ state: "withdrawn", closed_by: other.id, closed_at: closedAt })
            .where("fork_page_id", "=", fork.id)
            .where("state", "=", "open")
            .execute(),
        t.clock,
      );
      expect(await count(db, "merge_proposals", "fork_page_id", fork.id)).toBe(1);

      t.clock.advance(CLOSED_PROPOSAL_RETENTION_DAYS * DAY - HOUR);
      await runCleanup({ db, clock: t.clock });
      expect(await count(db, "merge_proposals", "fork_page_id", fork.id)).toBe(1);

      t.clock.advance(HOUR);
      await runCleanup({ db, clock: t.clock });
      expect(await count(db, "pages", "id", fork.id)).toBe(0);
      expect(await count(db, "merge_proposals", "fork_page_id", fork.id)).toBe(0);
      expect(t.clock.now() - closedAt).toBe(CLOSED_PROPOSAL_RETENTION_DAYS * DAY);
    });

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
