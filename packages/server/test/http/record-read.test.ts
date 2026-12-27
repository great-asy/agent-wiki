import type { ControlledTransaction } from "kysely";
import { afterEach, describe, expect, it } from "vitest";
import type { Database } from "../../src/db/schema.js";
import { MAX_PENDING_READS, setReadLog } from "../../src/http/record-read.js";
import { DAY_MS, dayOf, ReadRecorder } from "../../src/index.js";
import { ENGINES } from "../store/harness.js";
import { ORIGIN, useApp } from "./app.js";

/**
 * Reads are written in the background (D54, #192): the read path never waits
 * for the write, the row is stamped with the day the read was served, and
 * `idle()` / `close()` let tests and shutdown wait for what is in flight.
 */
for (const engine of ENGINES) {
  describe(`ReadRecorder on ${engine.name}`, () => {
    const t = useApp(engine);
    afterEach(() => setReadLog((m) => console.error(m)));

    async function seed() {
      t.clock.t = (dayOf(t.clock.now()) + 40) * DAY_MS + 12 * 3_600_000;
      const u = await t.user();
      const cookie = await t.signIn(u.handle);
      const res = await t.call("POST", "/api/v1/pages", {
        cookie,
        origin: ORIGIN,
        body: { title: "P", content: "# P\n", kind: "md" },
      });
      return { pageId: res.json.page.id as string, userId: u.user.id, day: dayOf(t.clock.now()) };
    }

    /**
     * Holds the database so that writing this row has to wait: on Postgres an
     * uncommitted insert of the same key, on SQLite its one connection.
     */
    async function hold(row: { pageId: string; userId: string; day: number }) {
      const tx: ControlledTransaction<Database> = await t.db().kysely.startTransaction().execute();
      await tx
        .insertInto("page_readers")
        .values({ page_id: row.pageId, day: row.day, user_id: row.userId })
        .execute();
      return tx;
    }

    const rows = (pageId: string) =>
      t
        .db()
        .kysely.selectFrom("page_readers")
        .select(["day", "user_id"])
        .where("page_id", "=", pageId)
        .execute();

    const settled = async (p: Promise<unknown>) => {
      let done = false;
      void p.then(() => {
        done = true;
      });
      await new Promise((r) => setTimeout(r, 50));
      return done;
    };

    it("writes in the background, on the day the read was served, and idle() waits for it", async () => {
      const s = await seed();
      const rec = new ReadRecorder({ db: t.db(), clock: t.clock });
      const tx = await hold(s);
      rec.record(s.pageId, s.userId);
      // The write lands after midnight; the read was still yesterday's.
      t.clock.advance(DAY_MS);
      const idle = rec.idle();
      expect(await settled(idle)).toBe(false);
      await tx.rollback().execute();
      await idle;
      expect(await rows(s.pageId)).toEqual([{ day: s.day, user_id: s.userId }]);
    });

    it("close() waits for the writes in flight, then takes no more", async () => {
      const s = await seed();
      const rec = new ReadRecorder({ db: t.db(), clock: t.clock });
      const tx = await hold(s);
      rec.record(s.pageId, s.userId);
      const closed = rec.close();
      expect(await settled(closed)).toBe(false);
      await tx.rollback().execute();
      await closed;
      expect(await rows(s.pageId)).toHaveLength(1);
      t.clock.advance(DAY_MS);
      rec.record(s.pageId, s.userId);
      await rec.idle();
      expect(await rows(s.pageId)).toHaveLength(1);
    });

    it("drops reads instead of queueing without bound while the database is stuck", async () => {
      const s = await seed();
      const logged: string[] = [];
      setReadLog((m) => logged.push(m));
      const rec = new ReadRecorder({ db: t.db(), clock: t.clock });
      const tx = await hold(s);
      for (let i = 0; i < MAX_PENDING_READS + 5; i++) rec.record(s.pageId, s.userId);
      // Said once, naming no page or person.
      expect(logged).toEqual(["reads: too many reads waiting to be recorded; not counting some"]);
      await tx.rollback().execute();
      await rec.idle();
      // Caught up: reads are taken again.
      t.clock.advance(DAY_MS);
      rec.record(s.pageId, s.userId);
      await rec.idle();
      expect(await rows(s.pageId)).toHaveLength(2);
      expect(logged).toHaveLength(1);
    });
  });
}
