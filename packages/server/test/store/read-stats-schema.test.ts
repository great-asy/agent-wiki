import { sql } from "kysely";
import { describe, expect, it } from "vitest";
import { TABLES } from "../../src/db/schema.js";
import type { Db } from "../../src/index.js";
import { personalSpace } from "../jobs/cleanup-fixtures.js";
import { makePage, makeUser } from "./fixtures.js";
import { ENGINES, useDb } from "./harness.js";

/**
 * Contract tests for the read-stats tables (0020, D51, §18.4, §18.6), on both
 * engines. The aggregation itself is #192; these pin what the schema must
 * support: one row per page, day and reader; 30 days of per-user rows; a
 * 7-day co-reading window as plain integer ranges; daily counts that name
 * nobody. The queries here are the reference shapes #192 is expected to use.
 */

const DAY_MS = 86_400_000;
/** Per-user rows are kept for their day and the 30 days after it (§18.4). */
const READER_RETENTION_DAYS = 30;
/** Two reads co-occur when their UTC days are at most 6 apart (§13.4). */
const CO_READ_WINDOW_DAYS = 7;
/** People other than the caller who must have read both pages (D51). */
const CO_READ_MIN = 3;

const dayOf = (ms: number) => Math.floor(ms / DAY_MS);

async function read(db: Db, pageId: string, userId: string, day: number) {
  const at = day * DAY_MS + 3_600_000;
  await db.kysely
    .insertInto("page_readers")
    .values({ page_id: pageId, day, user_id: userId, reads: 1, first_at: at, last_at: at })
    .execute();
}

/** Distinct readers of both pages, other than `caller`, with days in one window. */
async function coReaders(db: Db, a: string, b: string, caller: string): Promise<number> {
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
    .where("x.user_id", "!=", caller)
    .select((eb) => eb.fn.count<number | string>("x.user_id").distinct().as("n"))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

for (const engine of ENGINES) {
  describe(`read stats schema (${engine.name})`, () => {
    const t = useDb(engine);

    async function twoPages() {
      const db = t.db();
      const owner = (await makeUser(db, t.clock)).user;
      const spaceId = (await personalSpace(db, owner.id)) as string;
      const a = (await makePage(db, t.clock, { spaceId, ownerId: owner.id })).page;
      const b = (await makePage(db, t.clock, { spaceId, ownerId: owner.id })).page;
      return { db, owner, a, b };
    }

    it("keeps one row per page, day and reader", async () => {
      const { db, owner, a } = await twoPages();
      const today = dayOf(t.clock.now());
      await read(db, a.id, owner.id, today);
      await expect(read(db, a.id, owner.id, today)).rejects.toThrow();
      await read(db, a.id, owner.id, today + 1);
      const rows = await db.kysely
        .selectFrom("page_readers")
        .select("day")
        .where("page_id", "=", a.id)
        .orderBy("day")
        .execute();
      expect(rows.map((r) => r.day)).toEqual([today, today + 1]);
    });

    it("drops per-user rows after 30 days and keeps the 30-day window whole", async () => {
      const { db, owner, a } = await twoPages();
      const today = dayOf(t.clock.now());
      for (const d of [31, 30, 29, 1, 0]) await read(db, a.id, owner.id, today - d);

      // §18.4: a row goes once its day is more than 30 days before today.
      const cutoff = today - READER_RETENTION_DAYS;
      await db.kysely.deleteFrom("page_readers").where("day", "<", cutoff).execute();

      const left = await db.kysely
        .selectFrom("page_readers")
        .select("day")
        .where("page_id", "=", a.id)
        .orderBy("day")
        .execute();
      expect(left.map((r) => today - r.day)).toEqual([30, 29, 1, 0]);
      // `last_30_days` is the 30 finished days ending yesterday: all still there.
      const window = left.filter((r) => r.day >= today - 30 && r.day <= today - 1);
      expect(window).toHaveLength(3);
    });

    it("counts co-readers only within 7 days and never the caller", async () => {
      const { db, a, b } = await twoPages();
      const users = [];
      for (let i = 0; i < 5; i++) users.push((await makeUser(db, t.clock)).user.id);
      const [u1, u2, u3, u4, u5] = users as [string, string, string, string, string];
      const d = dayOf(t.clock.now()) - 10;

      for (const u of users) await read(db, a.id, u, d);
      await read(db, b.id, u1, d + 6); // 7th day: inside
      await read(db, b.id, u2, d - 6); // inside, the other way
      await read(db, b.id, u3, d + 7); // 8th day: outside
      await read(db, b.id, u4, d); // the caller, below
      expect(await coReaders(db, a.id, b.id, u4)).toBe(2);
      expect((await coReaders(db, a.id, b.id, u4)) >= CO_READ_MIN).toBe(false);

      await read(db, b.id, u5, d + 3);
      expect(await coReaders(db, a.id, b.id, u4)).toBe(CO_READ_MIN);
      // Symmetric: the window is about the two days, not which page came first.
      expect(await coReaders(db, b.id, a.id, u4)).toBe(CO_READ_MIN);
    });

    it("keeps daily counts that name nobody", async () => {
      const { db, a } = await twoPages();
      expect(TABLES.page_reads).toEqual(["page_id", "day", "readers", "reads"]);
      const day = dayOf(t.clock.now()) - 1;
      await db.kysely
        .insertInto("page_reads")
        .values({ page_id: a.id, day, readers: 2, reads: 3 })
        .execute();
      await expect(
        db.kysely
          .insertInto("page_reads")
          .values({ page_id: a.id, day, readers: 1, reads: 1 })
          .execute(),
      ).rejects.toThrow();
    });
  });
}
