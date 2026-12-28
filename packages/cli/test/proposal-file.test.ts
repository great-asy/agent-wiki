import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { conflictMarkerLines, mergedFile } from "../src/commands/proposal-file.js";
import { forked, mcp } from "./helpers/proposals.js";
import { useRealServer } from "./helpers/real-server.js";

/** `awiki proposal accept --file` and the merged file's name (#233, D55). */
useRealServer();

/** A proposal whose body conflicts with Alice's live version; `kind` is the live one's. */
async function conflicting(kind?: "html") {
  const s = await forked();
  const made = (await s.bob.j("proposal", "create", s.fork)).proposal;
  await writeFile(s.file, "# Plan\n\none\n\ntwo, worse\n\nthree\n");
  await s.alice.j("publish", s.file, ...(kind ? ["--kind", kind] : []));
  const r = await s.alice.r("proposal", "accept", made.id, "--head", "2", "--base", "2", "--json");
  expect(r.code).toBe(6);
  const err = JSON.parse(r.stderr).error;
  expect(err.details).toMatchObject({ reason: "merge_conflict", field: "body" });
  return {
    ...s,
    id: made.id as string,
    headId: made.head.id as string,
    liveId: err.details.live.id as string,
    next: err.next as string[],
  };
}

describe("conflictMarkerLines", () => {
  it("finds the marker lines pull --merged writes, not a Markdown heading underline", () => {
    const merged = [
      "Title",
      "=======",
      "<<<<<<< target v2",
      "two, worse",
      "=======",
      "two, better",
      ">>>>>>> proposal mp_x v2",
    ].join("\n");
    expect(conflictMarkerLines(merged)).toEqual([3, 5, 7]);
    expect(conflictMarkerLines("Title\n=======\n\ntext\n")).toEqual([]);
    expect(conflictMarkerLines("a\r\n>>>>>>> proposal\r\n")).toEqual([2]);
    expect(conflictMarkerLines("<<<<<<<\n")).toEqual([1]);
    expect(conflictMarkerLines("<<<<<<<< eight\n>>>>>>>x\n")).toEqual([]);
    expect(conflictMarkerLines("<<<<<<< a\n||||||| base v1\n")).toEqual([1, 2]);
    expect([mergedFile("md"), mergedFile("html"), mergedFile("slides")]).toEqual([
      "merged.md",
      "merged.html",
      "merged.html",
    ]);
  });
});

describe("awiki proposal accept --file", () => {
  it("refuses a file that still has conflict markers with exit 2, sending nothing", async () => {
    const s = await conflicting();
    const merged = s.alice.file("merged.md");
    await s.alice.j("proposal", "pull", s.id, "--merged", "--out", merged);
    const marked = await readFile(merged, "utf8");
    expect(marked).toContain("<<<<<<<");
    const accept = (file: string) =>
      s.alice.r("proposal", "accept", s.id, "--head", "2", "--base", "2", "--file", file, "--json");
    const refused = await accept(merged);
    expect(refused.code).toBe(2);
    const err = JSON.parse(refused.stderr).error;
    expect(err.code).toBe("invalid_argument");
    expect(err.details).toEqual({ field: "file", reason: "conflict_markers" });
    expect(err.message).toMatch(/lines \d+, \d+, \d+/);
    // Half resolved: one marker of this merge left is still refused.
    const closer = /^>{7} proposal mp_\S+ v2$/m.exec(marked)?.[0];
    expect(closer).toBe(`>>>>>>> proposal ${s.id} v2`);
    await writeFile(merged, `# Plan\n\none\n\ntwo, settled\n${closer}\n\nthree\n`);
    expect((await accept(merged)).code).toBe(2);
    expect((await s.alice.j("proposal", "show", s.id)).proposal.state).toBe("open");
    expect((await s.alice.r("content", s.target, "--raw")).stdout).toContain("two, worse");
    // Resolved, with a setext heading's ======= underline: accepted as it is.
    const resolved = "Plan\n=======\n\none\n\ntwo, settled\n\nthree\n";
    await writeFile(merged, resolved);
    const out = await s.alice.j(
      "proposal",
      "accept",
      s.id,
      "--head",
      "2",
      "--base",
      "2",
      "--file",
      merged,
    );
    expect(out).toMatchObject({ unchanged: false, version: { number: 3 } });
    expect((await s.alice.r("content", s.target, "--raw")).stdout).toBe(resolved);
  });

  it("names the merged file after the live kind, in show --compare as in the server's next", async () => {
    // The head is Markdown; the target's live version is now HTML.
    const s = await conflicting("html");
    expect(s.next).toEqual([
      `awiki proposal pull ${s.id} --merged --out merged.html`,
      expect.stringMatching(/ --file merged\.html$/),
    ]);
    const shown = await s.alice.j("proposal", "show", s.id, "--compare");
    expect(shown.proposal.head.kind).toBe("md");
    expect(shown.comparison.status).toBe("conflict");
    expect(shown.next).toEqual(s.next);
  });

  it("is refused the same way over MCP, with a relative file taken from the MCP server's cwd", async () => {
    const s = await conflicting();
    await s.alice.j("proposal", "pull", s.id, "--merged", "--out", s.alice.file("merged.md"));
    const args = { proposal: s.id, head: s.headId, base: s.liveId, file: "merged.md" };
    const refused = await mcp(s.alice.io, "accept_proposal", args);
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.content[0]?.text ?? "").error.details).toEqual({
      field: "file",
      reason: "conflict_markers",
    });
    await writeFile(s.alice.file("merged.md"), "# Plan\n\none\n\ntwo, settled\n\nthree\n");
    const accepted = await mcp(s.alice.io, "accept_proposal", args);
    expect(accepted.isError, accepted.content[0]?.text).toBeFalsy();
    expect(accepted.structuredContent.version.number).toBe(3);
  });
});
