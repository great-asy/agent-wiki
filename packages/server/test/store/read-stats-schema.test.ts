import { sql } from "kysely";
import { describe, expect, it } from "vitest";
import { TABLES } from "../../src/db/schema.js";
import { type Db, READ_STATS_KEEP_DAYS, readStatsCutoff } from "../../src/index.js";
import { personalSpace } from "../jobs/cleanup-fixtures.js";
import { makePage, makeUser } from "./fixtures.js";
import { ENGINES, useDb } from "./harness.js";

/**
 * Contract tests for the read-stats tables (0023, D54, §18.4, §18.6), on both
 * engines.
 *
 * REFERENCE QUERIES FOR #192. Nothing in `src/` records or counts reads yet:
 * `countRead`, `fold`, `throughDay`, `answer`, `coReaders` and `cleanupCutoff`
 * below are written in this test file. They pin what the schema must support
 * and what D54 means in numbers (one read per person per page per UTC day,
 * reads as reader-days and readers deduplicated across the window, windows
 * shown whole, the same answer for every caller, rounding, `through`, the
 * fold's grace period and upsert, the co-reading join). #192 (counts) and
 * #193 (co-reading) implement them in the server and should move these tests
 * onto the real code, keeping the cases.
 */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MIN_MS = 60_000;
/** Two reads co-occur when their UTC days are at most 6 apart (§13.4). */
const CO_READ_WINDOW_DAYS = 7;
/**
 * Different people a window, or a co-read pair, needs, everyone counted, the
 * caller too (D54): the same for every caller, and at least 5 besides any one.
 */
const MIN_READERS = 6;
/** Shown numbers are rounded down to a multiple of this (D54). */
const STEP = 5;

const dayOf = (ms: number) => Math.floor(ms / DAY_MS);

/**
 * Reference write path: record that `userId` read the page at `at` (D54).
 * At most one row per person, page and UTC day; a repeat on the same day
 * changes nothing. Returns whether this read added a reader-day.
 */
async function countRead(db: Db, pageId: string, userId: string, at: number) {
  const r = await db.kysely
    .insertInto("page_readers")
    .values({ page_id: pageId, day: dayOf(at), user_id: userId })
    .onConflict((oc) => oc.columns(["page_id", "day", "user_id"]).doNothing())
    .executeTakeFirst();
  return Number(r.numInsertedOrUpdatedRows ?? 0) > 0;
}

/** A row as if `userId` read the page on `day`. */
async function readOn(db: Db, pageId: string, userId: string, day: number) {
  await db.kysely
    .insertInto("page_readers")
    .values({ page_id: pageId, day, user_id: userId })
    .execute();
}

/** A day is folded only once it has been over for an hour (D54, §18.6). */
const FOLD_GRACE_MS = 60 * MIN_MS;
const foldable = (now: number, day: number) => now >= (day + 1) * DAY_MS + FOLD_GRACE_MS;

/**
 * Reference hourly fold: one `page_reads` row per page for a finished day,
 * recomputed from `page_readers` and upserted, so folding a day again picks
 * up reads written after the first fold (D54, §18.6). The day's `readers` is
 * also its reads: one per person per day.
 */
async function fold(db: Db, day: number) {
  const rows = await db.kysely
    .selectFrom("page_readers")
    .select((eb) => ["page_id", eb.fn.countAll<number | string>().as("readers")])
    .where("day", "=", day)
    .groupBy("page_id")
    .execute();
  for (const r of rows)
    await db.kysely
      .insertInto("page_reads")
      .values({ page_id: r.page_id, day, readers: Number(r.readers) })
      .onConflict((oc) =>
        oc.columns(["page_id", "day"]).doUpdateSet({ readers: Number(r.readers) }),
      )
      .execute();
}

/** `through`: the last day that is over and folded; never today (D54). */
const throughDay = (today: number, lastFolded: number | null) =>
  lastFolded === null ? null : Math.min(today - 1, lastFolded);

/** Cleanup keeps what the 30-day window ending at `through` still needs (§18.4, jobs/cleanup-reads.ts). */
const cleanupCutoff = (today: number, through: number | null) =>
  readStatsCutoff(today * DAY_MS, through);

type Window = { readers: number | null; reads: number | null };
type Answer = { last_7_days: Window; last_30_days: Window };

const step = (n: number) => Math.floor(n / STEP) * STEP;

/**
 * The exact numbers under a window, before the threshold and rounding (D54):
 * `readers` are distinct people across the window (from `page_readers`), and
 * `reads` are reader-days, the sum of each day's `readers` (from `page_reads`).
 * A person who read on 3 of the days is 1 reader and 3 reads.
 */
async function exact(db: Db, pageId: string, from: number, to: number) {
  const people = await db.kysely
    .selectFrom("page_readers")
    .select(sql<number | string>`count(distinct user_id)`.as("readers"))
    .where("page_id", "=", pageId)
    .where("day", ">=", from)
    .where("day", "<=", to)
    .executeTakeFirstOrThrow();
  const days = await db.kysely
    .selectFrom("page_reads")
    .select((eb) => eb.fn.sum<number | string>("readers").as("reads"))
    .where("page_id", "=", pageId)
    .where("day", ">=", from)
    .where("day", "<=", to)
    .executeTakeFirstOrThrow();
  return { readers: Number(people.readers), reads: Number(days.reads ?? 0) };
}

/** No caller parameter: the answer never depends on who asks (D54). */
async function window(db: Db, pageId: string, from: number, to: number): Promise<Window> {
  const n = await exact(db, pageId, from, to);
  return n.readers >= MIN_READERS
    ? { readers: step(n.readers), reads: step(n.reads) }
    : { readers: null, reads: null };
}

/**
 * Reference read path for `GET /pages/:id/reads` (D54). The route checks
 * `canRead` for the caller first; past that, the caller plays no part, so
 * `_caller` is taken (as the route has it) and deliberately unused.
 */
async function answer(db: Db, pageId: string, _caller: string, through: number): Promise<Answer> {
  return {
    last_7_days: await window(db, pageId, through - 6, through),
    last_30_days: await window(db, pageId, through - 29, through),
  };
}

/**
 * Reference co-reading join (#193): distinct readers of both pages, everyone
 * counted, on finished days at most 6 apart; `co_read` once it reaches
 * MIN_READERS. `_caller` is deliberately unused: the reason is the same for
 * every caller (D54). Runs on page_readers_user (user_id, day, page_id) for `y`.
 */
async function coReaders(db: Db, a: string, b: string, _caller: string, today: number) {
  const span = CO_READ_WINDOW_DAYS - 1;
  const row = await db.kysely
    .selectFrom("page_readers as x")
    .innerJoin("page_readers as y", (j) =>
      j
        .onRef("y.user_id", "=", "x.user_id")
        .on("y.day", ">=", sql<number>`${sql.ref("x.day")} - ${sql.lit(span)}`)
        .on("y.day", "<=", sql<number>`${sql.ref("x.day")} + ${sql.lit(span)}`),
    )
    .where("x.page_id", "=", a)
    .where("y.page_id", "=", b)
    .where("x.day", "<", today)
    .where("y.day", "<", today)
    .select((eb) => eb.fn.count<number | string>("x.user_id").distinct().as("n"))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

for (const engine of ENGINES) {
  describe(`read stats schema (${engine.name})`, () => {
    const t = useDb(engine);

    async function setup(pages = 2, people = 0) {
      const db = t.db();
      const owner = (await makeUser(db, t.clock)).user;
      const spaceId = (await personalSpace(db, owner.id)) as string;
      const ids: string[] = [];
      for (let i = 0; i < pages; i++)
        ids.push((await makePage(db, t.clock, { spaceId, ownerId: owner.id })).page.id);
      const users: string[] = [];
      for (let i = 0; i < people; i++) users.push((await makeUser(db, t.clock)).user.id);
      return { db, owner: owner.id, pages: ids, users, today: dayOf(t.clock.now()) };
    }

    it("keeps one row per page, day and reader, with no time and no count", async () => {
      const { db, owner, pages, today } = await setup(1);
      const [a] = pages as [string];
      expect(TABLES.page_readers).toEqual(["page_id", "day", "user_id"]);
      await readOn(db, a, owner, today);
      await expect(readOn(db, a, owner, today)).rejects.toThrow();
      await readOn(db, a, owner, today + 1);
      const rows = await db.kysely
        .selectFrom("page_readers")
        .select("day")
        .where("page_id", "=", a)
        .orderBy("day")
        .execute();
      expect(rows.map((r) => r.day)).toEqual([today, today + 1]);
    });

    it("adds nothing for a repeat on the same UTC day, and a reader-day for a visit on another day", async () => {
      // D54: reads are reader-days (a repeat on a different UTC day counts again),
      // readers are distinct people across the window.
      const { db, owner, pages, users, today } = await setup(1, 6);
      const [a] = pages as [string];
      const d = today - 3;
      const at = (day: number, h: number, m: number) => day * DAY_MS + h * HOUR_MS + m * MIN_MS;
      for (const u of users) expect(await countRead(db, a, u, at(d, 9, 0))).toBe(true);
      const [u0, u1, u2, u3] = users as [string, string, string, string];
      // The same day again, minutes or hours later, up to the last millisecond: nothing.
      expect(await countRead(db, a, u0, at(d, 9, 5))).toBe(false);
      expect(await countRead(db, a, u0, at(d, 18, 0))).toBe(false);
      expect(await countRead(db, a, u0, (d + 1) * DAY_MS - 1)).toBe(false);
      await fold(db, d);
      expect(await exact(db, a, d - 29, d)).toEqual({ readers: 6, reads: 6 });

      // Midnight starts a new day: a read at 00:00 next day is a new reader-day.
      expect(await countRead(db, a, u0, (d + 1) * DAY_MS)).toBe(true);
      await fold(db, d + 1);
      expect(await exact(db, a, d - 29, d + 1)).toEqual({ readers: 6, reads: 7 });

      // Three more people come back on the day after: reads +3, readers still 6.
      for (const u of [u1, u2, u3]) expect(await countRead(db, a, u, at(d + 2, 15, 0))).toBe(true);
      expect(await countRead(db, a, u1, at(d + 2, 15, 1))).toBe(false);
      await fold(db, d + 2);
      expect(await exact(db, a, d - 29, d + 2)).toEqual({ readers: 6, reads: 10 });
      expect((await answer(db, a, owner, d + 2)).last_30_days).toEqual({ readers: 5, reads: 10 });
      const rows = await db.kysely
        .selectFrom("page_reads")
        .select(["day", "readers"])
        .where("page_id", "=", a)
        .orderBy("day")
        .execute();
      expect(rows.map((r) => [r.day, r.readers])).toEqual([
        [d, 6],
        [d + 1, 1],
        [d + 2, 3],
      ]);
    });

    it("drops per-user rows after 30 days plus the fold's lag, and waits for a late fold", async () => {
      const { db, owner, pages, today } = await setup(1);
      const [a] = pages as [string];
      for (const d of [33, 32, 31, 30, 29, 1, 0]) await readOn(db, a, owner, today - d);

      // A fold 3 days behind: `through` is today − 3, its window needs today − 32.
      const late = cleanupCutoff(today, throughDay(today, today - 3));
      await db.kysely.deleteFrom("page_readers").where("day", "<", late).execute();
      const kept = await db.kysely
        .selectFrom("page_readers")
        .select("day")
        .where("page_id", "=", a)
        .orderBy("day")
        .execute();
      expect(kept.map((r) => today - r.day)).toEqual([32, 31, 30, 29, 1, 0]);

      // On time, yesterday folded or not: a row goes once its day is before today − 31.
      expect(READ_STATS_KEEP_DAYS).toBe(31);
      expect(cleanupCutoff(today, throughDay(today, today - 1))).toBe(today - 31);
      const cutoff = cleanupCutoff(today, throughDay(today, today - 2));
      expect(cutoff).toBe(today - 31);
      await db.kysely.deleteFrom("page_readers").where("day", "<", cutoff).execute();
      const left = await db.kysely
        .selectFrom("page_readers")
        .select("day")
        .where("page_id", "=", a)
        .orderBy("day")
        .execute();
      expect(left.map((r) => today - r.day)).toEqual([31, 30, 29, 1, 0]);
      // `last_30_days` before yesterday is folded is today − 31 … today − 2: all still there.
      expect(left.filter((r) => r.day >= today - 31 && r.day <= today - 2)).toHaveLength(3);
    });

    it("moves `through` to yesterday only once the fold has written it, never to today", () => {
      const today = 20_813;
      expect(throughDay(today, null)).toBeNull();
      expect(throughDay(today, today - 2)).toBe(today - 2); // yesterday not folded yet
      expect(throughDay(today, today - 1)).toBe(today - 1);
      expect(throughDay(today, today)).toBe(today - 1); // a fold of today never shows
    });

    it("hides a whole window, reads too, when fewer than 6 people read the page", async () => {
      // A page shared with two people: the other one read it on 3 days.
      const { db, owner, pages, users, today } = await setup(1, 1);
      const [a] = pages as [string];
      const [other] = users as [string];
      const through = today - 1;
      for (const d of [1, 2, 3]) await readOn(db, a, other, today - d);
      for (const d of [1, 2, 3]) await fold(db, today - d);
      const got = await answer(db, a, owner, through);
      expect(got).toEqual({
        last_7_days: { readers: null, reads: null },
        last_30_days: { readers: null, reads: null },
      });
      // Readers null means reads null, in every window.
      for (const w of [got.last_7_days, got.last_30_days]) expect(w.reads).toBeNull();
    });

    it("needs 6 different readers, everyone counted", async () => {
      const { db, owner, pages, users, today } = await setup(1, 6);
      const [a] = pages as [string];
      for (const u of users.slice(0, 5)) await readOn(db, a, u, today - 2);
      // Reader-days don't make up for people: one of the 5 on 4 more days is still 5 readers.
      for (const d of [3, 4, 5, 6]) await readOn(db, a, users[0] as string, today - d);
      for (const d of [2, 3, 4, 5, 6]) await fold(db, today - d);
      expect(await exact(db, a, today - 30, today - 1)).toEqual({ readers: 5, reads: 9 });
      expect((await answer(db, a, owner, today - 1)).last_30_days).toEqual({
        readers: null,
        reads: null,
      });
      await readOn(db, a, users[5] as string, today - 2);
      await fold(db, today - 2);
      // 6 readers show as 5 (rounded down), and any one of them has 5 others behind it.
      expect((await answer(db, a, owner, today - 1)).last_30_days).toEqual({
        readers: 5,
        reads: 10,
      });
    });

    it("gives two callers the same answer, one who read the page and one who didn't", async () => {
      // The attack on a per-caller threshold: X (no reads) and Y (a reader)
      // compare answers. If they could differ, the total would be pinned.
      const { db, pages, users, today } = await setup(1, 9);
      const [a] = pages as [string];
      const [x, ...readers] = users as [string, ...string[]];
      const y = readers[0] as string;
      for (let n = 1; n <= readers.length; n++) {
        await readOn(db, a, readers[n - 1] as string, today - 2);
        await fold(db, today - 2);
        const ax = await answer(db, a, x, today - 1);
        const ay = await answer(db, a, y, today - 1);
        expect(ay, `${n} readers`).toEqual(ax);
        expect(ax.last_30_days.readers, `${n} readers`).toBe(n >= MIN_READERS ? step(n) : null);
      }
    });

    it("gives the same answer whatever the hidden window holds, so subtracting finds nothing", async () => {
      // Two pages, the same six people 20 days ago; this week one of them read
      // page P1 on one day and page P2 on three days. last_7_days is hidden (1 reader).
      const { db, owner, pages, users, today } = await setup(2, 6);
      const [p1, p2] = pages as [string, string];
      const through = today - 1;
      for (const p of [p1, p2]) for (const u of users) await readOn(db, p, u, today - 20);
      await readOn(db, p1, users[0] as string, today - 2);
      for (const d of [2, 3, 4]) await readOn(db, p2, users[0] as string, today - d);
      for (const d of [20, 2, 3, 4]) await fold(db, today - d);
      const a1 = await answer(db, p1, owner, through);
      const a2 = await answer(db, p2, owner, through);
      expect(a1.last_7_days).toEqual({ readers: null, reads: null });
      expect(a1).toEqual(a2);
      // 7 and 9 reader-days both show as 5: last_30_days − last_7_days is nothing.
      expect(a1.last_30_days).toEqual({ readers: 5, reads: 5 });
    });

    it("gives the same answers day after day whether 1 or 3 people read, so no day's count shows", async () => {
      const { db, owner, pages, users, today } = await setup(2, 10);
      const [p1, p2] = pages as [string, string];
      const d = today - 1; // the day in question, now finished
      for (const p of [p1, p2]) for (const u of users) await readOn(db, p, u, d - 3);
      await readOn(db, p1, users[0] as string, d);
      for (const u of users.slice(0, 3)) await readOn(db, p2, u, d);
      for (const day of [d - 3, d]) await fold(db, day);
      // The day before and the day itself: two answers each, compared pairwise.
      const before = [await answer(db, p1, owner, d - 1), await answer(db, p2, owner, d - 1)];
      const after = [await answer(db, p1, owner, d), await answer(db, p2, owner, d)];
      expect(before[0]).toEqual(before[1]);
      expect(after[0]).toEqual(after[1]);
      expect(after[0]?.last_30_days).toEqual({ readers: 10, reads: 10 });
      expect(after[0]?.last_30_days).toEqual(before[0]?.last_30_days);
    });

    it("still lets a caller who reads on purpose calibrate, one reader-day a day (D54, What remains)", async () => {
      // Pins the weakness that remains, so a stronger rule (noise, D54) has to
      // change this test on purpose. Six people read P1 and P2 alike; the
      // attacker, one of them, wants the 30-day reads one below a step (9).
      const { db, owner, pages, users, today } = await setup(2, 7);
      const [p1, p2] = pages as [string, string];
      const [attacker, ...rest] = users as [string, ...string[]];
      const others = rest.slice(0, 5);
      const d = today - 1;
      for (const p of [p1, p2])
        for (const u of [...others, attacker]) await readOn(db, p, u, d - 5);
      // Rereading the same day doesn't help: it takes 3 more days, not 3 reloads.
      for (const p of [p1, p2]) {
        expect(await countRead(db, p, attacker, (d - 5) * DAY_MS + 23 * HOUR_MS)).toBe(false);
        for (const k of [4, 3, 2])
          expect(await countRead(db, p, attacker, (d - k) * DAY_MS)).toBe(true);
      }
      for (const k of [5, 4, 3, 2]) await fold(db, d - k);
      const before = [await answer(db, p1, owner, d - 1), await answer(db, p2, owner, d - 1)];
      expect(before[0]).toEqual(before[1]);
      expect(before[0]?.last_30_days).toEqual({ readers: 5, reads: 5 }); // 9 underneath
      // Day d: on P2 one other person reads; on P1 nobody does.
      await readOn(db, p2, rest[5] as string, d);
      await fold(db, d);
      const after = [await answer(db, p1, owner, d), await answer(db, p2, owner, d)];
      expect(after[0]?.last_30_days).toEqual({ readers: 5, reads: 5 });
      expect(after[1]?.last_30_days).toEqual({ readers: 5, reads: 10 }); // "someone read on d"
    });

    it("counts co-readers on finished days only, within 7 days, the caller like anyone", async () => {
      const { db, pages, users, today } = await setup(2, 9);
      const [a, b] = pages as [string, string];
      const [u1, u2, u3, u4, u5, u6, u7, caller, late] = users as [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      const outsider = u7;
      const d = today - 10;

      for (const u of [u1, u2, u3, u4, u5, u6, caller]) await readOn(db, a, u, d);
      await readOn(db, b, u1, d + 6); // 7th day: inside
      await readOn(db, b, u2, d - 6); // inside, the other way
      await readOn(db, b, u3, d + 7); // 8th day: outside
      await readOn(db, b, caller, d); // the caller counts like anyone
      await readOn(db, b, u4, d + 1);
      expect(await coReaders(db, a, b, caller, today)).toBe(4);

      // One person on several days of B is still one co-reader.
      for (const k of [2, 3, 4]) await readOn(db, b, u4, d + k);
      expect(await coReaders(db, a, b, caller, today)).toBe(4);

      await readOn(db, b, u5, d + 3);
      expect(await coReaders(db, a, b, caller, today)).toBe(5);
      expect((await coReaders(db, a, b, caller, today)) >= MIN_READERS).toBe(false);

      // Today's reads never count, so the reason can't appear the moment someone reads.
      await readOn(db, a, late, today);
      await readOn(db, b, late, today);
      expect(await coReaders(db, a, b, caller, today)).toBe(5);

      await readOn(db, b, u6, d + 2);
      expect(await coReaders(db, a, b, caller, today)).toBe(MIN_READERS);
      // The same for a caller who read neither page, so comparing reasons pins nothing.
      expect(await coReaders(db, a, b, outsider, today)).toBe(MIN_READERS);
      // Symmetric: the window is about the two days, not which page came first.
      expect(await coReaders(db, b, a, caller, today)).toBe(MIN_READERS);
    });

    it("folds a day only after an hour's grace, and folding again picks up late reads", async () => {
      const { db, owner, pages, users, today } = await setup(1, 7);
      const [a] = pages as [string];
      const d = today - 2;
      const end = (d + 1) * DAY_MS;
      expect(foldable(end, d)).toBe(false); // midnight: requests may still be in flight
      expect(foldable(end + FOLD_GRACE_MS - 1, d)).toBe(false);
      expect(foldable(end + FOLD_GRACE_MS, d)).toBe(true);

      for (const u of users.slice(0, 6)) await readOn(db, a, u, d);
      await fold(db, d);
      // A read written for day d after d was folded: a slow clock, or a request over midnight.
      await readOn(db, a, users[6] as string, d);
      await fold(db, d); // the next hourly run refolds it: an upsert, not insert-if-absent
      const row = await db.kysely
        .selectFrom("page_reads")
        .select("readers")
        .where("page_id", "=", a)
        .where("day", "=", d)
        .executeTakeFirstOrThrow();
      expect(row.readers).toBe(7);
      expect(await exact(db, a, today - 30, today - 1)).toEqual({ readers: 7, reads: 7 });
      expect((await answer(db, a, owner, today - 1)).last_30_days).toEqual({
        readers: 5,
        reads: 5,
      });
    });

    it.runIf(engine.name === "sqlite")(
      "joins the other page's co-readers from page_readers_user alone",
      async () => {
        const { db, pages, today } = await setup(2);
        const [a, b] = pages as [string, string];
        const plan = await sql<{ detail: string }>`EXPLAIN QUERY PLAN
          SELECT count(DISTINCT x.user_id) FROM page_readers x
          JOIN page_readers y ON y.user_id = x.user_id AND y.day BETWEEN x.day - 6 AND x.day + 6
          WHERE x.page_id = ${a} AND y.page_id = ${b} AND x.day < ${today} AND y.day < ${today}`.execute(
          db.kysely,
        );
        const y = plan.rows.map((r) => r.detail).find((d) => /\bAS y\b|\by\b USING/.test(d));
        expect(y).toMatch(/USING COVERING INDEX page_readers_user/);
      },
    );

    it("keeps daily counts that name nobody, one number a day", async () => {
      const { db, pages, today } = await setup(1);
      const [a] = pages as [string];
      // One read per person per day, so a day's reads equal its readers: one column.
      expect(TABLES.page_reads).toEqual(["page_id", "day", "readers"]);
      const day = today - 1;
      await db.kysely.insertInto("page_reads").values({ page_id: a, day, readers: 2 }).execute();
      await expect(
        db.kysely.insertInto("page_reads").values({ page_id: a, day, readers: 1 }).execute(),
      ).rejects.toThrow();
    });
  });
}
