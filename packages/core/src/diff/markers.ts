/**
 * Conflict marker lines (D55): what a proposal's merge writes around each
 * conflict, and the one rule both `awiki proposal accept --file` and the
 * reader's "Publish merge" use to refuse a body that still has them
 * (`proposalMarkerLines`), so the browser and the CLI agree.
 */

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

const OPEN = /^<{7}(?: |$)/;
const BASE = /^\|{7}(?: |$)/;
const MIDDLE = /^={7}$/;
const CLOSE = /^>{7}(?: |$)/;

/**
 * 1-based lines of `text` that look like conflict markers of any merge
 * (`<<<<<<< …`, `||||||| …`, `=======`, `>>>>>>> …`). A `=======` or
 * `|||||||` line counts only after a `<<<<<<<` line: alone, `=======` is a
 * Markdown heading underline.
 */
export function conflictMarkerLines(text: string): number[] {
  const found: number[] = [];
  let opened = false;
  text.split(/\r?\n/).forEach((l, i) => {
    if (OPEN.test(l)) opened = true;
    if (OPEN.test(l) || CLOSE.test(l) || (opened && (MIDDLE.test(l) || BASE.test(l))))
      found.push(i + 1);
  });
  return found;
}

/**
 * 1-based lines of `text` that are marker lines of a merge of `proposal`, in
 * the shape `proposalMarkerLabels` writes, whatever the version numbers:
 * `<<<<<<< target vN`, `||||||| base vN`, `>>>>>>> proposal {proposal} vN`,
 * and `=======` after such a `<<<<<<<`. Any number, because a file pulled
 * before live moved on keeps the old `target v…` label. What a page says
 * about other merges (`<<<<<<< x`, another proposal's block) is text and
 * stays allowed. This is the check before publishing a resolved body, in the
 * reader and in `awiki proposal accept --file`.
 */
export function proposalMarkerLines(text: string, proposal: string): number[] {
  const id = proposal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const open = /^<{7} target v\d+$/;
  const labelled = [open, /^\|{7} base v\d+$/, new RegExp(`^>{7} proposal ${id} v\\d+$`)];
  const found: number[] = [];
  let opened = false;
  text.split(/\r?\n/).forEach((l, i) => {
    if (open.test(l)) opened = true;
    if (labelled.some((r) => r.test(l)) || (opened && l === "=======")) found.push(i + 1);
  });
  return found;
}

/** `lines` as a message names them: the first five, then "…". */
export const markerLinesText = (lines: readonly number[]) =>
  `line${lines.length === 1 ? "" : "s"} ${lines.slice(0, 5).join(", ")}${lines.length > 5 ? ", …" : ""}`;
