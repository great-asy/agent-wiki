import { describe, expect, it } from "vitest";
import {
  DAY_MS,
  type Db,
  dayOf,
  foldedThrough,
  foldRange,
  getJobByKey,
  JobWorker,
  jobHandlers,
  markFolded,
  READ_FOLD_JOB,
  READ_FOLD_MARK_KEY,
  readCtx,
  readFoldKey,
  readsThrough,
  runCleanup,
  runReadFold,
  scheduleReadFold,
  transaction,
} from "../../src/index.js";
import { makePage, makeUser } from "../store/fixtures.js";
import { ENGINES, type TestClock, useDb } from "../store/harness.js";
import { personalSpace, quiet } from "./cleanup-fixtures.js";

/**
 * The hourly read fold (D54, §18.6, #192): grace hour, upsert and refold,
 * `through`, idempotent across reruns, restarts and instances, and the
 * cleanup that follows `through`.
 */

const HOUR = 3_600_000;

for (const engine of ENGINES) {
  describe(`read fold (${engine.name})`, () => {
    const t = useDb(engine);

    /** A fresh UTC day after every earlier test's days (`through` only moves forward). */
    function freshDay(clock: TestClock): number {
      const day = dayOf(clock.now()) + 60;
      clock.t = day * DAY_MS + 12 * HOUR;
      return day;
    }
    const at = (day: number, hour: number, minute = 0) => {
      t.clock.t = day * DAY_MS + hour * HOUR + minute * 60_000;
    };

    async function setup(people: number) {
      const db = t.db();
      const owner = (await makeUser(db, t.clock)).user;
      const spaceId = (await personalSpace(db, owner.id)) as string;
      const page = async () =>
        (await makePage(db, t.clock, { spaceId, ownerId: owner.id })).page.id;
      const users: string[] = [];
      for (let i = 0; i < people; i++) users.push((await makeUser(db, t.clock)).user.id);
      return { db, a: await page(), b: await page(), users };
    }

    async function readOn(db: Db, pageId: string, users: string[], day: number) {
      await db.kysely
        .insertInto("page_readers")
        .values(users.map((user_id) => ({ page_id: pageId, day, user_id })))
        .execute();
    }

    async function daily(db: Db, pageId: string) {
      const rows = await db.kysely
        .selectFrom("page_reads")
        .select(["day", "readers"])
        .where("page_id", "=", pageId)
        .orderBy("day")
        .execute();
      return rows.map((r) => [r.day, r.readers]);
    }

    const fold = () => runReadFold({ db: t.db(), clock: t.clock });

    it("picks the days: yesterday from 01:00 UTC, and the day before it again", () => {
      const d = 20_813;
      // Nothing recorded: the 30 days a window can show.
      expect(foldRange(d * DAY_MS + 12 * HOUR, null)).toEqual(
        Array.from({ length: 30 }, (_, i) => d - 30 + i),
      );
      // 00:59: yesterday is not over long enough; 01:00 it is.
      expect(foldRange(d * DAY_MS + HOUR - 1, d - 2)).toEqual([d - 3, d - 2]);
      expect(foldRange(d * DAY_MS + HOUR, d - 2)).toEqual([d - 2, d - 1]);
      // Later the same day: the last folded day and the one before, again.
      expect(foldRange(d * DAY_MS + 20 * HOUR, d - 1)).toEqual([d - 2, d - 1]);
      // Behind by days: every day after the last folded one, from it.
      expect(foldRange(d * DAY_MS + 2 * HOUR, d - 5)).toEqual([d - 5, d - 4, d - 3, d - 2, d - 1]);
      // Far behind: no further back than a window reaches.
      expect(foldRange(d * DAY_MS + 2 * HOUR, d - 90)[0]).toBe(d - 30);
    });

    it("waits an hour after midnight, then folds yesterday and moves `through`", async () => {
      const d = freshDay(t.clock);
      const { db, a, users } = await setup(3);
      await readOn(db, a, users, d);
      at(d + 1, 0, 59);
      await fold();
      expect(await daily(db, a)).toEqual([]);
      expect(await readsThrough(readCtx(db, t.clock))).toBe(d - 1);

      at(d + 1, 1);
      const r = await fold();
      expect(r.days).toEqual([d - 1, d]);
      expect(r.through).toBe(d);
      expect(await daily(db, a)).toEqual([[d, 3]]);
      expect(await readsThrough(readCtx(db, t.clock))).toBe(d);
    });

    it("picks up a read written after its day was folded, on the next run", async () => {
      const d = freshDay(t.clock);
      const { db, a, users } = await setup(4);
      await readOn(db, a, users.slice(0, 3), d);
      at(d + 1, 1);
      await fold();
      expect(await daily(db, a)).toEqual([[d, 3]]);
      // A request over midnight, or a slow clock, writes for day d at 01:30.
      await readOn(db, a, users.slice(3), d);
      at(d + 1, 2);
      await fold();
      expect(await daily(db, a)).toEqual([[d, 4]]);
      // Still caught the next day, when d is the day before the last folded one.
      await db.kysely.deleteFrom("page_readers").where("page_id", "=", a).execute();
      await readOn(db, a, users.slice(0, 2), d);
      at(d + 2, 1);
      await fold();
      expect(await daily(db, a)).toEqual([[d, 2]]);
    });

    it("gives the same rows and `through` however often it runs", async () => {
      const d = freshDay(t.clock);
      const { db, a, b, users } = await setup(6);
      await readOn(db, a, users, d - 1);
      await readOn(db, a, users.slice(0, 2), d);
      await readOn(db, b, users.slice(0, 1), d);
      at(d + 1, 1);
      const first = await fold();
      const rows = [await daily(db, a), await daily(db, b)];
      expect(rows).toEqual([
        [
          [d - 1, 6],
          [d, 2],
        ],
        [[d, 1]],
      ]);
      for (let i = 0; i < 3; i++) {
        const again = await fold();
        expect(again.through).toBe(first.through);
        expect([await daily(db, a), await daily(db, b)]).toEqual(rows);
      }
      // Two runs at once (a lost lease): the same rows, and `through` doesn't move back.
      const both = await Promise.all([fold(), fold()]);
      expect(both.map((r) => r.through)).toEqual([d, d]);
      expect([await daily(db, a), await daily(db, b)]).toEqual(rows);
    });

    it("never moves `through` back", async () => {
      const d = freshDay(t.clock);
      const db = t.db();
      await transaction(db, (tx) => markFolded(tx, d - 1), t.clock);
      await transaction(db, (tx) => markFolded(tx, d - 3), t.clock);
      expect(await foldedThrough(readCtx(db, t.clock))).toBe(d - 1);
      await Promise.all(
        [d - 2, d - 1, d - 4].map((x) => transaction(db, (tx) => markFolded(tx, x), t.clock)),
      );
      expect(await foldedThrough(readCtx(db, t.clock))).toBe(d - 1);
    });

    it("leaves `through` where it was when a run stops halfway, and finishes on the next", async () => {
      const d = freshDay(t.clock);
      const { db, a, users } = await setup(2);
      at(d - 2, 1);
      await fold(); // through = d − 3
      const before = await foldedThrough(readCtx(db, t.clock));
      expect(before).toBe(d - 3);
      for (const day of [d - 2, d - 1, d]) await readOn(db, a, users, day);

      at(d + 1, 1);
      const stop = new AbortController();
      await expect(
        runReadFold({
          db,
          clock: t.clock,
          signal: stop.signal,
          duringDay: (day) => {
            if (day === d - 1) stop.abort(new Error("lease lost"));
          },
        }),
      ).rejects.toThrow("lease lost");
      // d − 2 committed, d − 1 rolled back, d never started; `through` unchanged.
      expect(await daily(db, a)).toEqual([[d - 2, 2]]);
      expect(await foldedThrough(readCtx(db, t.clock))).toBe(before);

      // A restart: the next run picks up from `through` and finishes.
      const r = await fold();
      expect(r.days).toEqual([d - 3, d - 2, d - 1, d]);
      expect(await daily(db, a)).toEqual([
        [d - 2, 2],
        [d - 1, 2],
        [d, 2],
      ]);
      expect(r.through).toBe(d);
    });

    it("runs once an hour however many instances schedule it and run workers", async () => {
      const d = freshDay(t.clock);
      const { db, a, users } = await setup(2);
      await readOn(db, a, users, d);
      at(d + 1, 1, 5);
      const created = await Promise.all([1, 2, 3].map(() => scheduleReadFold(db, t.clock)));
      expect(created.filter(Boolean)).toHaveLength(1);
      const workers = [1, 2].map(
        () =>
          new JobWorker({
            db,
            clock: t.clock,
            log: quiet,
            handlers: jobHandlers({ db, clock: t.clock }),
          }),
      );
      const ran = await Promise.all(workers.map((w) => w.drain()));
      expect(ran.reduce((x, y) => x + y, 0)).toBe(1);
      const key = readFoldKey(t.clock.now());
      expect(key).toBe(`${READ_FOLD_JOB}:${new Date(t.clock.now()).toISOString().slice(0, 13)}`);
      expect((await getJobByKey(readCtx(db, t.clock), key))?.state).toBe("done");
      expect(await daily(db, a)).toEqual([[d, 2]]);
      expect(await foldedThrough(readCtx(db, t.clock))).toBe(d);
      // Later that hour nothing runs again; the next hour does.
      at(d + 1, 1, 50);
      expect(await scheduleReadFold(db, t.clock)).toBe(false);
      at(d + 1, 2, 0);
      expect(await scheduleReadFold(db, t.clock)).toBe(true);
      expect(await workers[0]?.drain()).toBe(1);
    });

    it("lets the cleanup hold rows back while the fold is behind, and keeps its marker", async () => {
      const d = freshDay(t.clock);
      const { db, a, users } = await setup(1);
      at(d, 1);
      await fold(); // through = d − 1
      for (let k = 0; k <= 40; k++) await readOn(db, a, users, d - k);
      // The fold stops for 3 days: `through` stays d − 1, its window needs d − 30.
      at(d + 3, 12);
      expect(await readsThrough(readCtx(db, t.clock))).toBe(d - 1);
      await runCleanup({ db, clock: t.clock });
      const days = async () =>
        (
          await db.kysely
            .selectFrom("page_readers")
            .select("day")
            .where("page_id", "=", a)
            .orderBy("day")
            .execute()
        ).map((r) => r.day);
      // min(today − 31, through − 29) = min(d − 28, d − 30) = d − 30.
      expect((await days())[0]).toBe(d - 30);
      // The fold catches up: the cutoff goes back to today − 31.
      await fold();
      expect(await readsThrough(readCtx(db, t.clock))).toBe(d + 2);
      await runCleanup({ db, clock: t.clock });
      expect((await days())[0]).toBe(d + 3 - 31);

      // The marker is state, not a finished job: job retention never deletes it.
      t.clock.advance(20 * DAY_MS);
      await runCleanup({ db, clock: t.clock });
      expect(await getJobByKey(readCtx(db, t.clock), READ_FOLD_MARK_KEY)).toBeDefined();
      expect(await foldedThrough(readCtx(db, t.clock))).toBe(d + 2);
    });
  });
}
