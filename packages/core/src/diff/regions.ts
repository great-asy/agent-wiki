import { splitLines } from "./lines.js";

export { conflictMarkerLines, markerLinesText } from "./markers.js";

/**
 * Resolving a three-way merge one conflict at a time (§7.10, D55): the reader's
 * review view and anything else that resolves `merge3`'s output without the
 * three bodies. A merge with diff3 markers (`GET /merge-proposals/{id}/content?
 * which=merged`) is split back into the runs that merged cleanly and the
 * conflict regions, and a body is put together from one choice per region.
 *
 * Marker lines alone are not trusted to find the regions: a body may contain
 * lines that look like markers (a Markdown setext `=======`, a page about
 * merging, even a copy of a real conflict block). A region is recognised only
 * where marker lines with this merge's exact labels (`proposalMarkerLabels`)
 * enclose exactly the lines the comparison listed for it
 * (`MergeComparison.conflicts`, in order). Anything else stays clean text; a
 * second block anywhere that would also pass for one of the regions makes the
 * split ambiguous, and it fails rather than guess.
 */

/** One conflict region's lines on each side, without line terminators (`MergeConflictSide.lines`). */
export interface ConflictLines {
  ours: readonly string[];
  base: readonly string[];
  theirs: readonly string[];
}

/** The names after the markers: `<<<<<<< {ours}`, `||||||| {base}`, `>>>>>>> {theirs}`. */
export interface MarkerLabels {
  ours: string;
  base: string;
  theirs: string;
}

/**
 * The labels the server writes in a proposal's merge (`content?which=merged`,
 * `awiki proposal pull --merged`): version numbers and the proposal id, never
 * the fork.
 */
export const proposalMarkerLabels = (
  proposal: string,
  n: { live: number; base: number; head: number },
): MarkerLabels => ({
  ours: `target v${n.live}`,
  base: `base v${n.base}`,
  theirs: `proposal ${proposal} v${n.head}`,
});

export type MergePart =
  | { kind: "clean"; text: string }
  /**
   * Each side's text as it was: whole lines, each ending in a newline, except
   * that a region at the very end (`end`) keeps a side's missing final newline
   * when `SplitOptions.ends` says the side had none.
   */
  | { kind: "conflict"; ours: string; base: string; theirs: string; end: boolean };

/** How one region is resolved: one side, both in either order, or text written for it. */
export type ConflictPick =
  "ours" | "theirs" | "ours_then_theirs" | "theirs_then_ours" | { text: string };

export interface SplitOptions {
  /** The labels this merge's markers carry; other marker lines are text. */
  labels: MarkerLabels;
  /**
   * Whether each side's whole text ends with a line break (default: yes). The
   * merge has to end every line of a region with one, so a region at the end of
   * a side without one can only be put back as it was with this.
   */
  ends?: { ours?: boolean; base?: boolean; theirs?: boolean };
}

const strip = (line: string) => line.replace(/\r?\n$/, "");
/** Ends `s` with a line break unless it is empty or has one. */
const block = (s: string) => (s === "" || s.endsWith("\n") ? s : `${s}\n`);

/**
 * The clean runs and conflict regions of `merged`, or null when its regions
 * aren't exactly `expected`, in order, under `labels` (the merge and the
 * comparison came from different versions, or the text isn't this merge), or
 * when they can't be told apart from copies of them: resolve offline then.
 */
export function splitMerge(
  merged: string,
  expected: readonly ConflictLines[],
  options: SplitOptions,
): MergePart[] | null {
  const lines = splitLines(merged);
  const { labels } = options;
  const parts: MergePart[] = [];
  let clean = "";
  let n = 0; // next expected region
  let p = 0;

  /** The lines of one section of a region, starting at `at`, or null. */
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
  /** Line `at` is exactly `marker`, ending in a line break. */
  const is = (at: number, marker: string) => {
    const line = lines[at];
    return line?.endsWith("\n") === true && strip(line) === marker;
  };

  /** Region `want` starting at line `at`: its three sides and the line after it. */
  const region = (at: number, want: ConflictLines) => {
    if (!is(at, `<<<<<<< ${labels.ours}`)) return null;
    let q = at + 1;
    const ours = section(q, want.ours);
    if (ours === null) return null;
    q += want.ours.length;
    if (!is(q, `||||||| ${labels.base}`)) return null;
    const base = section(++q, want.base);
    if (base === null) return null;
    q += want.base.length;
    if (!is(q, "=======")) return null;
    const theirs = section(++q, want.theirs);
    if (theirs === null) return null;
    q += want.theirs.length;
    if (!is(q, `>>>>>>> ${labels.theirs}`)) return null;
    return { ours, base, theirs, next: q + 1 };
  };

  while (p < lines.length) {
    const want = expected[n];
    const r = want ? region(p, want) : null;
    if (!r) {
      // A block that would pass for a region here, outside its place: ambiguous.
      if (expected.some((w) => region(p, w))) return null;
      clean += lines[p];
      p++;
      continue;
    }
    if (clean) parts.push({ kind: "clean", text: clean });
    clean = "";
    parts.push({ kind: "conflict", ours: r.ours, base: r.base, theirs: r.theirs, end: false });
    n++;
    p = r.next;
  }
  if (clean) parts.push({ kind: "clean", text: clean });
  if (n !== expected.length) return null;

  const last = parts.at(-1);
  if (last?.kind === "conflict") {
    last.end = true;
    const ends = options.ends ?? {};
    for (const side of ["ours", "base", "theirs"] as const)
      if (ends[side] === false && last[side].endsWith("\n")) last[side] = last[side].slice(0, -1);
  }
  return parts;
}

/**
 * The text one pick puts in place of a region. Both sides are joined on a line
 * break. Written text gets a final line break, except at the very end of a
 * body where neither side has one: there it is taken as written.
 */
export function pickText(
  part: Extract<MergePart, { kind: "conflict" }>,
  pick: ConflictPick,
): string {
  if (typeof pick === "object") {
    const unbroken =
      part.end &&
      (part.ours !== "" || part.theirs !== "") &&
      !part.ours.endsWith("\n") &&
      !part.theirs.endsWith("\n");
    return unbroken ? pick.text : block(pick.text);
  }
  switch (pick) {
    case "ours":
      return part.ours;
    case "theirs":
      return part.theirs;
    case "ours_then_theirs":
      return block(part.ours) + part.theirs;
    case "theirs_then_ours":
      return block(part.theirs) + part.ours;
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
