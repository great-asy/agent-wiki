import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { digest, MANIFEST, type Manifest, registration } from "../src/kb/state.js";
import { commitSync, exclusive } from "../src/kb/transaction.js";
import { resolvePaths } from "../src/paths.js";
import { cli, useRealServer } from "./helpers/real-server.js";

useRealServer();
const errorResponse = (status: number, code: string, field?: string) =>
  Response.json(
    {
      error: {
        code,
        message: "Simulated service response",
        hint: "retry",
        retryable: false,
        details: { field },
      },
    },
    { status },
  );
const read = (dir: string, name: string) => readFile(join(dir, name), "utf8");
let seq = 0;
async function setup() {
  const owner = await cli("alice"),
    prefix = `fixture-${++seq}`;
  const folder = (await owner.j("folder", "mkdir", prefix)).folder.id as string;
  const add = async (n: string) => {
    const file = `${prefix}-${n}.md`;
    await writeFile(owner.file(file), `# ${prefix} ${n}\n\nBody\n`);
    const page = await owner.j(
      "publish",
      file,
      "--slug",
      `${prefix}-${n}`,
      "--visibility",
      "internal",
      "--folder",
      prefix,
    );
    return { file, id: page.page.id as string };
  };
  const a = await add("a"),
    b = await add("b");
  const dir = owner.file("mirror");
  await owner.j("kb", "mount", folder, dir);
  return { owner, folder, a, b, dir };
}
describe("KB sync recovery", () => {
  it("restarts invalid since with full enumeration, drops absent pages, and verifies metadata-only reuse", async () => {
    const { owner, a, b, dir } = await setup();
    await owner.j("delete", a.id, "--yes");
    await owner.j("mv", b.id, "--slug", "renamed");
    const fetch = owner.io.fetch;
    const seen: string[] = [];
    owner.io.fetch = async (input, init) => {
      seen.push(input);
      if (input.includes("/changes?") && new URL(input).searchParams.has("since"))
        return errorResponse(400, "invalid_argument", "since");
      return fetch(input, init);
    };
    expect(await owner.j("kb", "sync", dir)).toMatchObject({ removed: 1, upserted: 1, fetched: 0 });
    expect(
      seen.filter((u) => u.includes("/changes?")).map((u) => new URL(u).searchParams.has("since")),
    ).toEqual([true, false]);
    expect(seen.some((u) => u.includes("/rendition"))).toBe(false);
    expect(await readdir(dir)).not.toContain(a.file);
    expect(await read(dir, "renamed.md")).toContain("Body");
  });

  it("commits confirmed removals despite another rendition failing and keeps the old checkpoint", async () => {
    const { owner, a, b, dir } = await setup();
    const previous = JSON.parse(await read(dir, MANIFEST)).checkpoint;
    await owner.j("delete", a.id, "--yes");
    await writeFile(owner.file(b.file), "# Updated\n\nMore text\n");
    await owner.j("publish", b.file);
    const fetch = owner.io.fetch;
    owner.io.fetch = (url, init) =>
      url.includes("/rendition")
        ? Promise.resolve(errorResponse(500, "internal"))
        : fetch(url, init);
    const failed = await owner.r("kb", "sync", dir, "--json");
    expect(failed.code).not.toBe(0);
    expect(await readdir(dir)).not.toContain(a.file);
    expect(await read(dir, "INDEX.md")).not.toContain(a.id);
    expect(JSON.parse(await read(dir, MANIFEST))).toMatchObject({
      checkpoint: previous,
      needs_full: true,
    });
    const scans: boolean[] = [];
    owner.io.fetch = (url, init) => {
      if (url.includes("/changes?")) scans.push(new URL(url).searchParams.has("since"));
      return fetch(url, init);
    };
    expect(await owner.j("kb", "sync", dir)).toMatchObject({ fetched: 1, pages: 1 });
    expect(scans).toEqual([false]);
  });

  it("keeps files on authentication or transport failures and never sends credentials to a mismatched server", async () => {
    const { owner, dir } = await setup();
    const manifest = await read(dir, MANIFEST),
      names = await readdir(dir);
    let requests = 0;
    owner.io.fetch = async () => {
      requests++;
      return errorResponse(401, "unauthenticated");
    };
    owner.io.env.AWIKI_TOKEN = "awiki_from_environment";
    expect(
      (await owner.r("kb", "sync", dir, "--server", "http://different.test", "--json")).code,
    ).not.toBe(0);
    expect(requests).toBe(0);
    expect((await owner.r("kb", "sync", dir, "--json")).code).not.toBe(0);
    expect(requests).toBe(1);
    owner.io.fetch = async () => {
      throw new TypeError("offline");
    };
    expect((await owner.r("kb", "sync", dir, "--json")).code).not.toBe(0);
    expect(await read(dir, MANIFEST)).toBe(manifest);
    expect(await readdir(dir)).toEqual(names);
  });

  it("reconciles an interrupted file installation before using another checkpoint", async () => {
    const { owner, a, dir } = await setup();
    const io = owner.io,
      ctx = { io, paths: resolvePaths(io.env, io.home, io.platform), json: true };
    const oldText = await read(dir, MANIFEST),
      base: Manifest = JSON.parse(oldText);
    const next = structuredClone(base);
    const edited = "partially installed edited file";
    next.hashes[a.file] = digest(edited);
    const changed = next.pages[a.id];
    if (!changed) throw new Error("Fixture page absent");
    changed.rendition_revision = "interrupted";
    next.hashes["INDEX.md"] = digest("partially staged index");
    // Exercise the same interruption boundary as a killed process with a live journal.
    const writes = new Map([
      [a.file, edited],
      ["INDEX.md", "partially staged index"],
    ]);
    const keys = writes.keys.bind(writes);
    let iteration = 0;
    writes.keys = () => {
      if (++iteration === 2)
        return (function* () {
          yield a.file;
          throw new Error("interrupted");
        })() as ReturnType<typeof keys>;
      return keys();
    };
    await expect(commitSync(ctx, dir, base, digest(oldText), next, writes)).rejects.toThrow(
      "interrupted",
    );
    expect(await read(dir, a.file)).toBe(edited);
    expect(await read(dir, MANIFEST)).toBe(oldText);
    const journal = `${registration(ctx, dir)}.pending`;
    expect(JSON.parse(await readFile(journal, "utf8")).baseDigest).toBe(digest(oldText));
    const fetch = io.fetch,
      queries: boolean[] = [];
    io.fetch = (url, init) => {
      if (url.includes("/changes?")) queries.push(new URL(url).searchParams.has("since"));
      return fetch(url, init);
    };
    expect(await owner.j("kb", "sync", dir)).toMatchObject({ pages: 2, fetched: 1 });
    expect(queries).toEqual([false]);
    expect(await read(dir, a.file)).toContain("Body");
    await expect(readFile(journal)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readdir(dir)).some((n) => n.startsWith(".awiki-stage-"))).toBe(false);
    await exclusive(ctx, dir, async () =>
      expect((await owner.r("kb", "sync", dir, "--json")).code).not.toBe(0),
    );
  });

  it("rechecks a denied rendition and drops local content before a failed reconciliation", async () => {
    const { owner, a, dir } = await setup();
    const old = JSON.parse(await read(dir, MANIFEST));
    await writeFile(owner.file(a.file), "# Changed");
    await owner.j("publish", a.file);
    const fetch = owner.io.fetch;
    owner.io.fetch = async (url, init) => {
      if (url.includes("/rendition")) return errorResponse(404, "not_found");
      if (url.includes("/changes?") && !new URL(url).searchParams.has("since"))
        return errorResponse(503, "unavailable");
      return fetch(url, init);
    };
    expect((await owner.r("kb", "sync", dir, "--json")).code).not.toBe(0);
    expect(await readdir(dir)).not.toContain(a.file);
    const m = JSON.parse(await read(dir, MANIFEST));
    expect(m.checkpoint).toBe(old.checkpoint);
    expect(m.pages).not.toHaveProperty(a.id);
  });
});
