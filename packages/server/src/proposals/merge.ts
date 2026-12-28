/**
 * How a proposal's head would merge into the target's live version now
 * (`GET /merge-proposals/:id/compare`, `content?which=merged`, accept): the
 * line-based `merge3` of D15 over the merge base, the live version and the
 * head, plus the title and kind as one-line fields. Nothing here writes.
 *
 * Labels never name the fork: the conflict markers say `target`, `base` and
 * `proposal`, with version numbers only.
 */
import {
  AwikiError,
  type MergeConflict,
  type MergeStatus,
  merge3,
  proposalMarkerLabels,
  splitLines,
  unifiedDiff,
} from "@awiki/core";
import type { BlobStore } from "../blobs/index.js";
import type { VersionsTable } from "../db/schema.js";
import { readRendition } from "../rendition.js";
import type { Ctx } from "../store/context.js";
import { getVersion } from "../store/versions.js";
import { baseOf, type LoadedProposal, type MergeBase } from "./load.js";

export interface MergeSides {
  base: MergeBase;
  live: VersionsTable;
  head: VersionsTable;
}

/** A one-line field three ways: the side that changed, the same change once, else a conflict. */
export function mergeField<T>(base: T, live: T, head: T): { merged: T | null; conflict: boolean } {
  if (live === head || head === base) return { merged: live, conflict: false };
  if (live === base) return { merged: head, conflict: false };
  return { merged: null, conflict: true };
}

export interface MergeOutcome {
  status: MergeStatus;
  /** The merged body; with conflict markers when the body conflicts. */
  text: string;
  conflicts: MergeConflict[];
  title: { merged: string | null; conflict: boolean };
  kind: { merged: VersionsTable["kind"] | null; conflict: boolean };
  texts: { base: string; live: string; head: string };
}

export async function bodyText(blobs: BlobStore, v: VersionsTable): Promise<string> {
  const bytes = await blobs.get(v.body_sha256);
  if (!bytes) {
    throw new AwikiError(
      "unavailable",
      "The body of this version is missing from the blob store.",
      {
        hint: "An operator should check the blob store (`awiki server verify`).",
      },
    );
  }
  return new TextDecoder().decode(bytes);
}

/** The base, the target's live version and the head of a proposal, now. */
export async function mergeSides(ctx: Ctx, loaded: LoadedProposal): Promise<MergeSides> {
  const { row, target } = loaded;
  const [base, live, head] = await Promise.all([
    baseOf(ctx, row),
    target.page.live_version_id ? getVersion(ctx, target.page.live_version_id) : undefined,
    getVersion(ctx, row.head_version_id),
  ]);
  if (!live || !head) throw new AwikiError("internal", "A proposal's version is missing.");
  return { base, live, head };
}

/** Core's `proposalMarkerLabels`, which the reader checks the merge's markers against. */
export const markerLabels = (s: MergeSides, proposalId: string) =>
  proposalMarkerLabels(proposalId, {
    live: s.live.number,
    base: s.base.version.number,
    head: s.head.number,
  });

export async function mergeNow(
  blobs: BlobStore,
  sides: MergeSides,
  proposalId: string,
): Promise<MergeOutcome> {
  const base = sides.base.version;
  const { live, head } = sides;
  const [b, l, h] = await Promise.all([
    bodyText(blobs, base),
    bodyText(blobs, live),
    bodyText(blobs, head),
  ]);
  const body = merge3(b, l, h, { labels: markerLabels(sides, proposalId) });
  const title = mergeField(base.title, live.title, head.title);
  const kind = mergeField(base.kind, live.kind, head.kind);
  let status: MergeStatus;
  if (!body.clean || title.conflict || kind.conflict) status = "conflict";
  else if (body.text === l && title.merged === live.title && kind.merged === live.kind)
    status = "unchanged";
  else if (l === b && live.title === base.title && live.kind === base.kind) status = "fast_forward";
  else status = "clean";
  return {
    status,
    text: body.text,
    conflicts: body.conflicts,
    title,
    kind,
    texts: { base: b, live: l, head: h },
  };
}

const sideJson = (start: number, text: string) => ({
  start,
  lines: splitLines(text).map((line) => line.replace(/\r?\n$/, "")),
});

/** `MergeComparison`. `mode=markdown` diffs the Markdown renditions; the merge is always of the bodies. */
export async function comparisonJson(
  ctx: Ctx,
  blobs: BlobStore,
  proposalId: string,
  sides: MergeSides,
  outcome: MergeOutcome,
  mode: "text" | "markdown",
) {
  const base = sides.base.version;
  const [from, to] =
    mode === "text"
      ? [outcome.texts.base, outcome.texts.head]
      : [
          (await readRendition(ctx, blobs, base)).markdown,
          (await readRendition(ctx, blobs, sides.head)).markdown,
        ];
  return {
    proposal: proposalId,
    mode,
    base: { id: base.id, number: base.number, on: sides.base.on },
    live: { id: sides.live.id, number: sides.live.number },
    head: { id: sides.head.id, number: sides.head.number },
    status: outcome.status,
    changes: unifiedDiff(from, to, {
      fromLabel: `base v${base.number}`,
      toLabel: `head v${sides.head.number}`,
    }),
    conflicts: outcome.conflicts.map((c) => ({
      base: sideJson(c.starts.base, c.base),
      live: sideJson(c.starts.ours, c.ours),
      head: sideJson(c.starts.theirs, c.theirs),
    })),
    title: outcome.title,
  };
}
