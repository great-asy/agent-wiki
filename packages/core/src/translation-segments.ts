/**
 * Bilingual pages (D57, §7.11): a source body split into the paragraphs a
 * translation is aligned to. Pure; shared by the server (validation, carrying a
 * translation forward, composing the translated body), the reader (side by side)
 * and the CLI (splitting a parallel translated file), so all three agree on what
 * "paragraph N" is.
 *
 * A segment is one block of the source: a Markdown paragraph, heading, list
 * item, block quote or table; an HTML block element that holds text and no other
 * block (`p`, `li`, `h1`…, a `div` of inline text). Its span is the block's
 * content (without `# `, `- `, `> ` or the element's tags), so a translation
 * replaces words and keeps the structure around them. Code (fences, indented
 * code, `<pre>`), front matter, raw HTML blocks in Markdown and thematic breaks
 * are `verbatim`: shown as they are in every language, never translated.
 * Putting translations into a body and taking them out of a parallel file is
 * `translation-compose.ts`.
 *
 * This is the reference implementation of the rules in D57; where the two
 * disagree, D57 wins and this is fixed.
 */
import { Parser } from "htmlparser2";
import type { PageKind } from "./rendition/types.js";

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

/** Whitespace runs collapsed to one space and trimmed: reflowing a paragraph changes nothing. */
export function normalizeSegmentText(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** The paragraphs of a body, in document order. `app` has none (its body is a manifest). */
export function translationSegments(kind: PageKind, body: string): Segment[] {
  if (kind === "app") return [];
  const raw = kind === "md" ? markdownSegments(body) : htmlSegments(body);
  return raw
    .sort((a, b) => a.start - b.start)
    .map((s, index) => ({ ...s, index, text: normalizeSegmentText(body.slice(s.start, s.end)) }));
}

type Raw = Omit<Segment, "index" | "text">;

const raw = (
  kind: SegmentKind,
  start: number,
  end: number,
  indent = "",
  singleLine = false,
  slide: number | null = null,
): Raw => ({ kind, start, end, indent, singleLine, slide });

// ── Markdown ──

interface Line {
  start: number;
  /** Excludes the line break (and a `\r` before it). */
  end: number;
  text: string;
}

function linesOf(body: string): Line[] {
  const out: Line[] = [];
  let at = 0;
  for (;;) {
    const nl = body.indexOf("\n", at);
    const stop = nl < 0 ? body.length : nl;
    const end = stop > at && body[stop - 1] === "\r" ? stop - 1 : stop;
    out.push({ start: at, end, text: body.slice(at, end) });
    if (nl < 0) return out;
    at = nl + 1;
  }
}

const BLANK = /^\s*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const SETEXT = /^ {0,3}(?:=+|-+)[ \t]*$/;
const ATX = /^ {0,3}#{1,6}(?:[ \t]+|$)/;
const ATX_CLOSE = /[ \t]+#+[ \t]*$/;
const LIST = /^(\s*)(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/;
const QUOTE = /^ {0,3}> ?/;
const TABLE = /^\s*\|/;
const HTML_BLOCK = /^ {0,3}<(?:!--|\/?[A-Za-z])/;
const INDENTED = /^(?: {4}|\t)/;

type Block = Raw & { type: "para" | "list" | "quote" };

function markdownSegments(body: string): Raw[] {
  const lines = linesOf(body);
  const out: Raw[] = [];
  // Mutable state in an object: TypeScript doesn't follow assignments made in `close()`.
  const st: { open: Block | null; afterList: boolean } = { open: null, afterList: false };
  const close = () => {
    const o = st.open;
    if (o) {
      out.push(raw(o.kind, o.start, o.end, o.indent));
      st.afterList = o.type === "list";
    }
    st.open = null;
  };
  const at = (n: number) => lines[n] as Line;
  const verbatim = (from: number, to: number) => {
    close();
    out.push(raw("verbatim", at(from).start, at(to).end));
    st.afterList = false;
  };

  let i = 0;
  // Front matter: `---` on the first line, up to the next `---` or `...`.
  if (lines[0]?.text === "---") {
    const endAt = lines.findIndex((l, n) => n > 0 && (l.text === "---" || l.text === "..."));
    if (endAt > 0) {
      verbatim(0, endAt);
      i = endAt + 1;
    }
  }
  for (; i < lines.length; i++) {
    const line = at(i);
    const t = line.text;
    const open = st.open;
    if (BLANK.test(t)) {
      close();
      continue;
    }
    const fence = FENCE.exec(t);
    if (fence) {
      const mark = fence[1] as string;
      const closing = mark.startsWith("`")
        ? new RegExp(`^ {0,3}\`{${mark.length},}[ \\t]*$`)
        : new RegExp(`^ {0,3}~{${mark.length},}[ \\t]*$`);
      let j = i + 1;
      while (j < lines.length && !closing.test(at(j).text)) j++;
      const last = Math.min(j, lines.length - 1);
      verbatim(i, last);
      i = last;
      continue;
    }
    if (open?.type === "para" && SETEXT.test(t)) {
      close(); // the underline of a setext heading: the heading is the paragraph above
      continue;
    }
    if (BREAK.test(t)) {
      verbatim(i, i);
      continue;
    }
    const atx = ATX.exec(t);
    if (atx) {
      close();
      const from = line.start + atx[0].length;
      const tail = ATX_CLOSE.exec(t.slice(atx[0].length));
      const to = tail ? from + tail.index : line.end;
      if (normalizeSegmentText(body.slice(from, to)) !== "")
        out.push(raw("text", from, to, "", true));
      st.afterList = false;
      continue;
    }
    const list = LIST.exec(t);
    if (list && (open?.type !== "para" || list[1] === "")) {
      close();
      if (normalizeSegmentText(t.slice(list[0].length)) === "") continue;
      const indent = " ".repeat(list[0].length);
      st.open = { ...raw("text", line.start + list[0].length, line.end, indent), type: "list" };
      continue;
    }
    if (!open && !st.afterList && INDENTED.test(t)) {
      let j = i;
      let lastCode = i;
      while (j + 1 < lines.length) {
        const next = at(j + 1).text;
        if (BLANK.test(next)) j++;
        else if (INDENTED.test(next)) lastCode = ++j;
        else break;
      }
      verbatim(i, lastCode);
      i = lastCode;
      continue;
    }
    if (!open && HTML_BLOCK.test(t)) {
      let j = i;
      while (j + 1 < lines.length && !BLANK.test(at(j + 1).text)) j++;
      verbatim(i, j);
      i = j;
      continue;
    }
    const quote = QUOTE.exec(t);
    if (quote) {
      if (open?.type === "quote") {
        open.end = line.end;
        continue;
      }
      close();
      if (normalizeSegmentText(t.slice(quote[0].length)) === "") continue;
      st.open = { ...raw("text", line.start + quote[0].length, line.end, "> "), type: "quote" };
      continue;
    }
    if (!open && TABLE.test(t)) {
      let j = i;
      while (j + 1 < lines.length && TABLE.test(at(j + 1).text)) j++;
      out.push(raw("text", line.start, at(j).end));
      st.afterList = false;
      i = j;
      continue;
    }
    if (open) {
      open.end = line.end; // continuation (lazy for list items and quotes)
      continue;
    }
    const lead = /^\s*/.exec(t)?.[0].length ?? 0;
    st.open = { ...raw("text", line.start + lead, line.end), type: "para" };
  }
  close();
  return out;
}

// ── HTML and slides ──

/** Elements whose content readers don't see as text (as `page-text.ts`), skipped whole. */
const SKIP = new Set(
  "head title script style noscript template textarea svg math iframe object canvas".split(" "),
);
const BLOCK = new Set(
  (
    "address article aside blockquote body caption dd details dialog div dl dt fieldset " +
    "figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr html legend li main nav " +
    "ol p pre section summary table tbody td tfoot th thead tr ul"
  ).split(" "),
);

interface Open {
  tag: string;
  inner: number;
  block: boolean;
  blockChild: boolean;
  text: boolean;
  slide: boolean;
}

function htmlSegments(body: string): Raw[] {
  const out: Raw[] = [];
  const stack: Open[] = [];
  const st = { skipping: 0, pre: 0, slides: -1, inSlide: false, ending: false };
  const trimmed = (start: number, end: number): [number, number] => {
    let s = start;
    let e = Math.max(start, end);
    while (s < e && /\s/.test(body[s] as string)) s++;
    while (e > s && /\s/.test(body[e - 1] as string)) e--;
    return [s, e];
  };
  const parser = new Parser({
    onopentag(name, attribs) {
      const skip = SKIP.has(name);
      if (st.skipping || skip) {
        if (skip) st.skipping++;
        stack.push({
          tag: name,
          inner: 0,
          block: false,
          blockChild: false,
          text: false,
          slide: false,
        });
        return;
      }
      const block = BLOCK.has(name);
      if (block && !st.pre) {
        const parent = stack.findLast((el) => el.block);
        if (parent) parent.blockChild = true;
      }
      const slide =
        name === "section" && !st.inSlide && /(?:^|\s)slide(?:\s|$)/.test(attribs.class ?? "");
      if (slide) {
        st.slides++;
        st.inSlide = true;
      }
      if (name === "pre") st.pre++;
      const inner = parser.endIndex + 1;
      stack.push({ tag: name, inner, block, blockChild: false, text: false, slide });
    },
    ontext(data) {
      if (st.skipping || !/\S/.test(data)) return;
      const parent = stack.findLast((el) => el.block);
      if (parent) parent.text = true;
    },
    onclosetag(name, implied) {
      const el = stack.pop();
      if (!el) return;
      if (st.skipping) {
        if (SKIP.has(name)) st.skipping--;
        return;
      }
      // An element closed by the end of the input runs to the end of the body.
      const innerEnd = implied && st.ending ? body.length : parser.startIndex;
      const slide = st.inSlide ? st.slides : null;
      if (el.slide) st.inSlide = false;
      if (name === "pre") {
        st.pre--;
        const [s, e] = trimmed(el.inner, innerEnd);
        if (el.text && e > s) out.push(raw("verbatim", s, e, "", false, slide));
        return;
      }
      if (st.pre || !el.block || el.blockChild || !el.text) return;
      if (name === "html" || name === "body") return; // bare text in a document: no block of its own
      const [s, e] = trimmed(el.inner, innerEnd);
      if (e > s) out.push(raw("text", s, e, "", false, slide));
    },
  });
  parser.write(body);
  st.ending = true;
  parser.end();
  return out;
}
