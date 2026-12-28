/**
 * Bilingual pages (D57, "Publishing" and "Updating"): what a publish with a
 * whole translation, and a translation update of some paragraphs, may write.
 * Pure; the server runs these inside the publish transaction (§7.11).
 * Reference implementation of D57.
 */
import { assetRefs } from "./assets.js";
import { canonicalLang } from "./lang-tags.js";
import type { PageKind } from "./rendition/types.js";
import { carryTranslation } from "./translation-align.js";
import { structureBreak } from "./translation-compose.js";
import { normalizeSegmentText, type Segment, translationSegments } from "./translation-segments.js";
import {
  isTranslatableKind,
  MAX_SEGMENT_CHARS,
  MAX_TRANSLATION_SEGMENTS,
  type PreviousTranslation,
  TRANSLATION_FORMAT,
  type TranslationDocument,
  type TranslationOrigin,
  type TranslationSlot,
  type TranslationStatus,
  translationStatus,
} from "./translations.js";

/**
 * `400 invalid_argument` reasons for a translation (`docs/errors.md`). The
 * first eleven come from `buildTranslation` and `applyTranslationUpdate`;
 * `unknown_lang` is for an anchor whose `lang` isn't its version's
 * translation, and a `diff ?lang=` side without it (D57, "Reading").
 */
export const TRANSLATION_REFUSALS = [
  "unsupported_kind",
  "invalid_lang",
  "same_lang",
  "segment_count",
  "too_many_segments",
  "verbatim_segment",
  "empty_text",
  "text_too_long",
  "segment_structure",
  "unknown_segment",
  "duplicate_segment",
  "unknown_lang",
] as const;
export type TranslationRefusalReason = (typeof TRANSLATION_REFUSALS)[number];

export interface TranslationRefusal {
  reason: TranslationRefusalReason;
  /** `translation.source_lang`, `translation.segments`, `segments`, … */
  field: string;
  /** Segment indexes (publish) or keys (update) concerned, at most 50. */
  at?: (number | string)[];
  expected?: number;
  got?: number;
}

/** One segment of `TranslationInput`, by position. */
export interface TranslationInputSegment {
  text: string | null;
  /** Default: the segment's text as published now (it is a translation of this source). */
  covers?: string;
  origin?: TranslationOrigin;
  previous?: PreviousTranslation[];
}

/** A whole translation sent with a publish, one entry per source segment, by position. */
export interface TranslationInput {
  source_lang: string;
  target_lang: string;
  segments: TranslationInputSegment[];
}

export type Built =
  | { ok: true; doc: TranslationDocument; segments: Segment[] }
  | { ok: false; refusal: TranslationRefusal };

const refuse = (r: TranslationRefusal): { ok: false; refusal: TranslationRefusal } => ({
  ok: false,
  refusal: r.at ? { ...r, at: r.at.slice(0, 50) } : r,
});

function textRefusal(text: string | null, field: string, at: number | string) {
  if (text === null) return null;
  if (!/\S/.test(text)) return refuse({ reason: "empty_text", field, at: [at] });
  if (text.length > MAX_SEGMENT_CHARS) return refuse({ reason: "text_too_long", field, at: [at] });
  return null;
}

/**
 * The document a publish with `translation` stores (D57, "Publishing"). Keys
 * come from `base` (the live version's source and document) by the alignment
 * rule, so publishing back what `GET …/translation?format=document` gave for an
 * unchanged body is `unchanged` (§7.7); without a base they are `s1`…`sN`.
 */
export function buildTranslation(
  kind: PageKind,
  body: string,
  input: TranslationInput,
  defaultOrigin: TranslationOrigin,
  base?: { segments: readonly Segment[]; doc: TranslationDocument },
): Built {
  if (!isTranslatableKind(kind)) return refuse({ reason: "unsupported_kind", field: "kind" });
  const source = canonicalLang(input.source_lang);
  if (!source) return refuse({ reason: "invalid_lang", field: "translation.source_lang" });
  const target = canonicalLang(input.target_lang);
  if (!target) return refuse({ reason: "invalid_lang", field: "translation.target_lang" });
  if (source === target) return refuse({ reason: "same_lang", field: "translation.target_lang" });
  const segments = translationSegments(kind, body);
  const field = "translation.segments";
  if (segments.length > MAX_TRANSLATION_SEGMENTS)
    return refuse({
      reason: "too_many_segments",
      field,
      expected: MAX_TRANSLATION_SEGMENTS,
      got: segments.length,
    });
  if (input.segments.length !== segments.length)
    return refuse({
      reason: "segment_count",
      field,
      expected: segments.length,
      got: input.segments.length,
    });
  const verbatim: number[] = [];
  for (const [i, s] of input.segments.entries()) {
    if ((segments[i] as Segment).kind === "verbatim" && (s.text !== null || s.previous?.length))
      verbatim.push(i);
    const bad = textRefusal(s.text, field, i);
    if (bad) return bad;
  }
  if (verbatim.length) return refuse({ reason: "verbatim_segment", field, at: verbatim });
  const texts = input.segments.map((s) => s.text);
  const broken = structureBreak(kind, body, segments, texts);
  if (broken !== null) return refuse({ reason: "segment_structure", field, at: [broken] });

  const keyed = base
    ? carryTranslation(base.segments, base.doc, segments).doc
    : {
        next_key: segments.length + 1,
        segments: segments.map((_, i) => ({ key: `s${i + 1}` })),
      };
  const doc: TranslationDocument = {
    format: TRANSLATION_FORMAT,
    source_lang: source,
    target_lang: target,
    next_key: keyed.next_key,
    segments: segments.map((seg, i) => {
      const s = input.segments[i] as TranslationInputSegment;
      return {
        key: (keyed.segments[i] as { key: string }).key,
        translation:
          s.text === null
            ? null
            : {
                text: s.text,
                covers: s.covers === undefined ? seg.text : normalizeSegmentText(s.covers),
                origin: s.origin ?? defaultOrigin,
              },
        previous: s.text === null ? (s.previous ?? []).slice(0, 20) : [],
      };
    }),
  };
  return { ok: true, doc, segments };
}

/**
 * The assets a version's translation names (D57, "Assets"; D44): those in its
 * entries' texts, current and stale, since the translated body shows them.
 * `previous` texts aren't shown as page content, so they name none. The server
 * links the union of these and the body's `assetRefs` into `version_assets`,
 * and returns the ones it can't link in `missing_assets`.
 */
export function translationAssetRefs(doc: TranslationDocument): string[] {
  return assetRefs(doc.segments.map((s) => s.translation?.text ?? "").join("\n"));
}

/** The document as `TranslationInput`, positional and without keys: `?format=document`. */
export function translationInput(doc: TranslationDocument): TranslationInput {
  return {
    source_lang: doc.source_lang,
    target_lang: doc.target_lang,
    segments: doc.segments.map((s) =>
      s.translation
        ? { text: s.translation.text, covers: s.translation.covers, origin: s.translation.origin }
        : s.previous.length
          ? { text: null, previous: s.previous }
          : { text: null },
    ),
  };
}

// ── updating some segments ──

export interface SegmentUpdate {
  key: string;
  /** The source text the writer translated, as `GET …/translation` showed it. */
  expect_source: string;
  /** The new translation, or null to clear it (the segment becomes `missing`). */
  text: string | null;
  origin?: TranslationOrigin;
}

export type Updated =
  | { ok: true; doc: TranslationDocument; changed: string[] }
  | { ok: false; refusal: TranslationRefusal }
  | {
      ok: false;
      conflict: {
        reason: "source_changed";
        segments: { key: string; status: TranslationStatus }[];
      };
    };

/**
 * `POST /pages/{id}/translation` on the live version (D57, "Updating"): only
 * the named segments change, each only if its source is still the text the
 * writer translated (`expect_source`, normalized); all or nothing. A named
 * segment whose source moved on is a `409 source_changed` naming its key and
 * status, never its text. Unnamed segments keep their entry exactly, `human`
 * ones included.
 */
export function applyTranslationUpdate(
  kind: PageKind,
  body: string,
  doc: TranslationDocument,
  updates: readonly SegmentUpdate[],
  defaultOrigin: TranslationOrigin,
): Updated {
  const field = "segments";
  const segments = translationSegments(kind, body);
  const byKey = new Map(doc.segments.map((s, i) => [s.key, i]));
  const seen = new Set<string>();
  const dup: string[] = [];
  const unknown: string[] = [];
  const verbatim: string[] = [];
  for (const u of updates) {
    if (seen.has(u.key)) dup.push(u.key);
    seen.add(u.key);
    const i = byKey.get(u.key);
    if (i === undefined) unknown.push(u.key);
    else if ((segments[i] as Segment).kind === "verbatim") verbatim.push(u.key);
    const bad = textRefusal(u.text, field, u.key);
    if (bad) return bad;
  }
  if (dup.length) return refuse({ reason: "duplicate_segment", field, at: dup });
  if (unknown.length) return refuse({ reason: "unknown_segment", field, at: unknown });
  if (verbatim.length) return refuse({ reason: "verbatim_segment", field, at: verbatim });

  const moved = updates
    .map((u) => ({ u, i: byKey.get(u.key) as number }))
    .filter(({ u, i }) => normalizeSegmentText(u.expect_source) !== (segments[i] as Segment).text)
    .map(({ u, i }) => ({
      key: u.key,
      status: translationStatus(segments[i] as Segment, doc.segments[i] as TranslationSlot),
    }));
  if (moved.length) return { ok: false, conflict: { reason: "source_changed", segments: moved } };

  const next = doc.segments.map((s) => ({ ...s }));
  const changed: string[] = [];
  for (const u of updates) {
    const i = byKey.get(u.key) as number;
    const seg = segments[i] as Segment;
    const before = next[i] as TranslationSlot;
    const after: TranslationSlot = {
      key: u.key,
      translation:
        u.text === null
          ? null
          : { text: u.text, covers: seg.text, origin: u.origin ?? defaultOrigin },
      previous: [],
    };
    if (JSON.stringify(before) !== JSON.stringify(after)) changed.push(u.key);
    next[i] = after;
  }
  const broken = structureBreak(
    kind,
    body,
    segments,
    next.map((s) => s.translation?.text ?? null),
  );
  if (broken !== null)
    return refuse({ reason: "segment_structure", field, at: [(next[broken] ?? { key: "" }).key] });
  return { ok: true, doc: { ...doc, segments: next }, changed };
}
