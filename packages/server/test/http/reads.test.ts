import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import { afterEach, describe, expect, it } from "vitest";
import { setReadLog } from "../../src/http/record-read.js";
import {
  DAY_MS,
  dayDate,
  dayOf,
  RETENTION,
  runCleanup,
  runReadFold,
  type ServerConfig,
} from "../../src/index.js";
import { softDelete } from "../jobs/cleanup-fixtures.js";
import { ENGINES } from "../store/harness.js";
import { ORIGIN, useApp } from "./app.js";

/**
 * Counting reads and `GET /pages/:id/reads` over HTTP (D54, §18.6, #192):
 * what is a read, one per person per page per UTC day, thresholds and
 * rounding, the same answer for every caller, access, and no identities.
 */

// A stand-in for `packages/reader/dist/shell`, as in reader.test.ts.
const SHELL = mkdtempSync(join(tmpdir(), "awiki-shell-"));
mkdirSync(join(SHELL, ".vite"));
mkdirSync(join(SHELL, "assets"));
writeFileSync(
  join(SHELL, ".vite", "manifest.json"),
  JSON.stringify({ "src/shell/main.tsx": { file: "assets/main-abc123.js", isEntry: true } }),
);
writeFileSync(join(SHELL, "assets", "main-abc123.js"), "console.log('shell')");
const CONFIG: ServerConfig = {
  publicUrl: ORIGIN,
  contentUrl: "http://127.0.0.1:7421",
  shellDir: SHELL,
};

const HOUR = 3_600_000;
const HIDDEN = { readers: null, reads: null };

for (const engine of ENGINES) {
  describe(`page reads on ${engine.name}`, () => {
    const t = useApp(engine, CONFIG);
    afterEach(() => setReadLog((m) => console.error(m)));

    /** Starts a test on a fresh UTC day at noon, after every earlier test's days. */
    function freshDay(): number {
      const day = dayOf(t.clock.now()) + 40;
      t.clock.t = day * DAY_MS + 12 * HOUR;
      return day;
    }
    /** Moves to `hour`:00 UTC on `day`. */
    const at = (day: number, hour: number, minute = 0) => {
      t.clock.t = day * DAY_MS + hour * HOUR + minute * 60_000;
    };

    async function person() {
      const u = await t.user();
      const cookie = await t.signIn(u.handle);
      const send = (
        method: string,
        path: string,
        body?: unknown,
        headers?: Record<string, string>,
      ) => t.call(method, `/api/v1${path}`, { cookie, origin: ORIGIN, body, headers });
      return {
        ...u,
        cookie,
        send,
        rendition: (id: string, query = "", headers?: Record<string, string>) =>
          send("GET", `/pages/${id}/rendition${query}`, undefined, headers),
        shell: (ref: string, headers?: Record<string, string>) =>
          t.call("GET", `/p/${ref}`, { cookie, headers }),
        reads: (id: string) => send("GET", `/pages/${id}/reads`),
      };
    }
    type Person = Awaited<ReturnType<typeof person>>;

    async function publish(owner: Person, visibility = "internal") {
      const res = await owner.send("POST", "/pages", {
        title: "Report",
        content: "# Report\n\n## Numbers\n\n42\n",
        kind: "md",
        visibility,
      });
      if (res.status !== 201) throw new Error(res.text);
      return res.json.page.id as string;
    }

    /** The page's `page_readers` rows, once the reads served so far are written. */
    async function rows(pageId: string) {
      await t.readsWritten();
      return t
        .db()
        .kysely.selectFrom("page_readers")
        .select(["day", "user_id"])
        .where("page_id", "=", pageId)
        .orderBy("day")
        .orderBy("user_id")
        .execute();
    }

    async function people(n: number) {
      const out: Person[] = [];
      for (let i = 0; i < n; i++) out.push(await person());
      return out;
    }

    /** Folds as the hourly job would at 01:00 UTC on `day` + 1, then goes back to `day` + 1 noon. */
    async function foldAfter(day: number) {
      await t.readsWritten();
      at(day + 1, 1);
      await runReadFold({ db: t.db(), clock: t.clock });
      at(day + 1, 12);
    }

    it("counts a full rendition and the reader shell, once per person per page per UTC day", async () => {
      const d = freshDay();
      const owner = await person();
      const reader = await person();
      const id = await publish(owner);

      expect((await reader.rendition(id)).status).toBe(200);
      expect(await rows(id)).toEqual([{ day: d, user_id: reader.user.id }]);
      // The same day again, by rendition, section, shell or an older version: nothing.
      expect((await reader.rendition(id, "?section=Numbers")).status).toBe(200);
      expect((await reader.shell(id)).status).toBe(200);
      expect((await reader.shell(`${id}@1`)).status).toBe(200);
      at(d, 23, 59);
      expect((await reader.rendition(id)).status).toBe(200);
      expect(await rows(id)).toHaveLength(1);

      // Midnight UTC starts a new day: one more reader-day, the same person.
      at(d + 1, 0, 5);
      expect((await reader.shell(id)).status).toBe(200);
      expect(await rows(id)).toEqual([
        { day: d, user_id: reader.user.id },
        { day: d + 1, user_id: reader.user.id },
      ]);
      // The owner reading is a read like any other; the shell alone counts too.
      expect((await owner.shell(id)).status).toBe(200);
      expect(await rows(id)).toHaveLength(3);
    });

    it("counts an agent's token like its person, given the read scope", async () => {
      freshDay();
      const owner = await person();
      const reader = await person();
      const id = await publish(owner);
      const { secret } = await t.token(reader.cookie, { name: "agent", scopes: ["read"] });
      const res = await t.call("GET", `/api/v1/pages/${id}/rendition`, { token: secret });
      expect(res.status).toBe(200);
      expect((await rows(id)).map((r) => r.user_id)).toEqual([reader.user.id]);
      // And the agent can ask for the counts with the same token.
      const counts = await t.call("GET", `/api/v1/pages/${id}/reads`, { token: secret });
      expect(counts.status).toBe(200);
    });

    it("doesn't count what isn't a read", async () => {
      freshDay();
      const owner = await person();
      const reader = await person();
      const stranger = await person();
      const id = await publish(owner, "public");
      const priv = await publish(owner, "private");

      // Data and checks, a missing section, metadata, the body, versions, diffs, the counts.
      expect((await reader.rendition(id, "?format=data")).status).toBe(200);
      expect((await reader.rendition(id, "?format=checks")).status).toBe(200);
      expect((await reader.rendition(id, "?section=Nowhere")).status).toBe(404);
      expect((await reader.send("GET", `/pages/${id}`)).status).toBe(200);
      expect((await reader.send("GET", `/pages/${id}/content`)).status).toBe(200);
      expect((await reader.send("GET", `/pages/${id}/versions`)).status).toBe(200);
      expect((await reader.reads(id)).status).toBe(200);
      // A KB mount's sync, and browser prefetches, on both routes.
      expect((await reader.rendition(id, "", { "X-Awiki-Purpose": "sync" })).status).toBe(200);
      expect((await reader.rendition(id, "", { "X-Awiki-Purpose": "SYNC" })).status).toBe(200);
      expect((await reader.rendition(id, "", { "Sec-Purpose": "prefetch" })).status).toBe(200);
      expect((await reader.shell(id, { "Sec-Purpose": "prefetch;prerender" })).status).toBe(200);
      expect((await reader.shell(id, { Purpose: "prefetch" })).status).toBe(200);
      // `HEAD` reaches the shell's GET handler but opens nothing.
      expect((await t.call("HEAD", `/p/${id}`, { cookie: reader.cookie })).status).toBe(200);
      // Anonymous readers of a public page.
      expect((await t.call("GET", `/api/v1/pages/${id}/rendition`)).status).toBe(200);
      // Someone who can't read the page.
      expect((await stranger.rendition(priv)).status).toBe(404);
      expect((await stranger.shell(priv)).status).toBe(404);
      expect(await rows(id)).toEqual([]);
      expect(await rows(priv)).toEqual([]);

      // `X-Awiki-Purpose: read`, the default, does count.
      expect((await reader.rendition(id, "", { "X-Awiki-Purpose": "read" })).status).toBe(200);
      expect(await rows(id)).toHaveLength(1);
    });

    it.runIf(engine.name === "sqlite")(
      "still serves the read when it can't be recorded, and logs no page or person",
      async () => {
        freshDay();
        const owner = await person();
        const reader = await person();
        const id = await publish(owner);
        const logged: string[] = [];
        setReadLog((m) => logged.push(m));
        await sql`CREATE TRIGGER fail_reads BEFORE INSERT ON page_readers BEGIN SELECT RAISE(ABORT, 'boom'); END`.execute(
          t.db().kysely,
        );
        try {
          expect((await reader.rendition(id)).status).toBe(200);
          expect((await reader.shell(id)).status).toBe(200);
          await t.readsWritten();
        } finally {
          await sql`DROP TRIGGER fail_reads`.execute(t.db().kysely);
        }
        expect(await rows(id)).toEqual([]);
        expect(logged).toHaveLength(2);
        for (const m of logged) {
          expect(m).toMatch(/^reads: could not record a read/);
          expect(m).not.toContain(id);
          expect(m).not.toContain(reader.user.id);
        }
      },
    );

    it("shows a window only from 6 different readers, rounded down to 5, and the same to everyone", async () => {
      const d = freshDay();
      const owner = await person();
      const crowd = await people(8);
      const outsider = await person(); // can read, never does
      const id = await publish(owner);

      // Before anything is folded there is nothing to count.
      const first = await outsider.reads(id);
      expect(first.status).toBe(200);
      expect(first.json).toEqual({
        page: id,
        through: dayDate(d - 2),
        last_7_days: HIDDEN,
        last_30_days: HIDDEN,
      });

      // 5 people, one of them on 4 more days: 5 readers, 9 reads, still hidden.
      for (const p of crowd.slice(0, 5)) await p.rendition(id);
      for (const k of [1, 2, 3, 4]) {
        at(d + k, 9);
        await crowd[0]?.rendition(id);
      }
      await foldAfter(d + 4);
      const five = await outsider.reads(id);
      expect(five.json).toEqual({
        page: id,
        through: dayDate(d + 4),
        last_7_days: HIDDEN,
        last_30_days: HIDDEN,
      });

      // The 6th person: shown, everyone counted, rounded down. 6 readers and 10 reads.
      at(d + 5, 9);
      await crowd[5]?.shell(id);
      await foldAfter(d + 5);
      const six = await outsider.reads(id);
      expect(six.json).toEqual({
        page: id,
        through: dayDate(d + 5),
        last_7_days: { readers: 5, reads: 10 },
        last_30_days: { readers: 5, reads: 10 },
      });
      // A reader, the owner and a non-reader get the same answer.
      for (const p of [crowd[0], crowd[5], owner] as Person[])
        expect((await p.reads(id)).json).toEqual(six.json);

      // Today's reads never show, however many.
      at(d + 6, 9);
      for (const p of crowd) await p.rendition(id);
      expect((await outsider.reads(id)).json).toEqual(six.json);

      // Once folded: 8 readers show as 5, 18 reads as 15 (the week is d … d + 6).
      await foldAfter(d + 6);
      const eight = await outsider.reads(id);
      expect(eight.json).toMatchObject({
        through: dayDate(d + 6),
        last_7_days: { readers: 5, reads: 15 },
        last_30_days: { readers: 5, reads: 15 },
      });
      // A day later the week has lost day d (6 reads of it): 12 reads show as 10.
      await foldAfter(d + 7);
      expect((await outsider.reads(id)).json).toMatchObject({
        through: dayDate(d + 7),
        last_7_days: { readers: 5, reads: 10 },
        last_30_days: { readers: 5, reads: 15 },
      });
      // 13 days later the week is empty; the month still has them.
      at(d + 19, 12);
      await runReadFold({ db: t.db(), clock: t.clock });
      expect((await outsider.reads(id)).json).toMatchObject({
        through: dayDate(d + 18),
        last_7_days: HIDDEN,
        last_30_days: { readers: 5, reads: 15 },
      });
    });

    // On Postgres a write can be held up alone (a row lock); SQLite's one
    // connection would hold up the request's own queries too.
    it.runIf(engine.name === "pg")("serves the read without waiting for its write", async () => {
      const d = freshDay();
      const owner = await person();
      const reader = await person();
      const id = await publish(owner);
      // An uncommitted insert of the same row: the read's insert has to wait for it.
      const tx = await t.db().kysely.startTransaction().execute();
      await tx
        .insertInto("page_readers")
        .values({ page_id: id, day: d, user_id: reader.user.id })
        .execute();
      try {
        const timeout = new Promise<"waited">((r) => setTimeout(() => r("waited"), 3000));
        for (const read of [() => reader.rendition(id), () => reader.shell(id)]) {
          const res = await Promise.race([read(), timeout]);
          expect(res === "waited" ? res : res.status).toBe(200);
        }
      } finally {
        await tx.rollback().execute();
      }
      expect(await rows(id)).toEqual([{ day: d, user_id: reader.user.id }]);
    });

    it("keeps reads ≥ readers when a late read lands on a day already folded", async () => {
      const d = freshDay();
      const owner = await person();
      const crowd = await people(6);
      const late = await people(4);
      const outsider = await person();
      const id = await publish(owner);
      // 6 people on day d, 3 of them again on d + 1: 6 readers, 9 reads.
      for (const p of crowd) await p.rendition(id);
      at(d + 1, 9);
      for (const p of crowd.slice(0, 3)) await p.rendition(id);
      await foldAfter(d + 1);
      expect((await outsider.reads(id)).json.last_30_days).toEqual({ readers: 5, reads: 5 });

      // 4 more people whose reads were served on d + 1 (a slow clock, a request in
      // flight over midnight) and written after its fold: 10 people, still 9 folded reads.
      at(d + 1, 23, 59);
      for (const p of late) await p.rendition(id);
      at(d + 2, 0, 30);
      expect((await rows(id)).filter((r) => r.day === d + 1)).toHaveLength(7);
      const between = (await outsider.reads(id)).json;
      expect(between.through).toBe(dayDate(d + 1));
      for (const w of [between.last_7_days, between.last_30_days]) {
        expect(w.reads).toBeGreaterThanOrEqual(w.readers);
        expect(w).toEqual({ readers: 5, reads: 5 });
      }

      // The next fold picks them up: 10 readers, 13 reads.
      await foldAfter(d + 2);
      expect((await outsider.reads(id)).json.last_30_days).toEqual({ readers: 10, reads: 10 });
    });

    it("keeps the counts to people who can read the page now, and names nobody", async () => {
      const d = freshDay();
      const owner = await person();
      const crowd = await people(6);
      const watcher = await person();
      const id = await publish(owner, "private");
      for (const p of [...crowd, watcher])
        expect(
          (await owner.send("PUT", `/pages/${id}/grants/${p.handle}`, { scope: "read" })).status,
        ).toBe(200);
      for (const p of crowd) await p.rendition(id);
      await foldAfter(d);

      const seen = await watcher.reads(id);
      expect(seen.status).toBe(200);
      expect(seen.json.last_30_days).toEqual({ readers: 5, reads: 5 });
      expect(Object.keys(seen.json).sort()).toEqual([
        "last_30_days",
        "last_7_days",
        "page",
        "through",
      ]);
      // No id, handle or name of anyone, and no time finer than the date.
      for (const p of [owner, ...crowd, watcher]) {
        expect(seen.text).not.toContain(p.user.id);
        expect(seen.text).not.toContain(p.handle);
      }
      expect(seen.text).not.toMatch(/T\d\d:|_at"/);

      // Someone without access, signed in or not, learns nothing, not even that it exists.
      const stranger = await person();
      const denied = await stranger.reads(id);
      expect(denied.status).toBe(404);
      expect(denied.json.error.code).toBe("not_found");
      // The same answer as for a page that doesn't exist (only the id in the message differs).
      const none = await stranger.reads("pg_000000000000");
      expect(none.status).toBe(404);
      expect(none.json.error.hint).toBe(denied.json.error.hint);
      expect(none.json.error.message.replace("pg_000000000000", id)).toBe(
        denied.json.error.message,
      );
      expect((await t.call("GET", `/api/v1/pages/${id}/reads`)).status).toBe(401);

      // Losing access: the counts go with it.
      expect((await owner.send("DELETE", `/pages/${id}/grants/${watcher.handle}`)).status).toBe(
        204,
      );
      expect((await watcher.reads(id)).status).toBe(404);
      // A token without the read scope is refused.
      const { secret } = await t.token(owner.cookie, { name: "w", scopes: ["write"] });
      const scoped = await t.call("GET", `/api/v1/pages/${id}/reads`, { token: secret });
      expect(scoped.status).toBe(403);
      // A deleted page is gone for its manager, not counted.
      expect((await owner.send("DELETE", `/pages/${id}`)).status).toBe(200);
      expect((await owner.reads(id)).status).toBe(410);
    });

    it("purges a page's read records and counts with it, and keeps other pages'", async () => {
      const d = freshDay();
      const owner = await person();
      const crowd = await people(6);
      const gone = await publish(owner);
      const kept = await publish(owner);
      for (const p of crowd) {
        await p.rendition(gone);
        await p.rendition(kept);
      }
      await foldAfter(d);
      await softDelete(t.db(), t.clock, gone);
      t.clock.advance(RETENTION.deletedPagesMs);
      // Day d is today − 31: still kept by retention, so only the purge decides.
      expect(dayOf(t.clock.now()) - d).toBe(31);
      const result = await runCleanup({ db: t.db(), clock: t.clock });
      expect(result.pages).toBeGreaterThanOrEqual(1); // earlier tests' deleted pages too
      const pages = await t
        .db()
        .kysely.selectFrom("pages")
        .select("id")
        .where("id", "in", [gone, kept])
        .execute();
      expect(pages.map((p) => p.id)).toEqual([kept]);
      expect(await rows(gone)).toEqual([]);
      const left = await t
        .db()
        .kysely.selectFrom("page_reads")
        .select(["page_id", "day"])
        .where("page_id", "in", [gone, kept])
        .execute();
      expect(left.filter((r) => r.page_id === gone)).toEqual([]);
      expect((await rows(kept)).map((r) => r.day)).toEqual(Array(6).fill(d));
      expect(left.filter((r) => r.page_id === kept).map((r) => r.day)).toEqual([d]);
    });
  });
}
