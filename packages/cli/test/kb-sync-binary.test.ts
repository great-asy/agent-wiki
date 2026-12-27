import { once } from "node:events";
import { readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { KB_SINGLE_FILE_BYTES } from "@awiki/core";
import { expect, it } from "vitest";
import { useKbBinary } from "./helpers/kb-binary.js";

const kb = useKbBinary();
const large = `# Book\n\n## First\n${"x".repeat(KB_SINGLE_FILE_BYTES)}\n## Second\nend\n`;
const text = (dir: string, file: string) => readFile(join(dir, file), "utf8");

it("syncs changes, reuses metadata-only renditions, restores missing files and preserves unrelated section files", async () => {
  const author = await kb.actor(),
    reader = await kb.actor();
  const create = await author.request("POST", "/pages", {
    slug: "book",
    kind: "md",
    title: "Book",
    content: "# Book\nv1",
    visibility: "internal",
  });
  const page = create.page.id,
    dir = join(reader.home, "mirror");
  await reader.json("kb", "mount", author.handle, dir);
  const state0 = await text(dir, ".awiki-mount.json"),
    idx0 = await text(dir, "INDEX.md");
  expect(await reader.json("kb", "sync", dir)).toMatchObject({
    upserted: 0,
    removed: 0,
    fetched: 0,
  });
  expect(await text(dir, ".awiki-mount.json")).toBe(state0);
  expect(await text(dir, "INDEX.md")).toBe(idx0);
  await author.request("PATCH", `/pages/${page}`, { slug: "research" });
  expect(await reader.json("kb", "sync", dir)).toMatchObject({ upserted: 1, fetched: 0 });
  expect(await readdir(dir)).not.toContain("book.md");
  expect(await text(dir, "research.md")).toContain(`awiki://${author.handle}/research`);
  await unlink(join(dir, "research.md"));
  expect(await reader.json("kb", "sync", dir)).toMatchObject({ upserted: 1, fetched: 1 });
  const version = await author.request("POST", `/pages/${page}/versions`, {
    base_version: create.version.id,
    content: large,
  });
  expect((await reader.json("kb", "sync")).items).toMatchObject([
    { upserted: 1, removed: 0, fetched: 1 },
  ]);
  expect(await text(dir, "INDEX.md")).toContain("(research/INDEX.md)");
  expect(await readdir(dir)).not.toContain("research.md");
  await writeFile(join(dir, "research", "extra.txt"), "Personal research");
  await author.request("PATCH", `/pages/${page}`, { visibility: "private" });
  expect(await reader.json("kb", "sync", dir)).toMatchObject({ pages: 0, removed: 1, fetched: 0 });
  expect(await readdir(join(dir, "research"))).toEqual(["extra.txt"]);
  expect(await text(dir, "INDEX.md")).not.toContain("research");
  await author.request("PUT", `/pages/${page}/grants/${reader.handle}`, { scope: "read" });
  expect(await reader.json("kb", "sync", dir)).toMatchObject({ pages: 1, fetched: 1 });
  expect(await text(dir, "research/extra.txt")).toBe("Personal research");
  await author.request("POST", `/pages/${page}/versions`, {
    base_version: version.version.id,
    content: "# Book\nshort again",
  });
  expect(await reader.json("kb", "sync", dir)).toMatchObject({ upserted: 1, fetched: 1 });
  expect(await readdir(join(dir, "research"))).toEqual(["extra.txt"]);
  expect(await text(dir, "research.md")).toContain("short again");
  await author.request("DELETE", `/pages/${page}`);
  expect(await reader.json("kb", "sync", dir)).toMatchObject({ pages: 0, removed: 1 });
  await author.request("POST", `/pages/${page}/restore`);
  expect(await reader.json("kb", "sync", dir)).toMatchObject({ pages: 1, fetched: 1 });
  await writeFile(join(dir, "research.md"), "Local edits.");
  expect((await reader.run("kb", "sync", dir)).code).not.toBe(0);
  expect(await text(dir, "research.md")).toBe("Local edits.");
}, 30000);

it("streams a completed JSON poll and stops promptly on SIGTERM", async () => {
  const actor = await kb.actor();
  const dir = join(actor.home, "watch");
  await actor.json("kb", "mount", actor.handle, dir);
  const child = actor.start("kb", "sync", dir, "--watch");
  const lines = createInterface({ input: child.stdout });
  const exited = once(child, "exit");
  try {
    const [line] = await once(lines, "line");
    expect(JSON.parse(line)).toMatchObject({ dir, pages: 0, upserted: 0, removed: 0, fetched: 0 });
    child.kill("SIGTERM");
    expect((await exited)[0]).toBe(0);
  } finally {
    lines.close();
    child.kill();
  }
});
