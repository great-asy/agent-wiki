/**
 * From a quote to a source span, and back again on a newer version (D56,
 * §11.8). One set of rules for the server (creating, comparing, accepting),
 * the reader (saying before sending that a selection can't be suggested on)
 * and the CLI, so they agree:
 *
 * 1. **Match.** The quote, whitespace runs collapsed and trimmed, is looked
 *    for in the page's text. Markdown is tried first as its source (the reader
 *    shows Markdown pages as source today), then as the text a renderer shows:
 *    markers of emphasis, code spans and links left out, entities decoded.
 *    HTML is matched as its text: tags left out, entities decoded. Never fuzzy.
 * 2. **One place.** Matches rule 3 refuses are dropped first (if every
 *    Markdown source match is refused, the rendered text is tried). The rest
 *    are narrowed by the anchor's prefix and suffix (their last and first 8
 *    characters, as §11.3); more than one left is `quote_ambiguous`; none,
 *    `quote_crosses_markup` when the text was found but only where rule 3
 *    refuses it, else `quote_not_in_source`.
 * 3. **A span of text.** The match's source range is widened over inline
 *    elements the quote covers whole (`**p99** latency` → the bold markers go
 *    with it). It must then hold text of one block only, and no atom (image,
 *    line break, comment, raw HTML, script), and cut no element: a quote that
 *    covers part of an element's text and text outside it, or part of its
 *    markup (a link's address, half a `**`), is `quote_crosses_markup`.
 */
import type { TextAnchor } from "./anchors.js";
import { LineTable, splitLines } from "./diff/lines.js";
import { diffSequences } from "./diff/sequence.js";
import type { Span } from "./find-text.js";
import type { PageKind } from "./rendition/types.js";
import { htmlText, type SourceText } from "./suggestion-text.js";
import { markdownText } from "./suggestion-text-md.js";

export type Quote = TextAnchor["quote"];
export type LocateRefusal = "quote_not_in_source" | "quote_ambiguous" | "quote_crosses_markup";

/** The text of a body of `kind` (html, md, slides), optionally one slide's. */
export function sourceText(kind: PageKind, body: string, slide: number | null = null): SourceText {
  return kind === "md" ? markdownText(body) : htmlText(body, kind === "slides" ? slide : null);
}

/** Markdown versus HTML (`html` and `slides` share their source form). */
export const sameSourceForm = (a: PageKind, b: PageKind) => (a === "md") === (b === "md");

const CONTEXT = 8;
/** At most this many places are reported for an ambiguous quote. */
export const MAX_MATCHES = 20;

function collapse(text: string): { text: string; from: number[] } {
  const parts: string[] = [];
  const from: number[] = [];
  let space = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    const ws = /\s/.test(ch);
    if (ws && space) continue;
    space = ws;
    parts.push(ws ? " " : ch);
    from.push(i);
  }
  return { text: parts.join(""), from };
}
const squash = (s: string) => collapse(s).text;

/** The quote as matched: whitespace runs collapsed, trimmed (rule 1). */
export const normalizedQuote = (exact: string) => squash(exact).trim();

/** Where the quote is in `hay` (indexes of `hay`), not narrowed yet. */
function hitsIn(hay: string, quote: Quote): Span[] {
  const needle = normalizedQuote(quote.exact);
  if (!needle) return [];
  const c = collapse(hay);
  const hits: Span[] = [];
  for (
    let i = c.text.indexOf(needle);
    i >= 0 && hits.length < 1000;
    i = c.text.indexOf(needle, i + 1)
  )
    hits.push({ start: c.from[i] as number, end: (c.from[i + needle.length - 1] as number) + 1 });
  return hits;
}

/** Hits (indexes of `hay`) narrowed by the quote's prefix and suffix (rule 2). */
function narrow<T extends { hit: Span }>(hay: string, quote: Quote, hits: T[]): T[] {
  if (hits.length < 2) return hits;
  const before = squash(quote.prefix ?? "")
    .trimEnd()
    .slice(-CONTEXT);
  const after = squash(quote.suffix ?? "")
    .trimStart()
    .slice(0, CONTEXT);
  const score = (h: Span) =>
    (before &&
    squash(hay.slice(Math.max(0, h.start - 4 * CONTEXT), h.start))
      .trimEnd()
      .endsWith(before)
      ? 1
      : 0) +
    (after &&
    squash(hay.slice(h.end, h.end + 4 * CONTEXT))
      .trimStart()
      .startsWith(after)
      ? 1
      : 0);
  const scores = hits.map((h) => score(h.hit));
  const best = Math.max(...scores);
  return best === 0 ? hits : hits.filter((_, n) => scores[n] === best);
}

/** The span widened over inline elements the quote covers whole. */
function widen(t: SourceText, s: Span): Span {
  let { start, end } = s;
  for (let changed = true; changed; ) {
    changed = false;
    for (const el of t.inline) {
      if (el.end <= start || el.start >= end) continue;
      if (el.start >= start && el.end <= end) continue;
      if (start >= el.inner.start && end <= el.inner.end) continue;
      if (start <= el.inner.start && end >= el.inner.end) {
        start = Math.min(start, el.start);
        end = Math.max(end, el.end);
        changed = true;
      }
    }
  }
  return { start, end };
}

/**
 * Why a source span can't be replaced by a suggestion, or null when it can:
 * text of one block, every other character inside markup of an element it
 * covers whole, no atom, no element cut (rule 3 above). Used on the span a
 * quote was found at and on a span an editor confirms as the new target.
 */
export function spanRefusal(t: SourceText, s: Span): "quote_crosses_markup" | null {
  const bad = "quote_crosses_markup";
  if (!(s.start < s.end)) return bad;
  if (t.atoms.some((a) => a.start < s.end && a.end > s.start)) return bad;
  const covered: Span[] = [];
  const blocks = new Set<number>();
  for (let u = 0; u < t.from.length; u++) {
    const from = t.from[u] as number;
    const to = t.to[u] as number;
    if (!(to > s.start && from < s.end)) continue;
    if (from < s.start || to > s.end || (t.block[u] as number) < 0) return bad;
    blocks.add(t.block[u] as number);
    covered.push({ start: from, end: to });
  }
  if (blocks.size !== 1) return bad;
  for (const el of t.inline) {
    if (el.end <= s.start || el.start >= s.end) continue;
    if (el.start >= s.start && el.end <= s.end) {
      covered.push({ start: el.start, end: el.end });
      continue;
    }
    if (s.start >= el.inner.start && s.end <= el.inner.end) continue;
    return bad;
  }
  covered.sort((a, b) => a.start - b.start);
  let at = s.start;
  for (const c of covered) {
    if (c.start > at) return bad;
    at = Math.max(at, c.end);
  }
  return at >= s.end ? null : bad;
}

export interface QuoteMatches {
  /** The places that pass rule 3 (widened source spans), narrowed by prefix and suffix. */
  spans: Span[];
  /** How many places the text was found at but rule 3 refused (0 when `spans` isn't empty). */
  refused: number;
}

/**
 * Every place the quote may be. Places rule 3 refuses are dropped **before**
 * prefix and suffix narrow the rest, so a quote that is also in a link's
 * address or a code block is not ambiguous because of it. Markdown: the
 * source is tried first; if none of its places passes rule 3, the rendered
 * text is tried. Used alike to create (`locateQuote`) and to re-find
 * (`suggestionTarget`).
 */
export function findQuote(t: SourceText, kind: PageKind, body: string, quote: Quote): QuoteMatches {
  let refused = 0;
  const pass = (hay: string, hits: Span[], toSource: (h: Span) => Span): Span[] => {
    const ok: { hit: Span; span: Span }[] = [];
    for (const hit of hits) {
      const span = widen(t, toSource(hit));
      if (spanRefusal(t, span)) refused++;
      else ok.push({ hit, span });
    }
    const seen = new Set<string>();
    return narrow(hay, quote, ok)
      .map((o) => o.span)
      .filter((s) => !seen.has(`${s.start}:${s.end}`) && seen.add(`${s.start}:${s.end}`));
  };
  if (kind === "md") {
    const raw = pass(body, hitsIn(body, quote), (h) => h);
    if (raw.length) return { spans: raw, refused: 0 };
  }
  const shown = pass(t.text, hitsIn(t.text, quote), (h) => ({
    start: t.from[h.start] as number,
    end: t.to[h.end - 1] as number,
  }));
  return { spans: shown, refused: shown.length ? 0 : refused };
}

export type LocateResult = { span: Span } | { refusal: LocateRefusal; count: number };

/** Where a new suggestion's quote is in its original version (rules 1–3), or why not. */
export function locateQuote(
  kind: PageKind,
  body: string,
  quote: Quote,
  slide: number | null = null,
): LocateResult {
  const { spans, refused } = findQuote(sourceText(kind, body, slide), kind, body, quote);
  if (spans.length === 1) return { span: spans[0] as Span };
  if (spans.length > 1) return { refusal: "quote_ambiguous", count: spans.length };
  if (refused > 0) return { refusal: "quote_crosses_markup", count: refused };
  return { refusal: "quote_not_in_source", count: 0 };
}

/**
 * Where a suggestion's target is on a newer version (#220), worked out from
 * the original version's body and span, the live body and the quote:
 *
 * - `unchanged`: the lines the span is on are untouched (the same line diff
 *   `merge3` uses) and the span there still passes rule 3 on the live body
 *   (a fence, comment or `<script>` opened above can make it code); `matches`
 *   is the span there. Untouched lines that fail rule 3 are located as below.
 * - `moved`: those lines changed, and the quote is found once elsewhere, in a
 *   block whose text is the same as the original block's.
 * - `changed`: the quote is found once, in a block that was edited; or it is
 *   not found but the lines it was on were replaced by others (`region`, so a
 *   reviewer can select the new words there).
 * - `ambiguous`: the quote is found several times (`matches`, at most 20).
 * - `missing`: not found, and its lines were deleted.
 *
 * Every span in `matches` passes `spanRefusal` on the live body. None of
 * these is ever applied by itself: an editor confirms a target (`accept` with
 * `target`, checked by `confirmTarget` in `suggestion-apply.ts`).
 */
export type SuggestionTargetStatus = "unchanged" | "moved" | "changed" | "ambiguous" | "missing";
export const SUGGESTION_TARGET_STATUSES: readonly SuggestionTargetStatus[] = [
  "unchanged",
  "moved",
  "changed",
  "ambiguous",
  "missing",
];

export interface SuggestionTarget {
  status: SuggestionTargetStatus;
  /** Valid spans in the live body (rule 3 holds for each). */
  matches: Span[];
  /** `changed` without a match: the live lines that took the place of the original ones. */
  region: Span | null;
}

export function suggestionTarget(input: {
  originalKind: PageKind;
  original: string;
  span: Span;
  liveKind: PageKind;
  live: string;
  quote: Quote;
}): SuggestionTarget {
  const { original, span, live } = input;
  const a = splitLines(original);
  const b = splitLines(live);
  const table = new LineTable();
  const chunks = diffSequences(table.intern(a), table.intern(b));
  const offsets = (lines: string[]) => {
    const out = [0];
    for (const l of lines) out.push((out.at(-1) as number) + l.length);
    return out;
  };
  const ao = offsets(a);
  const bo = offsets(b);
  const lineOf = (at: number) => {
    let n = 0;
    while (n + 1 < ao.length && (ao[n + 1] as number) <= at) n++;
    return n;
  };
  const first = lineOf(span.start);
  const last = lineOf(span.end - 1);
  const t = sourceText(input.liveKind, live);
  const eq = chunks.find((c) => c.equal && c.aStart <= first && c.aEnd > last);
  if (eq) {
    const shift = (bo[eq.bStart + (first - eq.aStart)] as number) - (ao[first] as number);
    const there = { start: span.start + shift, end: span.end + shift };
    // Untouched lines are still text only if nothing above made them code, a
    // comment, a script or raw HTML (a fence or `<!--` opened before them):
    // rule 3 on the live body, as for every other match.
    if (!spanRefusal(t, there)) return { status: "unchanged", matches: [there], region: null };
  }
  const found = findQuote(t, input.liveKind, live, input.quote).spans;
  if (found.length > 1)
    return { status: "ambiguous", matches: found.slice(0, MAX_MATCHES), region: null };
  if (found.length === 1) {
    const at = found[0] as Span;
    const was = blockText(sourceText(input.originalKind, original), span);
    const now = blockText(t, at);
    return {
      status: was !== null && was === now ? "moved" : "changed",
      matches: [at],
      region: null,
    };
  }
  // Not found: what took the place of the original lines, if anything.
  let from = -1;
  let to = -1;
  for (const c of chunks) {
    if (c.equal || c.aEnd <= first || c.aStart > last) continue;
    if (c.bEnd > c.bStart) {
      from = from < 0 ? c.bStart : Math.min(from, c.bStart);
      to = Math.max(to, c.bEnd);
    }
  }
  if (from >= 0)
    return {
      status: "changed",
      matches: [],
      region: { start: bo[from] as number, end: bo[to] as number },
    };
  return { status: "missing", matches: [], region: null };
}

/** The collapsed text of the block the span's first text unit is in. */
function blockText(t: SourceText, s: Span): string | null {
  const u = t.from.findIndex((f, i) => f >= s.start && (t.block[i] as number) >= 0);
  if (u < 0 || (t.from[u] as number) >= s.end) return null;
  const id = t.block[u];
  let out = "";
  for (let i = 0; i < t.block.length; i++) if (t.block[i] === id) out += t.text[i];
  return squash(out).trim();
}
