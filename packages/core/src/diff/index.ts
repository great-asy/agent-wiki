export { splitLines } from "./lines.js";
export {
  conflictMarkerLines,
  type MarkerLabels,
  markerLinesText,
  proposalMarkerLabels,
  proposalMarkerLines,
} from "./markers.js";
export { type Merge3Options, type Merge3Result, type MergeConflict, merge3 } from "./merge3.js";
export {
  type ConflictLines,
  type ConflictPick,
  conflictCount,
  type MergePart,
  pickText,
  resolveMerge,
  type SplitOptions,
  splitMerge,
} from "./regions.js";
export type { DiffChunk } from "./sequence.js";
export { diffLines, type LineDiff, type UnifiedDiffOptions, unifiedDiff } from "./unified.js";
