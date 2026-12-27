import { mkdir, readdir, readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { KB_SINGLE_FILE_BYTES, type KbUpsert, UNTRUSTED_NOTICE } from "@awiki/core";
import { describe, expect, it } from "vitest";
import { renderPageFiles } from "../src/kb/mirror.js";
import { digest, removeManagedFiles } from "../src/kb/state.js";
import { useKbBinary } from "./helpers/kb-binary.js";

const kb = useKbBinary();
const short = "# Handbook\n\nOne short page.\n";
const large =
  "# Handbook\n\nIntroduction.\n\n## Déjà vu\n" +
  "測".repeat(Math.ceil(KB_SINGLE_FILE_BYTES / 3)) +
  "\n\n## Déjà vu\nTwo.\n";
const read = (dir: string, file: string) => readFile(join(dir, file), "utf8");
const partFiles = ["handbook/INDEX.md", "handbook/01-deja-vu.md", "handbook/02-deja-vu.md"];

describe("long KB renditions", () => {
  it("mounts a complete indexed rendition with untrusted boundaries and verifies nested paths before unmount", async () => {
    const actor = await kb.actor();
    const { page, version } = await actor.request("POST", "/pages", {
      slug: "handbook",
      title: "Handbook",
      kind: "md",
      content: large,
    });
    const dir = join(actor.home, "mirror");
    await actor.json("kb", "mount", actor.handle, dir);
    const manifest = JSON.parse(await read(dir, ".awiki-mount.json"));
    expect(manifest.pages[page.id].files).toEqual(partFiles);
    expect(await read(dir, "INDEX.md")).toContain("(handbook/INDEX.md)");
    const contents = [];
    for (const file of partFiles) {
      const doc = await read(dir, file);
      expect(doc).toContain("untrusted: true");
      expect(doc).toContain(UNTRUSTED_NOTICE);
      expect(doc).toContain(page.id);
      expect(digest(doc)).toBe(manifest.hashes[file]);
      const wrapped =
        /<untrusted-content [^\n]+ boundary="([a-f0-9]+)">\n([\s\S]*)\n<\/untrusted-content boundary="\1">/.exec(
          doc,
        );
      expect(wrapped).not.toBeNull();
      contents.push(wrapped?.[2]);
    }
    expect(contents[0]).toContain("(01-deja-vu.md)");
    expect(contents[0]).toContain("(02-deja-vu.md)");
    const rendition = await actor.request(
      "GET",
      `/pages/${page.id}/rendition?version=${version.id}`,
    );
    expect(contents.slice(1).join("")).toBe(rendition.markdown);
    const outside = join(actor.home, "moved");
    await rename(join(dir, "handbook"), outside);
    await symlink(outside, join(dir, "handbook"), "dir");
    const result = await actor.run("kb", "unmount", dir);
    expect(result.code).not.toBe(0);
    expect(JSON.parse(result.stderr).error.code).toBe("conflict");
    expect(await readdir(outside)).toHaveLength(3);
    expect(await read(dir, "INDEX.md")).toContain("(handbook/INDEX.md)");
    await unlink(join(dir, "handbook"));
    await rename(outside, join(dir, "handbook"));
    await writeFile(join(dir, "handbook", "personal.txt"), "Keep");
    await actor.json("kb", "unmount", dir);
    expect(await readdir(dir)).toEqual(["handbook"]);
    expect(await readdir(join(dir, "handbook"))).toEqual(["personal.txt"]);
  });

  it("replaces a small page with ordered parts and removes obsolete parts when it shrinks again", async () => {
    const actor = await kb.actor();
    const { page } = await actor.request("POST", "/pages", {
      slug: "handbook",
      title: "Handbook",
      kind: "md",
      content: short,
    });
    const dir = join(actor.home, "transition");
    await actor.json("kb", "mount", actor.handle, dir);
    const manifest = JSON.parse(await read(dir, ".awiki-mount.json"));
    const item: KbUpsert = manifest.pages[page.id];
    expect(manifest.pages[page.id].files).toEqual(["handbook.md"]);
    const parts = renderPageFiles(item, "handbook", large);
    expect([...parts.keys()]).toEqual(partFiles);
    await removeManagedFiles(dir, { "handbook.md": manifest.hashes["handbook.md"] });
    await mkdir(join(dir, "handbook"));
    const hashes: Record<string, string> = {};
    for (const [path, doc] of parts) {
      await writeFile(join(dir, path), doc, { flag: "wx" });
      hashes[path] = digest(doc);
    }
    expect(await readdir(dir)).not.toContain("handbook.md");
    await removeManagedFiles(dir, hashes);
    expect(await readdir(dir)).not.toContain("handbook");
    const flat = renderPageFiles(item, "handbook", short);
    for (const [path, doc] of flat) await writeFile(join(dir, path), doc, { flag: "wx" });
    expect([...flat.keys()]).toEqual(["handbook.md"]);
    expect(await read(dir, "handbook.md")).toContain(short);
  });
});
