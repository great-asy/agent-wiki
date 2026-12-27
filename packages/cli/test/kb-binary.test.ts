import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { useKbBinary } from "./helpers/kb-binary.js";

const kb = useKbBinary();
type Actor = Awaited<ReturnType<typeof kb.actor>>;
const text = (file: string) => readFile(file, "utf8");
const state = (dir: string) => join(dir, ".awiki-mount.json");
async function publish(owner: Actor, slug: string, title: string, visibility = "private") {
  const res = await owner.request("POST", "/pages", {
    slug,
    title,
    kind: "md",
    content: `# ${title}\n\nBody of ${title}.\n`,
    visibility,
  });
  return res.page.id as string;
}

async function rejected(actor: Actor, ...args: string[]) {
  const result = await actor.run(...args);
  expect(result.code).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(JSON.parse(result.stderr)).toMatchObject({
    error: { code: expect.any(String), message: expect.any(String) },
  });
}

describe("built awiki kb", () => {
  it("mounts only readable pages, records the checkpoint, lists mounts, and preserves unrelated files on unmount", async () => {
    const owner = await kb.actor(),
      reader = await kb.actor();
    const visible = await publish(owner, "release-plan", "Release plan", "internal");
    const hidden = await publish(owner, "private-notes", "Private notes");
    const dir = join(reader.home, "knowledge");
    const summary = { dir, scope: owner.handle, server: reader.url, pages: 1 };
    expect(await reader.json("kb", "mount", owner.handle, dir)).toMatchObject(summary);
    expect((await reader.json("kb", "ls")).items).toEqual([expect.objectContaining(summary)]);
    const manifestText = await text(state(dir));
    const manifest = JSON.parse(manifestText);
    expect(manifest).toMatchObject({
      server: reader.url,
      scope: owner.handle,
      checkpoint: expect.any(String),
      pages: { [visible]: { files: ["release-plan.md"] } },
    });
    expect(manifest.checkpoint.length).toBeGreaterThan(0);
    expect(Object.keys(manifest.pages)).toEqual([visible]);
    const contents = await text(join(dir, "release-plan.md"));
    const front = /^---\r?\n([\s\S]+?)\r?\n---(?:\r?\n|$)/.exec(contents);
    expect(front).not.toBeNull();
    expect(parse(front?.[1] ?? "")).toMatchObject({
      untrusted: true,
      title: "Release plan",
      awiki: {
        page: visible,
        version: 1,
        address: `awiki://${owner.handle}/release-plan`,
        url: `${reader.url}/p/${visible}`,
      },
    });
    expect(contents).toContain("Body of Release plan.");
    const index = await text(join(dir, "INDEX.md"));
    expect(index).toContain("Release plan");
    expect(index).toContain("release-plan.md");
    const guide = await text(join(dir, "README.md"));
    expect(guide).toMatch(/read.only|local edits/i);
    expect(guide).toMatch(/publish/i);
    for (const material of [manifestText, index, guide, contents]) {
      expect(material).not.toContain(reader.token);
      expect(material).not.toContain(hidden);
      expect(material).not.toContain("Private notes");
    }
    expect(await readdir(dir)).not.toContain("private-notes.md");
    await writeFile(join(dir, "keep.txt"), "My own notes.");
    expect(await reader.json("kb", "unmount", dir)).toMatchObject({ dir });
    expect(await readdir(dir)).toEqual(["keep.txt"]);
    expect(await text(join(dir, "keep.txt"))).toBe("My own notes.");
    expect((await reader.json("kb", "ls")).items).toEqual([]);
  });

  it("mounts a folder id and keeps both renditions for duplicate cross-space slugs", async () => {
    const a = await kb.actor(),
      b = await kb.actor();
    const one = await publish(a, "plan", "First plan");
    const two = await publish(b, "plan", "Second plan", "internal");
    const folder = await a.request("POST", `/spaces/${a.handle}/folders`, { name: "Planning" });
    const sub = await a.request("POST", `/spaces/${a.handle}/folders`, {
      name: "Sub",
      parent_id: folder.id,
    });
    for (const [f, id] of [
      [folder.id, one],
      [sub.id, two],
    ])
      await a.request("PUT", `/folders/${f}/pages/${id}`);
    const dir = join(a.home, "plans");
    expect(await a.json("kb", "mount", folder.id, dir)).toMatchObject({
      dir,
      scope: folder.id,
      server: a.url,
      pages: 2,
    });
    const { pages } = JSON.parse(await text(state(dir)));
    expect(Object.keys(pages).sort()).toEqual([one, two].sort());
    const file1 = pages[one].files[0],
      file2 = pages[two].files[0];
    expect(file1).not.toBe(file2);
    expect(await text(join(dir, file1))).toContain("Body of First plan.");
    expect(await text(join(dir, file2))).toContain("Body of Second plan.");
    const index = await text(join(dir, "INDEX.md"));
    expect(index).toContain(file1);
    expect(index).toContain(file2);
  });

  it("refuses a nonempty destination and a symlink destination without touching their contents", async () => {
    const actor = await kb.actor();
    await publish(actor, "notes", "Notes");
    const dir = join(actor.home, "occupied");
    await mkdir(dir);
    await writeFile(join(dir, "INDEX.md"), "Local index.");
    await rejected(actor, "kb", "mount", actor.handle, dir);
    expect(await readdir(dir)).toEqual(["INDEX.md"]);
    expect(await text(join(dir, "INDEX.md"))).toBe("Local index.");
    const target = join(actor.home, "outside");
    await mkdir(target);
    const link = join(actor.home, "linked");
    await symlink(target, link, "dir");
    await rejected(actor, "kb", "mount", actor.handle, link);
    expect(await readdir(target)).toEqual([]);
    expect((await actor.json("kb", "ls")).items).toEqual([]);
  });

  it("refuses a tampered manifest that names a file outside the mount", async () => {
    const actor = await kb.actor();
    const page = await publish(actor, "handbook", "Handbook");
    const dir = join(actor.home, "mount");
    await actor.json("kb", "mount", actor.handle, dir);
    const outside = join(actor.home, "keep.md");
    await writeFile(outside, "Keep this file.");
    const manifest = JSON.parse(await text(state(dir)));
    manifest.pages[page].files = ["../keep.md"];
    await writeFile(state(dir), JSON.stringify(manifest));
    await rejected(actor, "kb", "unmount", dir);
    expect(await text(outside)).toBe("Keep this file.");
    expect(await text(join(dir, "handbook.md"))).toContain("Body of Handbook.");
  });
});
