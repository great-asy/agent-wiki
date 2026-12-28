/**
 * What `awiki proposal` needs about the merged file (D55): its name in the
 * `next` hints, and refusing a `--file` that still has this merge's conflict
 * markers.
 */
import { AwikiError, conflictMarkerLines, markerLinesText, proposalMarkerLines } from "@awiki/core";

/**
 * The merged file `next` names. Same rule as the server's `merge_conflict`
 * next (`server/src/proposals/accept.ts`): the target's live kind.
 */
export function mergedFile(liveKind: string): string {
  return `merged.${liveKind === "md" ? "md" : "html"}`;
}

/** Core's marker rules; `proposalMarkerLines` is the one the reader's "Publish merge" applies. */
export { conflictMarkerLines, proposalMarkerLines };

/**
 * `--file` with marker lines of a merge of `proposal` left in it (the shape
 * `pull --merged` writes, any version numbers, so a file pulled before live
 * moved on is caught too): exit 2, before the accept is sent. Marker-like
 * lines the page has of its own are text.
 */
export function refuseConflictMarkers(file: string, text: string, proposal: string): void {
  const lines = proposalMarkerLines(text, proposal);
  if (lines.length === 0) return;
  throw new AwikiError(
    "invalid_argument",
    `${file} still has conflict markers (${markerLinesText(lines)}).`,
    {
      hint: "Resolve each <<<<<<< … ||||||| … ======= … >>>>>>> block, keeping the text you want and deleting the marker lines, then accept again.",
      details: { field: "file", reason: "conflict_markers" },
    },
  );
}
