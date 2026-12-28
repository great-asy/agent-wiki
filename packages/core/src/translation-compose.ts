/**
 * Bilingual pages (D57): putting translations into a source body, and taking
 * them out of a translated file written in parallel. Pure; shared by the server
 * (`?lang=` content, rendition, search, KB; the `segment_structure` check) and
 * the CLI (`--translation <file>`). Reference implementation of D57.
 */
import type { PageKind } from "./rendition/types.js";
import { normalizeSegmentText, type Segment, translationSegments } from "./translation-segments.js";

/**
 * The body with each segment that has a text replaced by it (later segments
 * first, so offsets hold). `texts[i]` is segment i's translation, or null to
 * keep the source (missing, ambiguous, verbatim). Markdown continuation lines
 * get the segment's prefix back, and a heading stays on one line.
 */
export function composeSegments(
  body: string,
  segments: readonly Segment[],
  texts: readonly (string | null)[],
): string {
  let out = body;
  for (let i = segments.length - 1; i >= 0; i--) {
    const s = segments[i] as Segment;
    const t = texts[i];
    if (t === null || t === undefined || s.kind === "verbatim") continue;
    const placed = s.singleLine
      ? t.replace(/\s*\r?\n\s*/g, " ")
      : s.indent
        ? t.replace(/\r?\n/g, `\n${s.indent}`)
        : t;
    out = out.slice(0, s.start) + placed + out.slice(s.end);
  }
  return out;
}

/** A segment as a translator writes it: the span, without Markdown continuation prefixes. */
export function segmentSource(body: string, s: Segment): string {
  const span = body.slice(s.start, s.end);
  if (!s.indent) return span;
  const quote = s.indent.trim();
  const lead = quote ? `[ \\t]{0,3}${quote}[ \\t]?` : `[ \\t]{0,${s.indent.length}}`;
  return span.replace(new RegExp(`(\\r?\\n)${lead}`, "g"), "$1");
}

export type SplitResult =
  | { ok: true; texts: (string | null)[] }
  | {
      ok: false;
      /**
       * `segment_count`: the files have different numbers of blocks;
       * `segment_structure`: block `index` is code in one and text in the other;
       * `verbatim_segment`: code block `index` differs (code is never translated,
       * so a translated file must carry the source's code as it is).
       */
      reason: "segment_count" | "segment_structure" | "verbatim_segment";
      expected: number;
      got: number;
      index: number | null;
    };

const sameCode = (a: string, b: string) => a.replace(/\r\n/g, "\n") === b.replace(/\r\n/g, "\n");

/**
 * A translated file written in parallel with the source (same blocks in the
 * same order) as one text per source segment (null for verbatim ones): the
 * CLI's `--translation <file>`, refused locally with the same reasons the
 * server uses (`invalid_argument`). Code in the translated file must be the
 * source's code, byte for byte but for line endings: a changed code block is
 * refused, never silently dropped.
 */
export function splitParallel(kind: PageKind, source: string, translated: string): SplitResult {
  const a = translationSegments(kind, source);
  const b = translationSegments(kind, translated);
  const fail = (
    reason: "segment_count" | "segment_structure" | "verbatim_segment",
    index: number | null,
  ) => ({ ok: false, reason, expected: a.length, got: b.length, index }) as const;
  const kinds = a.findIndex((s, i) => b[i] !== undefined && (b[i] as Segment).kind !== s.kind);
  if (kinds >= 0) return fail("segment_structure", kinds);
  if (a.length !== b.length) return fail("segment_count", null);
  const code = a.findIndex(
    (s, i) =>
      s.kind === "verbatim" &&
      !sameCode(
        source.slice(s.start, s.end),
        translated.slice((b[i] as Segment).start, (b[i] as Segment).end),
      ),
  );
  if (code >= 0) return fail("verbatim_segment", code);
  return {
    ok: true,
    texts: b.map((s) => (s.kind === "verbatim" ? null : segmentSource(translated, s))),
  };
}

/**
 * Whether placing `texts` keeps the source's segment structure: the composed
 * body splits into as many segments, of the same kinds, each holding the text
 * placed there. A translation that adds or removes a block (a blank line in a
 * Markdown paragraph, a `<p>` inside a `<p>`) couldn't be aligned again, so it
 * is refused (`segment_structure`, D57). Returns the index of the first
 * segment whose translation breaks it, or null when it holds.
 */
export function structureBreak(
  kind: PageKind,
  body: string,
  segments: readonly Segment[],
  texts: readonly (string | null)[],
): number | null {
  const out = composeSegments(body, segments, texts);
  const composed = translationSegments(kind, out);
  for (let i = 0; i < segments.length; i++) {
    const want = segments[i] as Segment;
    const got = composed[i];
    if (!got || got.kind !== want.kind) return i;
    // Same kinds so far; a segment whose text isn't what was placed there was cut or joined.
    const placed = texts[i] ?? segmentSource(body, want);
    const t = want.singleLine ? placed.replace(/\s*\r?\n\s*/g, " ") : placed;
    if (normalizeSegmentText(segmentSource(out, got)) !== normalizeSegmentText(t)) return i;
  }
  return composed.length === segments.length ? null : segments.length;
}
