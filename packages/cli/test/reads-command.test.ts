import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createUser, hashPassword, runReadFold, transaction } from "@awiki/server";
import { describe, expect, it } from "vitest";
import { cli, clock, db, PASSWORD, useRealServer } from "./helpers/real-server.js";

/** `awiki reads` (D54, #192), and reads that the CLI's own fetches do or don't add. */
useRealServer();

const DAY = 86_400_000;
const HOUR = 3_600_000;

async function readerRows(pageId: string) {
  return db.kysely
    .selectFrom("page_readers")
    .select(["day", "user_id"])
    .where("page_id", "=", pageId)
    .execute();
}

describe("awiki reads", () => {
  it("shows the counts the server gives, the same to everyone, and names nobody", async () => {
    const day = Math.floor(clock.t / DAY) + 1;
    clock.t = day * DAY + 9 * HOUR;
    const passwordHash = await hashPassword(PASSWORD);
    const handles = ["carol", "dave", "erin", "frank"];
    await transaction(
      db,
      async (ctx) => {
        for (const h of handles) await createUser(ctx, { handle: h, displayName: h, passwordHash });
      },
      clock,
    );
    const a = await cli("alice");
    await writeFile(a.file("report.md"), "# Report\n\nnumbers\n");
    const id = (await a.j("publish", "report.md", "--visibility", "internal")).page.id as string;

    // `awiki read` is a read; --data and --check aren't. Reopening the same day adds nothing.
    const readers = [a, await cli("bob"), ...(await Promise.all(handles.map((h) => cli(h))))];
    for (const r of readers) await r.j("read", id);
    await a.j("read", id);
    await a.j("read", id, "--data");
    expect(await readerRows(id)).toHaveLength(6);

    // Nothing folded yet for that day: hidden, through the day before yesterday.
    const before = await a.j("reads", id);
    expect(before.last_30_days).toEqual({ readers: null, reads: null });

    clock.t = (day + 1) * DAY + HOUR;
    await runReadFold({ db, clock });
    const got = await a.j("reads", "./report.md");
    expect(got).toEqual({
      page: id,
      through: new Date(day * DAY).toISOString().slice(0, 10),
      last_7_days: { readers: 5, reads: 5 },
      last_30_days: { readers: 5, reads: 5 },
    });
    expect(await readers[3]?.j("reads", id)).toEqual(got);
    const human = await a.r("reads", id);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("last 7 days:   5+ readers, 5+ reads");
    for (const h of ["alice", "bob", ...handles]) expect(human.stdout).not.toContain(h);

    // Someone who can't read it: not_found on stderr as JSON, non-zero exit.
    await writeFile(a.file("secret.md"), "# Secret\n\nx\n");
    const priv = (await a.j("publish", "secret.md", "--visibility", "private")).page.id as string;
    const denied = await readers[1]?.r("reads", priv, "--json");
    expect(denied?.code).not.toBe(0);
    expect(JSON.parse(denied?.stderr ?? "{}").error.code).toBe("not_found");
  });

  it("doesn't count a KB mount's fetches", async () => {
    const a = await cli("alice");
    await writeFile(a.file("kb.md"), "# KB page\n\ntext\n");
    const id = (await a.j("publish", "kb.md")).page.id as string;
    const dir = join(a.home, "mount");
    await a.j("kb", "mount", "alice", dir);
    await a.j("kb", "sync", dir);
    expect(await readerRows(id)).toEqual([]);
    await a.j("read", id);
    expect(await readerRows(id)).toHaveLength(1);
  });
});
