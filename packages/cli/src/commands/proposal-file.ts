/**
 * What `awiki proposal` needs about the merged file (D55): its name in the
 * `next` hints, and refusing a `--file` that still has conflict markers.
 */
import { AwikiError, conflictMarkerLines, markerLinesText } from "@awiki/core";

/**
 * The merged file `next` names. Same rule as the server's `merge_conflict`
 * next (`server/src/proposals/accept.ts`): the target's live kind.
 */
export function mergedFile(liveKind: string): string {
  return `merged.${liveKind === "md" ? "md" : "html"}`;
}

/**
 * 1-based conflict marker lines of `text`: core's rule, the same one the
 * reader's "Publish merge" applies, so a body refused here is refused there.
 */
export { conflictMarkerLines };

/** `--file` with conflict markers left in it: exit 2, before the accept is sent. */
export function refuseConflictMarkers(file: string, text: string): void {
  const lines = conflictMarkerLines(text);
  if (lines.length === 0) return;
  throw new AwikiError(
    "invalid_argument",
    `${file} still has conflict markers (${markerLinesText(lines)}).`,
    {
      hint: "Resolve each <<<<<<< … ======= … >>>>>>> block, keeping the text you want and deleting the marker lines, then accept again.",
      details: { field: "file", reason: "conflict_markers" },
    },
  );
}
