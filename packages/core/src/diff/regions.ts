import { splitLines } from "./lines.js";

/**
 * Resolving a three-way merge one conflict at a time (§7.10, D55): the reader's
 * review view and anything else that resolves `merge3`'s output without the
 * three bodies. A merge with diff3 markers (`GET /merge-proposals/{id}/content?
 * which=merged`) is split back into the runs that merged cleanly and the
 * conflict regions, and a body is put together from one choice per region.
 *
 * Marker lines alone are not trusted to find the regions: a body may contain
 * lines that look like markers (a Markdown setext `=======`, or a page about
 * merging). A region is recognised only where the markers enclose exactly the
 * lines the comparison listed for it (`MergeComparison.conflicts`, in order),
 * so anything else, marker-like or not, stays clean text.
 */

/** One conflict region's lines on each side, without line terminators (`MergeConflictSide.lines`). */
export interface ConflictLines {
  ours: readonly string[];
  base: readonly string[];
  theirs: readonly string[];
}

export type MergePart =
  | { kind: "clean"; text: string }
  /** Each side's text as the merge wrote it: whole lines, each ending in a newline. */
  | { kind: "conflict"; ours: string; base: string; theirs: string };

/** How one region is resolved: one side, both in either order, or text written for it. */
export type ConflictPick =
  "ours" | "theirs" | "ours_then_theirs" | "theirs_then_ours" | { text: string };

const strip = (line: string) => line.replace(/\r?\n$/, "");

/**
 * The clean runs and conflict regions of `merged`, or null when its regions
 * aren't exactly `expected`, in order (the merge and the comparison came from
 * different versions, or the text isn't a diff3 merge): resolve offline then.
 */
export function splitMerge(merged: string, expected: readonly ConflictLines[]): MergePart[] | null {
  const lines = splitLines(merged);
  const parts: MergePart[] = [];
  let clean = "";
  let n = 0; // next expected region
  let p = 0;

  /** The lines of one section of region `want`, starting at `at`, or null. */
  const section = (at: number, want: readonly string[]): string | null => {
    if (at + want.length > lines.length) return null;
    let text = "";
    for (let i = 0; i < want.length; i++) {
      const line = lines[at + i] as string;
      if (strip(line) !== want[i] || !line.endsWith("\n")) return null;
      text += line;
    }
    return text;
  };
  const marker = (at: number, re: RegExp) =>
    at < lines.length && re.test(strip(lines[at] as string));

  /** Region `want` starting at line `at`: its three sides and the line after it. */
  const region = (at: number, want: ConflictLines) => {
    if (!marker(at, /^<{7}( |$)/)) return null;
    let q = at + 1;
    const ours = section(q, want.ours);
    if (ours === null) return null;
    q += want.ours.length;
    if (!marker(q, /^\|{7}( |$)/)) return null;
    const base = section(++q, want.base);
    if (base === null) return null;
    q += want.base.length;
    if (!marker(q, /^={7}$/)) return null;
    const theirs = section(++q, want.theirs);
    if (theirs === null) return null;
    q += want.theirs.length;
    if (!marker(q, /^>{7}( |$)/)) return null;
    return { ours, base, theirs, next: q + 1 };
  };

  while (p < lines.length) {
    const want = expected[n];
    const r = want ? region(p, want) : null;
    if (!r) {
      clean += lines[p];
      p++;
      continue;
    }
    if (clean) parts.push({ kind: "clean", text: clean });
    clean = "";
    parts.push({ kind: "conflict", ours: r.ours, base: r.base, theirs: r.theirs });
    n++;
    p = r.next;
  }
  if (clean) parts.push({ kind: "clean", text: clean });
  return n === expected.length ? parts : null;
}

/** The text one pick puts in place of a region; written text gets a final newline if it lacks one. */
export function pickText(
  part: Extract<MergePart, { kind: "conflict" }>,
  pick: ConflictPick,
): string {
  if (typeof pick === "object")
    return pick.text === "" || pick.text.endsWith("\n") ? pick.text : `${pick.text}\n`;
  switch (pick) {
    case "ours":
      return part.ours;
    case "theirs":
      return part.theirs;
    case "ours_then_theirs":
      return part.ours + part.theirs;
    case "theirs_then_ours":
      return part.theirs + part.ours;
  }
}

/**
 * The body with every region replaced by its pick (`picks[i]` for the i-th
 * region), or null while any region has none. No markers are written.
 */
export function resolveMerge(
  parts: readonly MergePart[],
  picks: readonly (ConflictPick | null | undefined)[],
): string | null {
  let out = "";
  let i = 0;
  for (const part of parts) {
    if (part.kind === "clean") {
      out += part.text;
      continue;
    }
    const pick = picks[i++];
    if (!pick) return null;
    out += pickText(part, pick);
  }
  return out;
}

/** How many regions `parts` has. */
export const conflictCount = (parts: readonly MergePart[]) =>
  parts.reduce((n, p) => n + (p.kind === "conflict" ? 1 : 0), 0);
