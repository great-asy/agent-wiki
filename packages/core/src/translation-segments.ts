/**
 * Bilingual pages (D57, §7.11): a source body split into the paragraphs a
 * translation is aligned to. Pure; shared by the server (validation, carrying a
 * translation forward, composing the translated body), the reader (side by side)
 * and the CLI (splitting a parallel translated file), so all three agree on what
 * "paragraph N" is.
 *
 * A segment is one block of the source: a Markdown paragraph, heading, list
 * item, block quote or table (`translation-markdown.ts`); in HTML, each run of
 * inline content in a block element: a `p`, `li`, `h1`… of inline text, or the
 * text of a `li` or `div` before, between and after its block children
 * (`translation-html.ts`). Its span is that content (without `# `, `- `, `> `
 * or the element's tags), so a translation replaces words and keeps the
 * structure around them. Code (fences and indented code, in list items and
 * quotes too, `<pre>`), front matter, raw HTML blocks and link reference
 * definitions in Markdown, and thematic breaks are `verbatim`: shown as they
 * are in every language, never translated. Putting translations into a body
 * and taking them out of a parallel file is `translation-compose.ts`.
 *
 * This is the reference implementation of the rules in D57; where the two
 * disagree, D57 wins and this is fixed.
 */
import type { PageKind } from "./rendition/types.js";
import { htmlSegments } from "./translation-html.js";
import { markdownSegments } from "./translation-markdown.js";

export type SegmentKind = "text" | "verbatim";

export interface Segment {
  /** Position among the version's segments, from 0. */
  index: number;
  kind: SegmentKind;
  /** UTF-16 offsets in the body of what a translation replaces. */
  start: number;
  end: number;
  /** `normalizeSegmentText` of the span: what freshness compares (D57). */
  text: string;
  /** Prefix a Markdown continuation line carries (list indent, `> `); "" otherwise. */
  indent: string;
  /** Markdown headings: a translation must stay on one line. */
  singleLine: boolean;
  /** 0-based slide (`section.slide`) for slide decks; null otherwise. */
  slide: number | null;
}

/** A segment before it is numbered and its text normalized. */
export type RawSegment = Omit<Segment, "index" | "text">;

/**
 * Characters between which a line break is no space (CSS Text 3, segment break
 * transformation): Han, kana, CJK punctuation and full-width forms. Not
 * Hangul: Korean separates words with spaces.
 */
const WIDE =
  "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u3000-\\u303f\\uff00-\\uffef]";
const WIDE_BREAK = new RegExp(`(?<=${WIDE})[ \\t]*\\r?\\n\\s*(?=${WIDE})`, "gu");

/**
 * What freshness compares (D57, "Segments"): a line break between two CJK
 * characters removed, then whitespace runs collapsed to one space and trimmed.
 * So reflowing a paragraph, Chinese or Japanese too, changes nothing; a space
 * the author typed between CJK characters is kept.
 */
export function normalizeSegmentText(s: string): string {
  return s.replace(WIDE_BREAK, "").replace(/\s+/g, " ").trim();
}

/**
 * A span without its Markdown continuation prefixes (`> ` on a quote's later
 * lines, a list item's content indent): what a translator writes and what
 * freshness compares, so reflowing CJK text inside a quote changes nothing.
 */
export function stripContinuation(span: string, indent: string): string {
  if (!indent) return span;
  const quote = indent.trim();
  const lead = quote ? `[ \\t]{0,3}${quote}[ \\t]?` : `[ \\t]{0,${indent.length}}`;
  return span.replace(new RegExp(`(\\r?\\n)${lead}`, "g"), "$1");
}

/** The paragraphs of a body, in document order. `app` has none (its body is a manifest). */
export function translationSegments(kind: PageKind, body: string): Segment[] {
  if (kind === "app") return [];
  const raw = kind === "md" ? markdownSegments(body) : htmlSegments(body);
  return raw
    .sort((a, b) => a.start - b.start)
    .map((s, index) => ({
      ...s,
      index,
      text: normalizeSegmentText(stripContinuation(body.slice(s.start, s.end), s.indent)),
    }));
}
