/**
 * Bilingual pages: one source body and one aligned translation in a single
 * immutable version (D57, §7.11). The constants, language tags, the
 * translation document a version stores, and freshness. Segmenting a body is
 * `translation-segments.ts`, composing and splitting `translation-compose.ts`,
 * carrying a translation over a source change `translation-align.ts`, and what
 * a publish or a translation update may write `translation-writes.ts`. The
 * schema is migration 0026, the wire shapes are `api/openapi.yaml`, and
 * `test/contract-translations.test.ts` keeps them equal to these.
 */
import type { PageKind } from "./rendition/types.js";
import { composeSegments } from "./translation-compose.js";
import type { Segment } from "./translation-segments.js";

/**
 * Kinds a version can carry a translation for (D57, to confirm). `app` bodies
 * are manifests: what readers see is drawn by scripts, with no paragraphs to
 * align. Anything else is `400 invalid_argument`, `reason: "unsupported_kind"`.
 */
export const TRANSLATABLE_KINDS = ["html", "md", "slides"] as const satisfies readonly PageKind[];
export type TranslatableKind = (typeof TRANSLATABLE_KINDS)[number];
export function isTranslatableKind(kind: string): kind is TranslatableKind {
  return (TRANSLATABLE_KINDS as readonly string[]).includes(kind);
}

/**
 * How a segment's translation stands against the source it is published with:
 * - `current`: translated from exactly this text (`covers` equals it);
 * - `stale`: translated from an earlier text of this paragraph (edited since);
 * - `missing`: not translated;
 * - `ambiguous`: a split, join or regrouping the alignment won't guess at; no
 *   translation, the earlier ones as `previous`;
 * - `verbatim`: code and the like, shown as is in every language.
 */
export const TRANSLATION_STATUSES = [
  "current",
  "stale",
  "missing",
  "ambiguous",
  "verbatim",
] as const;
export type TranslationStatus = (typeof TRANSLATION_STATUSES)[number];

/** Who wrote a translation: a person, or a machine (an agent, a tool). Informational. */
export const TRANSLATION_ORIGINS = ["human", "machine"] as const;
export type TranslationOrigin = (typeof TRANSLATION_ORIGINS)[number];

/**
 * What a version did to the translation, in `provenance.translation.op`:
 * `set` (a whole translation sent with a publish), `update` (some segments,
 * `POST /pages/{id}/translation`), `remove` (`translation: null`, or a switch to
 * a kind that can't have one), `carry` (a publish of the source alone on a
 * bilingual page: the live translation carried over, D57 "Alignment").
 */
export const TRANSLATION_OPS = ["set", "update", "remove", "carry"] as const;
export type TranslationOp = (typeof TRANSLATION_OPS)[number];

/** Limits (D18 style); sizes in bytes below. */
export const MAX_TRANSLATION_SEGMENTS = 5000;
export const MAX_SEGMENT_CHARS = 100_000;
export const TRANSLATION_FORMAT = 1;

/**
 * Size limits (D57, "Sizes", to confirm). The body keeps its own 10 MiB (D18).
 * The stored translation document (canonical JSON, `covers` and `previous`
 * included) has its own 10 MiB, apart from the body's. A publish or update
 * request's JSON may be up to 24 MiB (body, translation and escaping).
 */
export const MAX_TRANSLATION_DOCUMENT_BYTES = 10 * 1024 * 1024;
export const MAX_TRANSLATION_REQUEST_BYTES = 24 * 1024 * 1024;

export interface TranslationEntry {
  /** The translated segment, in the page's own form (inline Markdown or HTML). */
  text: string;
  /** The source text it was translated from (normalized): the source revision it covers. */
  covers: string;
  origin: TranslationOrigin;
}

/** An earlier translation kept on an `ambiguous` segment for an editor to redo. */
export interface PreviousTranslation {
  text: string;
  covers: string;
}

export interface TranslationSlot {
  key: string;
  translation: TranslationEntry | null;
  previous: PreviousTranslation[];
}

/** What a version stores (a blob by sha256, row in `version_translations`). */
export interface TranslationDocument {
  format: typeof TRANSLATION_FORMAT;
  source_lang: string;
  target_lang: string;
  /** The next unused key number. */
  next_key: number;
  /** One per source segment, in order. */
  segments: TranslationSlot[];
}

export function translationStatus(segment: Segment, slot: TranslationSlot): TranslationStatus {
  if (segment.kind === "verbatim") return "verbatim";
  if (!slot.translation) return slot.previous.length > 0 ? "ambiguous" : "missing";
  return slot.translation.covers === segment.text ? "current" : "stale";
}

export type TranslationCounts = Record<TranslationStatus, number> & { segments: number };

export function translationCounts(
  segments: readonly Segment[],
  doc: TranslationDocument,
): TranslationCounts {
  const out: TranslationCounts = {
    segments: segments.length,
    current: 0,
    stale: 0,
    missing: 0,
    ambiguous: 0,
    verbatim: 0,
  };
  segments.forEach((s, i) => {
    const slot = doc.segments[i];
    if (slot) out[translationStatus(s, slot)]++;
  });
  return out;
}

/**
 * The translated body: each current or stale translation in place of its
 * segment, the source kept where there is none (missing, ambiguous, verbatim).
 * What `?lang=<target>` serves for content, rendition, diff, search and KB.
 */
export function composeTranslation(
  body: string,
  segments: readonly Segment[],
  doc: TranslationDocument,
): string {
  return composeSegments(
    body,
    segments,
    doc.segments.map((s) => s.translation?.text ?? null),
  );
}

/** The stored form: fixed key order, no whitespace, so equal documents hash equal (§7.7). */
export function serializeTranslationDocument(doc: TranslationDocument): string {
  return JSON.stringify({
    format: doc.format,
    source_lang: doc.source_lang,
    target_lang: doc.target_lang,
    next_key: doc.next_key,
    segments: doc.segments.map((s) => ({
      key: s.key,
      translation: s.translation && {
        text: s.translation.text,
        covers: s.translation.covers,
        origin: s.translation.origin,
      },
      previous: s.previous.map((p) => ({ text: p.text, covers: p.covers })),
    })),
  });
}

const utf8 = (s: string) => new TextEncoder().encode(s).length;

/**
 * A carried document (D57, "Sizes") over the document limit. Carrying copies a
 * run's old translations onto each segment of an ambiguous run, so it can make
 * a document larger than the one it came from. Its `previous` lists are
 * dropped, from the last segment back, until it fits (those segments become
 * `missing`; the earlier version keeps them). Entries are never dropped: when it
 * still doesn't fit, the result is null and the publish is `413
 * payload_too_large` (`details.reason: "translation"`).
 */
export function fitTranslationDocument(
  doc: TranslationDocument,
  limit = MAX_TRANSLATION_DOCUMENT_BYTES,
): { doc: TranslationDocument; dropped: string[] } | null {
  let size = utf8(serializeTranslationDocument(doc));
  const segments = doc.segments.slice();
  const dropped: string[] = [];
  for (let i = segments.length - 1; i >= 0 && size > limit; i--) {
    const s = segments[i] as TranslationSlot;
    if (!s.previous.length) continue;
    const kept = utf8(JSON.stringify(s.previous.map((p) => ({ text: p.text, covers: p.covers }))));
    size -= kept - 2; // `[…]` becomes `[]`
    segments[i] = { ...s, previous: [] };
    dropped.push(s.key);
  }
  if (size > limit) return null;
  return { doc: dropped.length ? { ...doc, segments } : doc, dropped: dropped.reverse() };
}

/**
 * New `409 conflict` reasons (`docs/errors.md`): a named segment's source is no
 * longer what its writer translated; the version has no translation to read or
 * update. `stale_base` is reused for a translation update on an old base.
 */
export const TRANSLATION_CONFLICT_REASONS = ["source_changed", "no_translation"] as const;
