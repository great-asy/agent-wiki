/**
 * Markdown segments of a bilingual page (D57, "Segments"): a line scanner that
 * follows CommonMark where it decides what a translation may replace. A
 * paragraph, a heading, a list item and a block quote are text; code (fenced
 * or indented, at the top level, in a list item or in a quote), front matter,
 * raw HTML blocks, link reference definitions and thematic breaks are verbatim.
 * Not a full parser: it doesn't render, and where it is unsure it keeps text
 * as one segment rather than splitting it. Reference implementation of D57,
 * used through `translationSegments`.
 */
import type { RawSegment, SegmentKind } from "./translation-segments.js";

const raw = (kind: SegmentKind, start: number, end: number, indent = "", singleLine = false) =>
  ({ kind, start, end, indent, singleLine, slide: null }) satisfies RawSegment;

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
/** A backtick fence's info string has no backtick (CommonMark §4.5): "```npm i```" is a paragraph. */
const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
const BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const SETEXT = /^ {0,3}(?:=+|-+)[ \t]*$/;
const ATX = /^ {0,3}#{1,6}(?:[ \t]+|$)/;
const ATX_CLOSE = /[ \t]+#+[ \t]*$/;
const LIST = /^( *)([-+*]|\d{1,9}[.)])(?:[ \t]+|$)/;
const QUOTE = /^ {0,3}> ?/;
const TABLE = /^\s*\|/;
const INDENTED = /^(?: {4}|\t)/;
const TITLE = `(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\\((?:[^()\\\\]|\\\\.)*\\))`;
/**
 * `[label]: destination "title"` (CommonMark §4.7): invisible in the page, kept
 * as it is. One destination, then at most a quoted title, then nothing: so
 * `[Note]: some words` is a paragraph. A title alone on the next line belongs
 * to it; a title spanning lines doesn't match, and the definition stays text.
 */
const LINK_DEF = new RegExp(
  `^ {0,3}\\[(?:[^\\]\\\\]|\\\\.)+\\]:[ \\t]*(?:<[^<>\\n]*>|[^\\s<]\\S*)(?:[ \\t]+(${TITLE}))?[ \\t]*$`,
);
const TITLE_LINE = new RegExp(`^[ \\t]*${TITLE}[ \\t]*$`);

const HTML_BLOCK_TAGS =
  "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|" +
  "dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|" +
  "header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|" +
  "param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";
const ATTRIBUTE = `\\s+[A-Za-z_:][\\w.:-]*(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'=<>\`]+))?`;

/**
 * Raw HTML blocks (CommonMark §4.6): how one starts, what ends it (null: the
 * next blank line) and whether it may interrupt a paragraph. A line that only
 * starts with an inline tag (`<b>bold</b> text`) or an autolink
 * (`<https://…>`) is a paragraph; a lone tag of any other name (type 7) starts
 * a block only after a blank line.
 */
const HTML_STARTS: [start: RegExp, end: RegExp | null, interrupts: boolean][] = [
  [/^ {0,3}<(?:script|pre|style|textarea)(?:[\s>]|$)/i, /<\/(?:script|pre|style|textarea)>/i, true],
  [/^ {0,3}<!--/, /-->/, true],
  [/^ {0,3}<\?/, /\?>/, true],
  [/^ {0,3}<![A-Za-z]/, />/, true],
  [/^ {0,3}<!\[CDATA\[/, /\]\]>/, true],
  [new RegExp(`^ {0,3}</?(?:${HTML_BLOCK_TAGS})(?:[\\s/>]|$)`, "i"), null, true],
  [
    new RegExp(
      `^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:${ATTRIBUTE})*\\s*/?>|</[A-Za-z][A-Za-z0-9-]*\\s*>)\\s*$`,
    ),
    null,
    false,
  ],
];

/** Only `1.` (or a bullet) can start a list that interrupts a paragraph (CommonMark §5.3). */
const INTERRUPTS = /^(?:[-+*]|1[.)])$/;

type Block = RawSegment & { type: "para" | "list" | "quote" };

/** Where a line's content starts: after `> `, or at the content column of the list item it is in. */
interface Container {
  ctx: "quote" | "list" | null;
  pre: number;
}

const leading = (t: string) => (/^ */.exec(t) as RegExpExecArray)[0].length;

export function markdownSegments(body: string): RawSegment[] {
  const lines = linesOf(body);
  const out: RawSegment[] = [];
  // Mutable state in an object: TypeScript doesn't follow assignments made in `close()`.
  // `cols`: the content columns of the list items the scan is in, outermost first.
  const st: { open: Block | null; cols: number[] } = { open: null, cols: [] };
  const close = () => {
    const o = st.open;
    if (o) out.push(raw(o.kind, o.start, o.end, o.indent));
    st.open = null;
  };
  const at = (n: number) => lines[n] as Line;
  const verbatim = (from: number, to: number) => {
    close();
    out.push(raw("verbatim", at(from).start, at(to).end));
  };
  const containerOf = (t: string): Container => {
    const q = QUOTE.exec(t);
    if (q) return { ctx: "quote", pre: q[0].length };
    const lead = leading(t);
    const col = st.cols.findLast((c) => c <= lead);
    return col === undefined ? { ctx: null, pre: 0 } : { ctx: "list", pre: col };
  };
  /** Line n's content in container c, "" for a blank line inside it, null where c has ended. */
  const inside = (n: number, c: Container): string | null => {
    const t = at(n).text;
    if (c.ctx === "quote") {
      const q = QUOTE.exec(t);
      return q ? t.slice(q[0].length) : null;
    }
    if (c.ctx === "list") {
      if (BLANK.test(t)) return "";
      return leading(t) >= c.pre ? t.slice(c.pre) : null;
    }
    return t;
  };
  const openList = (list: RegExpExecArray) => {
    const lead = (list[1] as string).length;
    while ((st.cols.at(-1) ?? -1) > lead) st.cols.pop();
    if (st.cols.at(-1) === lead) st.cols.pop();
    st.cols.push(list[0].length);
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
    if (BLANK.test(t)) {
      close();
      continue;
    }
    const open = st.open;
    let c = containerOf(t);
    const marker = c.ctx !== "quote" ? LIST.exec(t) : null;
    if (c.ctx === null && !marker && open?.type !== "list") st.cols = []; // out of any list
    // A list item that starts with a fence: the fence is in the item.
    if (
      marker &&
      FENCE.test(t.slice(marker[0].length)) &&
      (open?.type !== "para" || mayInterrupt(marker))
    ) {
      openList(marker);
      c = { ctx: "list", pre: marker[0].length };
    }
    const inner = t.slice(c.pre);
    if (c.ctx === "quote" && BLANK.test(inner)) {
      close(); // `>` alone: a blank line inside the quote
      continue;
    }

    // 1. Fenced code, wherever it is; it interrupts a paragraph.
    const fence = FENCE.exec(inner);
    if (fence) {
      const mark = fence[1] as string;
      const closing = new RegExp(`^ {0,3}${mark[0] === "`" ? "`" : "~"}{${mark.length},}[ \\t]*$`);
      let last = i;
      for (let j = i + 1; j < lines.length; j++) {
        const s = inside(j, c);
        if (s === null) break;
        if (!BLANK.test(s)) last = j;
        if (closing.test(s)) break;
      }
      verbatim(i, last);
      i = last;
      continue;
    }
    // 2. Indented code: four more spaces than the content, never after a paragraph line.
    if (!open && INDENTED.test(inner)) {
      let last = i;
      for (let j = i + 1; j < lines.length; j++) {
        const s = inside(j, c);
        if (s === null) break;
        if (BLANK.test(s)) continue;
        if (!INDENTED.test(s)) break;
        last = j;
      }
      verbatim(i, last);
      i = last;
      continue;
    }
    // 3. Link reference definitions.
    const def = open ? null : LINK_DEF.exec(inner);
    if (def) {
      const next = !def[1] && i + 1 < lines.length ? inside(i + 1, c) : null;
      const last = next !== null && TITLE_LINE.test(next) ? i + 1 : i;
      verbatim(i, last);
      i = last;
      continue;
    }
    // 4. Raw HTML blocks.
    const html = HTML_STARTS.find(
      ([start, , interrupts]) => start.test(inner) && (!open || interrupts),
    );
    if (html) {
      const end = html[1];
      let last = i;
      if (!end?.test(inner)) {
        for (let j = i + 1; j < lines.length; j++) {
          const s = inside(j, c);
          if (s === null || (!end && BLANK.test(s))) break;
          last = j;
          if (end?.test(s)) break;
        }
      }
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
      if (/\S/.test(body.slice(from, to))) out.push(raw("text", from, to, "", true));
      continue;
    }
    if (marker && (open?.type !== "para" || mayInterrupt(marker))) {
      close();
      openList(marker);
      if (!/\S/.test(t.slice(marker[0].length))) continue;
      const indent = " ".repeat(marker[0].length);
      st.open = { ...raw("text", line.start + marker[0].length, line.end, indent), type: "list" };
      continue;
    }
    const quote = QUOTE.exec(t);
    if (quote) {
      if (open?.type === "quote") {
        open.end = line.end;
        continue;
      }
      close();
      st.open = { ...raw("text", line.start + quote[0].length, line.end, "> "), type: "quote" };
      continue;
    }
    if (!open && TABLE.test(t)) {
      let j = i;
      while (j + 1 < lines.length && TABLE.test(at(j + 1).text)) j++;
      out.push(raw("text", line.start, at(j).end));
      i = j;
      continue;
    }
    if (open) {
      open.end = line.end; // continuation (lazy for list items and quotes)
      continue;
    }
    st.open = { ...raw("text", line.start + leading(t), line.end), type: "para" };
  }
  close();
  return out;
}

/** Whether a list marker may interrupt a paragraph: unindented, not empty, a bullet or `1.`. */
function mayInterrupt(marker: RegExpExecArray): boolean {
  const rest = (marker.input as string).slice(marker[0].length);
  return marker[1] === "" && /\S/.test(rest) && INTERRUPTS.test(marker[2] as string);
}
