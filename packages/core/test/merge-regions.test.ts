import { describe, expect, it } from "vitest";
import {
  type ConflictLines,
  type ConflictPick,
  conflictCount,
  merge3,
  resolveMerge,
  splitLines,
  splitMerge,
} from "../src/diff/index.js";

/** What `GET /merge-proposals/{id}/compare` lists for each region (`MergeConflictSide.lines`). */
const linesOf = (text: string) => splitLines(text).map((l) => l.replace(/\r?\n$/, ""));
function regionsOf(base: string, ours: string, theirs: string) {
  const m = merge3(base, ours, theirs, {
    labels: { ours: "target v4", base: "base v2", theirs: "proposal mp_x v3" },
  });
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

describe("splitMerge", () => {
  it("finds every region merge3 wrote, and joining the parts gives the merge back", () => {
    const { m, expected } = regionsOf(BASE, OURS, THEIRS);
    expect(m.conflicts).toHaveLength(2);
    const parts = splitMerge(m.text, expected);
    expect(parts).not.toBeNull();
    expect(conflictCount(parts ?? [])).toBe(2);
    expect(parts?.[0]).toEqual({ kind: "clean", text: "# Title\n" });
    expect(parts?.[1]).toEqual({
      kind: "conflict",
      ours: "ONE (target)\n",
      base: "one\n",
      theirs: "ONE (fork)\n",
    });
    expect(parts?.[3]).toEqual({
      kind: "conflict",
      ours: "FIVE (target)\n",
      base: "five\n",
      theirs: "FIVE (fork)\nsix\n",
    });
  });

  it("leaves marker-like lines in clean text alone (setext headings, pages about merging)", () => {
    const base = "Intro\n=======\n<<<<<<< not a marker\nkeep\nold\n>>>>>>> nor this\n";
    const ours = "Intro\n=======\n<<<<<<< not a marker\nkeep\nours\n>>>>>>> nor this\n";
    const theirs = "Intro\n=======\n<<<<<<< not a marker\nkeep\ntheirs\n>>>>>>> nor this\n";
    const { m, expected } = regionsOf(base, ours, theirs);
    expect(m.conflicts).toHaveLength(1);
    const parts = splitMerge(m.text, expected);
    expect(parts?.map((p) => p.kind)).toEqual(["clean", "conflict", "clean"]);
    expect(resolveMerge(parts ?? [], ["theirs"])).toBe(theirs);
  });

  it("finds a region whose sides contain marker-like lines", () => {
    const base = "a\nb\nc\n";
    const ours = "a\n=======\nc\n";
    const theirs = "a\n>>>>>>> x\n<<<<<<< y\nc\n";
    const { m, expected } = regionsOf(base, ours, theirs);
    const parts = splitMerge(m.text, expected);
    expect(resolveMerge(parts ?? [], ["ours"])).toBe(ours);
    expect(resolveMerge(parts ?? [], ["theirs"])).toBe(theirs);
  });

  it("handles empty sides (deleted on one side, changed on the other) and CRLF", () => {
    const base = "a\r\nb\r\nc\r\n";
    const ours = "a\r\nc\r\n";
    const theirs = "a\r\nB\r\nc\r\n";
    const { m, expected } = regionsOf(base, ours, theirs);
    expect(expected[0]?.ours).toEqual([]);
    const parts = splitMerge(m.text, expected);
    expect(resolveMerge(parts ?? [], ["ours"])).toBe(ours);
    expect(resolveMerge(parts ?? [], ["theirs"])).toBe(theirs);
  });

  it("is null when the regions aren't the ones expected (a different merge, or none)", () => {
    const { m, expected } = regionsOf(BASE, OURS, THEIRS);
    // Fewer regions than listed.
    expect(splitMerge(m.text, [...expected, expected[0] as ConflictLines])).toBeNull();
    // A region's lines differ (the live version moved between compare and content).
    const moved = [{ ...expected[0], ours: ["ONE (target, again)"] } as ConflictLines, expected[1]];
    expect(splitMerge(m.text, moved as ConflictLines[])).toBeNull();
    // A clean text with markers but nothing expected: all clean.
    expect(splitMerge(m.text, [])).toEqual([{ kind: "clean", text: m.text }]);
  });

  it("is a clean single part for a merge without conflicts", () => {
    expect(splitMerge("a\nb", [])).toEqual([{ kind: "clean", text: "a\nb" }]);
    expect(splitMerge("", [])).toEqual([]);
  });
});

describe("resolveMerge", () => {
  const { m, expected } = regionsOf(BASE, OURS, THEIRS);
  const parts = splitMerge(m.text, expected) ?? [];

  it.each<[string, ConflictPick[], string]>([
    ["all target", ["ours", "ours"], OURS],
    ["all proposal", ["theirs", "theirs"], THEIRS],
    [
      "both, each order",
      ["ours_then_theirs", "theirs_then_ours"],
      "# Title\nONE (target)\nONE (fork)\ntwo\nthree\nfour\nFIVE (fork)\nsix\nFIVE (target)\n",
    ],
    [
      "written text, a final newline added",
      [{ text: "One, merged" }, { text: "" }],
      "# Title\nOne, merged\ntwo\nthree\nfour\n",
    ],
  ])("%s", (_name, picks, body) => {
    const out = resolveMerge(parts, picks);
    expect(out).toBe(body);
    expect(out).not.toMatch(/^(<{7}|\|{7}|={7}|>{7})/m);
  });

  it("is null while any region has no pick", () => {
    expect(resolveMerge(parts, ["ours"])).toBeNull();
    expect(resolveMerge(parts, [null, "ours"])).toBeNull();
    expect(resolveMerge([{ kind: "clean", text: "x\n" }], [])).toBe("x\n");
  });
});
