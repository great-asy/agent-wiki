import { describe, expect, it } from "vitest";
import {
  type ConflictLines,
  type ConflictPick,
  conflictCount,
  conflictMarkerLines,
  type MarkerLabels,
  merge3,
  proposalMarkerLabels,
  proposalMarkerLines,
  resolveMerge,
  type SplitOptions,
  splitLines,
  splitMerge,
} from "../src/diff/index.js";

/** What `GET /merge-proposals/{id}/compare` lists for each region (`MergeConflictSide.lines`). */
const linesOf = (text: string) => splitLines(text).map((l) => l.replace(/\r?\n$/, ""));
const LABELS: MarkerLabels = proposalMarkerLabels("mp_x", { live: 4, base: 2, head: 3 });
const split = (merged: string, expected: readonly ConflictLines[], ends?: SplitOptions["ends"]) =>
  splitMerge(merged, expected, { labels: LABELS, ...(ends ? { ends } : {}) });
/** Whether each text ends with a line break, as `SplitOptions.ends` takes it. */
const endsOf = (base: string, ours: string, theirs: string) => {
  const e = (t: string) => t === "" || t.endsWith("\n");
  return { ours: e(ours), base: e(base), theirs: e(theirs) };
};

function regionsOf(base: string, ours: string, theirs: string) {
  const m = merge3(base, ours, theirs, { labels: LABELS });
  const expected: ConflictLines[] = m.conflicts.map((c) => ({
    ours: linesOf(c.ours),
    base: linesOf(c.base),
    theirs: linesOf(c.theirs),
  }));
  return { m, expected };
}

const BASE = "# Title\none\ntwo\nthree\nfour\nfive\n";
const OURS = "# Title\nONE (target)\ntwo\nthree\nfour\nFIVE (target)\n";
const THEIRS = "# Title\nONE (fork)\ntwo\nthree\nfour\nFIVE (fork)\nsix\n";

describe("proposalMarkerLabels", () => {
  it("names versions and the proposal, as the server's merge does", () => {
    expect(LABELS).toEqual({ ours: "target v4", base: "base v2", theirs: "proposal mp_x v3" });
  });
});

describe("splitMerge", () => {
  it("finds every region merge3 wrote, and joining the parts gives the merge back", () => {
    const { m, expected } = regionsOf(BASE, OURS, THEIRS);
    expect(m.conflicts).toHaveLength(2);
    const parts = split(m.text, expected);
    expect(parts).not.toBeNull();
    expect(conflictCount(parts ?? [])).toBe(2);
    expect(parts?.[0]).toEqual({ kind: "clean", text: "# Title\n" });
    expect(parts?.[1]).toEqual({
      kind: "conflict",
      ours: "ONE (target)\n",
      base: "one\n",
      theirs: "ONE (fork)\n",
      end: false,
      eol: "\n",
    });
    expect(parts?.[3]).toEqual({
      kind: "conflict",
      ours: "FIVE (target)\n",
      base: "five\n",
      theirs: "FIVE (fork)\nsix\n",
      end: true,
      eol: "\n",
    });
  });

  it("leaves marker-like lines in clean text alone (setext headings, pages about merging)", () => {
    const base = "Intro\n=======\n<<<<<<< not a marker\nkeep\nold\n>>>>>>> nor this\n";
    const ours = "Intro\n=======\n<<<<<<< not a marker\nkeep\nours\n>>>>>>> nor this\n";
    const theirs = "Intro\n=======\n<<<<<<< not a marker\nkeep\ntheirs\n>>>>>>> nor this\n";
    const { m, expected } = regionsOf(base, ours, theirs);
    expect(m.conflicts).toHaveLength(1);
    const parts = split(m.text, expected);
    expect(parts?.map((p) => p.kind)).toEqual(["clean", "conflict", "clean"]);
    expect(resolveMerge(parts ?? [], ["theirs"])).toBe(theirs);
  });

  it("finds a region whose sides contain marker-like lines", () => {
    const base = "a\nb\nc\n";
    const ours = "a\n=======\nc\n";
    const theirs = "a\n>>>>>>> x\n<<<<<<< y\nc\n";
    const { m, expected } = regionsOf(base, ours, theirs);
    const parts = split(m.text, expected);
    expect(resolveMerge(parts ?? [], ["ours"])).toBe(ours);
    expect(resolveMerge(parts ?? [], ["theirs"])).toBe(theirs);
  });

  it("takes a block with the same lines but other labels as text, keeping the real one a region", () => {
    // The page quotes a conflict block with the same lines as the real region, under
    // markers of another merge: it is text on every side, and only the real one is a region.
    const quoted =
      "<<<<<<< target v1\nx, target\n||||||| base v1\nx\n=======\nx, fork\n>>>>>>> proposal mp_y v1\n";
    const base = `${quoted}x\nend\n`;
    const ours = `${quoted}x, target\nend\n`;
    const theirs = `${quoted}x, fork\nend\n`;
    const { m, expected } = regionsOf(base, ours, theirs);
    expect(m.conflicts).toHaveLength(1);
    const parts = split(m.text, expected);
    expect(parts?.map((p) => p.kind)).toEqual(["clean", "conflict", "clean"]);
    expect(parts?.[0]).toEqual({ kind: "clean", text: quoted });
    expect(resolveMerge(parts ?? [], ["ours"])).toBe(ours);
    // Without the labels check the quoted block would be taken for the region,
    // and the real markers would be left in the body.
    expect(resolveMerge(parts ?? [], ["theirs"])).not.toMatch(/^>{7} proposal mp_x/m);
  });

  it("refuses to guess when a copy of a region with this merge's own labels is in the text", () => {
    const { m, expected } = regionsOf(BASE, OURS, THEIRS);
    const marked = m.text.slice(m.text.indexOf("<<<<<<<"), m.text.indexOf("two\n"));
    // The same block again, before, between or after the real ones.
    expect(split(marked + m.text, expected)).toBeNull();
    expect(split(m.text.replace("three\n", `three\n${marked}`), expected)).toBeNull();
    expect(split(m.text + marked, expected)).toBeNull();
  });

  it("finds two regions with the same lines, one after the other", () => {
    const base = "a\nx\nb\nx\nc\n";
    const ours = "a\nX1\nb\nX1\nc\n";
    const theirs = "a\nX2\nb\nX2\nc\n";
    const { m, expected } = regionsOf(base, ours, theirs);
    expect(m.conflicts).toHaveLength(2);
    const parts = split(m.text, expected);
    expect(resolveMerge(parts ?? [], ["ours", "theirs"])).toBe("a\nX1\nb\nX2\nc\n");
  });

  it("handles empty sides (deleted on one side, changed on the other) and CRLF", () => {
    const base = "a\r\nb\r\nc\r\n";
    const ours = "a\r\nc\r\n";
    const theirs = "a\r\nB\r\nc\r\n";
    const { m, expected } = regionsOf(base, ours, theirs);
    expect(expected[0]?.ours).toEqual([]);
    const parts = split(m.text, expected);
    expect(resolveMerge(parts ?? [], ["ours"])).toBe(ours);
    expect(resolveMerge(parts ?? [], ["theirs"])).toBe(theirs);
  });

  it.each([
    ["neither side", "a\nb", "a\nB (target)", "a\nB (fork)", ""],
    ["only the proposal", "a\nb\n", "a\nB (target)", "a\nB (fork)\n", "\n"],
    ["only the target, with CRLF", "a\r\nb\r\n", "a\r\nB (target)\r\n", "a\r\nB (fork)", "\r\n"],
  ])(
    "puts a region at the end back as it was when %s ends with a line break",
    (_name, base, ours, theirs, written) => {
      const { m, expected } = regionsOf(base, ours, theirs);
      expect(m.conflicts).toHaveLength(1);
      const parts = split(m.text, expected, endsOf(base, ours, theirs));
      expect(resolveMerge(parts ?? [], ["ours"])).toBe(ours);
      expect(resolveMerge(parts ?? [], ["theirs"])).toBe(theirs);
      const first = base.startsWith("a\r\n") ? "a\r\n" : "a\n";
      // Both: joined on a line break; the second side's end is kept as it was.
      const both = resolveMerge(parts ?? [], ["ours_then_theirs"]) ?? "";
      expect(both).toMatch(/^a\r?\nB \(target\)\r?\nB \(fork\)/);
      expect(both.endsWith(theirs.slice(first.length))).toBe(true);
      // Text written for the last region ends with a line break only if a side did.
      expect(resolveMerge(parts ?? [], [{ text: "b, merged" }])).toBe(
        `${first}b, merged${written}`,
      );
    },
  );

  it("joins sides and ends written text with the body's own line break (CRLF)", () => {
    // The proposal's last line has no line break: putting it first needs one, and in
    // a CRLF body that is `\r\n`, as every other line has.
    const base = "a\r\nb\r\n";
    const ours = "a\r\nB (target)\r\n";
    const theirs = "a\r\nB (fork)";
    const { m, expected } = regionsOf(base, ours, theirs);
    const parts = split(m.text, expected, endsOf(base, ours, theirs)) ?? [];
    expect(parts.at(-1)).toMatchObject({ kind: "conflict", eol: "\r\n" });
    expect(resolveMerge(parts, ["theirs_then_ours"])).toBe("a\r\nB (fork)\r\nB (target)\r\n");
    expect(resolveMerge(parts, ["ours_then_theirs"])).toBe("a\r\nB (target)\r\nB (fork)");
    // A region before the end: written text gets `\r\n` too.
    const two = regionsOf("x\r\ny\r\nz\r\n", "x\r\nY1\r\nz\r\n", "x\r\nY2\r\nz\r\n");
    const mid = split(two.m.text, two.expected) ?? [];
    expect(resolveMerge(mid, [{ text: "y, merged" }])).toBe("x\r\ny, merged\r\nz\r\n");
  });

  it("without `ends`, a side at the end gets the line break the merge gave it", () => {
    const { m, expected } = regionsOf("a\nb", "a\nB (target)", "a\nB (fork)");
    expect(resolveMerge(split(m.text, expected) ?? [], ["ours"])).toBe("a\nB (target)\n");
  });

  it("is null when the regions aren't the ones expected (a different merge, or none)", () => {
    const { m, expected } = regionsOf(BASE, OURS, THEIRS);
    // Fewer regions than listed.
    expect(split(m.text, [...expected, expected[0] as ConflictLines])).toBeNull();
    // A region's lines differ (the live version moved between compare and content).
    const moved = [{ ...expected[0], ours: ["ONE (target, again)"] } as ConflictLines, expected[1]];
    expect(split(m.text, moved as ConflictLines[])).toBeNull();
    // Labels of another live version (the merge was made from v5, not v4).
    const v5 = proposalMarkerLabels("mp_x", { live: 5, base: 2, head: 3 });
    expect(splitMerge(m.text, expected, { labels: v5 })).toBeNull();
    // A clean text with markers but nothing expected: all clean.
    expect(split(m.text, [])).toEqual([{ kind: "clean", text: m.text }]);
  });

  it("is a clean single part for a merge without conflicts", () => {
    expect(split("a\nb", [])).toEqual([{ kind: "clean", text: "a\nb" }]);
    expect(split("", [])).toEqual([]);
  });
});

describe("resolveMerge", () => {
  const { m, expected } = regionsOf(BASE, OURS, THEIRS);
  const parts = split(m.text, expected) ?? [];

  it.each<[string, ConflictPick[], string]>([
    ["all target", ["ours", "ours"], OURS],
    ["all proposal", ["theirs", "theirs"], THEIRS],
    [
      "both, each order",
      ["ours_then_theirs", "theirs_then_ours"],
      "# Title\nONE (target)\nONE (fork)\ntwo\nthree\nfour\nFIVE (fork)\nsix\nFIVE (target)\n",
    ],
    [
      "written text, a final newline added before the end",
      [{ text: "One, merged" }, { text: "" }],
      "# Title\nOne, merged\ntwo\nthree\nfour\n",
    ],
  ])("%s", (_name, picks, body) => {
    const out = resolveMerge(parts, picks);
    expect(out).toBe(body);
    expect(conflictMarkerLines(out ?? "")).toEqual([]);
  });

  it("is null while any region has no pick", () => {
    expect(resolveMerge(parts, ["ours"])).toBeNull();
    expect(resolveMerge(parts, [null, "ours"])).toBeNull();
    expect(resolveMerge([{ kind: "clean", text: "x\n" }], [])).toBe("x\n");
  });
});

describe("conflictMarkerLines", () => {
  it("finds the marker lines a merge writes, not a Markdown heading underline", () => {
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
  });

  it("counts a ||||||| line after a <<<<<<< line, so a base section left behind is refused", () => {
    // diff3 markers: a ||||||| line is as much a marker as the other three.
    const merged = "<<<<<<< target v4\nours\n||||||| base v2\nbase\n=======\ntheirs\n";
    expect(conflictMarkerLines(merged)).toEqual([1, 3, 5]);
    expect(conflictMarkerLines("<<<<<<< x\n|||||||\n")).toEqual([1, 2]);
    // Before any <<<<<<<, or not seven bars then a space or the end, it is text.
    expect(conflictMarkerLines("|||||||\n||||||| base v2\n")).toEqual([]);
    expect(conflictMarkerLines("<<<<<<< x\n||||||||\n|||||||x\n")).toEqual([1]);
  });
});

describe("proposalMarkerLines", () => {
  const { m } = regionsOf(BASE, OURS, THEIRS);

  it("finds every marker line of this merge, the base section's included", () => {
    expect(proposalMarkerLines(m.text, "mp_x")).toEqual([2, 4, 6, 8, 12, 14, 16, 19]);
    // Only the base marker left, the other three deleted: still refused.
    expect(proposalMarkerLines("a\n||||||| base v2\nbase\nb\n", "mp_x")).toEqual([2]);
    expect(proposalMarkerLines("a\r\n>>>>>>> proposal mp_x v3\r\n", "mp_x")).toEqual([2]);
  });

  it("counts this proposal's labels with any version number, as in a file pulled before live moved on", () => {
    const stale = [
      "<<<<<<< target v3",
      "ours",
      "||||||| base v1",
      "base",
      "=======",
      "theirs",
      ">>>>>>> proposal mp_x v2",
      ">>>>>>> proposal mp_x v12",
    ].join("\n");
    expect(proposalMarkerLines(stale, "mp_x")).toEqual([1, 3, 5, 7, 8]);
  });

  it("leaves marker-like lines that aren't this merge's to the page", () => {
    // A page about merging: other labels, none, another proposal, not the labels' shape.
    const page = [
      "<<<<<<< x",
      "=======",
      ">>>>>>> y",
      "<<<<<<<",
      "|||||||",
      ">>>>>>> proposal mp_y v3",
      ">>>>>>> proposal mp_xy v3",
      ">>>>>>> proposal mp_x",
      ">>>>>>> proposal mp_x v",
      ">>>>>>> proposal mp_x v3 ",
      "<<<<<<< target v4 ",
      "<<<<<<< target 4",
      "||||||| base vx",
      "Title",
      "=======",
    ].join("\n");
    expect(proposalMarkerLines(page, "mp_x")).toEqual([]);
    expect(conflictMarkerLines(page).length).toBeGreaterThan(0);
    // The id is matched as text, not as a pattern.
    expect(proposalMarkerLines(">>>>>>> proposal mp_aXb v1", "mp_a.b")).toEqual([]);
  });

  it("counts ======= only after this merge's <<<<<<<", () => {
    const text = "Title\n=======\n<<<<<<< target v4\nx\n=======\n";
    expect(proposalMarkerLines(text, "mp_x")).toEqual([3, 5]);
  });
});
