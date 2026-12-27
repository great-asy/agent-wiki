import { describe, expect, it } from "vitest";
import { type Db, READ_STATS_KEEP_DAYS, readStatsCutoff, runCleanup } from "../../src/index.js";
import { makePage, makeUser } from "../store/fixtures.js";
import { ENGINES, type TestClock, useDb } from "../store/harness.js";
import { DAY, personalSpace } from "./cleanup-fixtures.js";

/**
 * The hourly cleanup's read-stats step (§18.4, D54): `page_readers` and
 * `page_reads` rows go once their day is before today − 31, the 30-day window
 * ending at `through` plus the fold's lag; nothing a window can still show.
 */

const dayOf = (ms: number) => Math.floor(ms / DAY);

async function setup(db: Db, clock: TestClock, people: number) {
  const owner = (await makeUser(db, clock)).user;
  const spaceId = (await personalSpace(db, owner.id)) as string;
  const page = async () => (await makePage(db, clock, { spaceId, ownerId: owner.id })).page.id;
  const users = [owner.id];
  for (let i = 1; i < people; i++) users.push((await makeUser(db, clock)).user.id);
  return { a: await page(), b: await page(), users };
}

/** One read record per user on each day, and the day's folded count. */
async function seed(db: Db, pageId: string, users: string[], days: number[]) {
  for (const day of days) {
    await db.kysely
      .insertInto("page_readers")
      .values(users.map((user_id) => ({ page_id: pageId, day, user_id })))
      .execute();
    await db.kysely
      .insertInto("page_reads")
      .values({ page_id: pageId, day, readers: users.length })
      .execute();
  }
}

async function daysLeft(db: Db, pageId: string) {
  const readers = await db.kysely
    .selectFrom("page_readers")
    .select("day")
    .distinct()
    .where("page_id", "=", pageId)
    .orderBy("day")
    .execute();
  const reads = await db.kysely
    .selectFrom("page_reads")
    .select("day")
    .where("page_id", "=", pageId)
    .orderBy("day")
    .execute();
  return { page_readers: readers.map((r) => r.day), page_reads: reads.map((r) => r.day) };
}

for (const engine of ENGINES) {
  describe(`cleanup: read stats (${engine.name})`, () => {
    const t = useDb(engine);

    it("deletes rows before today − 31, keeps the boundary day and later, on both tables", async () => {
      const db = t.db();
      // 00:30 UTC: yesterday isn't folded yet, so `through` is today − 2 and
      // `last_30_days` is today − 31 … today − 2.
      t.clock.t = Date.UTC(2026, 11, 27, 0, 30);
      const today = dayOf(t.clock.now());
      const { a, b, users } = await setup(db, t.clock, 2);
      await seed(
        db,
        a,
        users,
        [40, 33, 32, 31, 30, 2, 1, 0].map((d) => today - d),
      );
      // Another page with only rows still in the window.
      await seed(
        db,
        b,
        users,
        [31, 29, 1].map((d) => today - d),
      );
      const bBefore = await daysLeft(db, b);

      const result = await runCleanup({ db, clock: t.clock });
      expect(result).toMatchObject({ page_readers: 3 * users.length, page_reads: 3 });
      const kept = [31, 30, 2, 1, 0].map((d) => today - d);
      expect(await daysLeft(db, a)).toEqual({ page_readers: kept, page_reads: kept });
      expect(await daysLeft(db, b)).toEqual(bBefore);

      // Still today at 23:59:59.999: the boundary day stays.
      t.clock.t = Date.UTC(2026, 11, 28) - 1;
      await runCleanup({ db, clock: t.clock });
      expect((await daysLeft(db, a)).page_reads).toEqual(kept);

      // Next UTC day: today − 31 is now day − 32 and goes, from both pages.
      t.clock.t = Date.UTC(2026, 11, 28);
      const r2 = await runCleanup({ db, clock: t.clock });
      expect(r2).toMatchObject({ page_readers: 2 * users.length, page_reads: 2 });
      const next = [30, 2, 1, 0].map((d) => today - d);
      expect(await daysLeft(db, a)).toEqual({ page_readers: next, page_reads: next });
      const bNext = [29, 1].map((d) => today - d);
      expect(await daysLeft(db, b)).toEqual({ page_readers: bNext, page_reads: bNext });
    });

    it("deletes in batches until no old row is left", async () => {
      const db = t.db();
      t.clock.t = Date.UTC(2026, 11, 29, 12);
      await runCleanup({ db, clock: t.clock }); // what the test before left behind
      const today = dayOf(t.clock.now());
      const { a, b, users } = await setup(db, t.clock, 2);
      // 7 old days on one page and 1 on another: 16 records and 8 counts.
      await seed(
        db,
        a,
        users,
        [38, 37, 36, 35, 34, 33, 32].map((d) => today - d),
      );
      await seed(db, b, users, [today - 32, today - 31]);
      const batches: Record<string, number[]> = { page_readers: [], page_reads: [] };
      const result = await runCleanup({
        db,
        clock: t.clock,
        batchSize: 3,
        afterBatch: (kind, n) => {
          batches[kind]?.push(n);
        },
      });
      expect(result).toMatchObject({ page_readers: 16, page_reads: 8 });
      expect(batches.page_readers).toEqual([3, 3, 3, 3, 3, 1]);
      expect(batches.page_reads).toEqual([3, 3, 2]);
      expect(await daysLeft(db, a)).toEqual({ page_readers: [], page_reads: [] });
      expect(await daysLeft(db, b)).toEqual({
        page_readers: [today - 31],
        page_reads: [today - 31],
      });
    });

    it("holds rows back while the fold is behind: never a day the window ending at `through` covers", () => {
      const now = Date.UTC(2026, 11, 27, 0, 30);
      const today = dayOf(now);
      expect(READ_STATS_KEEP_DAYS).toBe(31);
      expect(readStatsCutoff(now)).toBe(today - 31);
      // On time (`through` is yesterday, or the day before in the first hour).
      expect(readStatsCutoff(now, today - 1)).toBe(today - 31);
      expect(readStatsCutoff(now, today - 2)).toBe(today - 31);
      // Behind: the window `through − 29 … through` is kept whole.
      expect(readStatsCutoff(now, today - 3)).toBe(today - 32);
      expect(readStatsCutoff(now, today - 10)).toBe(today - 39);
      for (const through of [today - 1, today - 2, today - 3, today - 10]) {
        expect(readStatsCutoff(now, through)).toBeLessThanOrEqual(through - 29);
      }
    });
  });
}
