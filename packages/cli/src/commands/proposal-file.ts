/**
 * What `awiki proposal` needs about the merged file (D55): its name in the
 * `next` hints, and refusing a `--file` that still has conflict markers.
 */
import { AwikiError } from "@awiki/core";

/**
 * The merged file `next` names. Same rule as the server's `merge_conflict`
 * next (`server/src/proposals/accept.ts`): the target's live kind.
 */
export function mergedFile(liveKind: string): string {
  return `merged.${liveKind === "md" ? "md" : "html"}`;
}

const OPEN = /^<{7}(?: |$)/;
const MIDDLE = /^={7}$/;
const CLOSE = /^>{7}(?: |$)/;

/**
 * 1-based lines of `text` that are conflict markers as `pull --merged` writes
 * them (`<<<<<<< target vN`, `=======`, `>>>>>>> proposal vN`). A `=======`
 * line counts only after a `<<<<<<<` line: alone it is a Markdown heading
 * underline.
 */
export function conflictMarkerLines(text: string): number[] {
  const found: number[] = [];
  let opened = false;
  text.split(/\r?\n/).forEach((l, i) => {
    if (OPEN.test(l)) opened = true;
    if (OPEN.test(l) || CLOSE.test(l) || (opened && MIDDLE.test(l))) found.push(i + 1);
  });
  return found;
}

/** `--file` with conflict markers left in it: exit 2, before the accept is sent. */
export function refuseConflictMarkers(file: string, text: string): void {
  const lines = conflictMarkerLines(text);
  if (lines.length === 0) return;
  const at = lines.slice(0, 5).join(", ") + (lines.length > 5 ? ", …" : "");
  throw new AwikiError(
    "invalid_argument",
    `${file} still has conflict markers (line${lines.length === 1 ? "" : "s"} ${at}).`,
    {
      hint: "Resolve each <<<<<<< … ======= … >>>>>>> block, keeping the text you want and deleting the marker lines, then accept again.",
      details: { field: "file", reason: "conflict_markers" },
    },
  );
}
