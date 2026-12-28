/**
 * The text of a Markdown page as a renderer shows it, mapped to the source
 * (D56, §11.8). Not a full CommonMark parser: it finds what a suggestion must
 * not cross (block boundaries, code, raw HTML, images, link destinations) and
 * the inline elements a quote may cover whole (emphasis, strikethrough, code
 * spans, links, autolinks, escapes). Where it is unsure it leaves the
 * characters as text, so a quote that relied on them is simply not found:
 * the safe side, as nothing is ever guessed.
 */
import { type SourceText, TextBuilder } from "./suggestion-text.js";
import { Chars, inline } from "./suggestion-text-md-inline.js";

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const ATX = /^ {0,3}#{1,6}(?=[ \t]|$)[ \t]*/;
const ATX_CLOSE = /[ \t]+#+[ \t]*$/;
const THEMATIC = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const SETEXT = /^ {0,3}(?:=+|-+)[ \t]*$/;
const QUOTE = /^(?: {0,3}>[ \t]?)+/;
const ITEM = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]+(?:\[[ xX]\][ \t]+)?|$)/;
const HTML_BLOCK = /^ {0,3}<(?:\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$)|!--|\?|![A-Za-z]|!\[CDATA\[)/;
/**
 * HTML blocks that end at a marker rather than at a blank line (CommonMark
 * types 1–5): everything up to the marker, blank lines included, is not text.
 */
const HTML_UNTIL: [RegExp, RegExp][] = [
  [/^ {0,3}<(?:script|pre|style|textarea)(?:[\s>]|$)/i, /<\/(?:script|pre|style|textarea)>/i],
  [/^ {0,3}<!--/, /-->/],
  [/^ {0,3}<\?/, /\?>/],
  [/^ {0,3}<!\[CDATA\[/, /\]\]>/],
  [/^ {0,3}<![A-Za-z]/, />/],
];
const DELIMITER_ROW = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

interface Line {
  start: number;
  /** End of its content: before "\n" or "\r\n". */
  end: number;
}

function linesOf(body: string): Line[] {
  const out: Line[] = [];
  let start = 0;
  while (start <= body.length) {
    const nl = body.indexOf("\n", start);
    const stop = nl < 0 ? body.length : nl;
    out.push({ start, end: stop > start && body[stop - 1] === "\r" ? stop - 1 : stop });
    if (nl < 0) break;
    start = nl + 1;
  }
  return out;
}

/** The text of a Markdown body (D56). */
export function markdownText(body: string): SourceText {
  const b = new TextBuilder();
  const lines = linesOf(body);
  let chars: Chars | null = null;
  let block = -1;
  let fence: string | null = null;
  let html = false;
  /** Inside an HTML block that ends at this marker (types 1–5), blank lines included. */
  let htmlUntil: RegExp | null = null;
  let prevBlank = true;
  let inList = false;
  let i = 0;

  const flush = () => {
    if (chars) inline(b, body, chars, 0, chars.length, block);
    chars = null;
  };
  const open = (from: number, to: number) => {
    flush();
    block = b.next();
    chars = new Chars();
    chars.add(body, from, to);
  };

  // Front matter: not text.
  if (/^---[ \t]*$/.test(body.slice(lines[0]?.start ?? 0, lines[0]?.end ?? 0))) {
    const close = lines.findIndex(
      (l, n) => n > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(body.slice(l.start, l.end)),
    );
    if (close > 0) i = close + 1;
  }

  for (; i < lines.length; i++) {
    const line = lines[i] as Line;
    const text = body.slice(line.start, line.end);
    if (fence !== null) {
      const f = FENCE.exec(text)?.[1];
      if (f && f[0] === fence[0] && f.length >= fence.length && !text.slice(f.length).trim())
        fence = null;
      continue;
    }
    if (htmlUntil !== null) {
      if (htmlUntil.test(text)) htmlUntil = null;
      continue;
    }
    if (!text.trim()) {
      flush();
      html = false;
      prevBlank = true;
      continue;
    }
    if (html) continue;
    const q = QUOTE.exec(text)?.[0].length ?? 0;
    const p = line.start + q;
    const rest = body.slice(p, line.end);
    const wasBlank = prevBlank;
    prevBlank = false;
    const f = FENCE.exec(rest)?.[1];
    if (f) {
      flush();
      fence = f;
      continue;
    }
    if (wasBlank && !inList && /^(?: {4}|\t)/.test(rest)) {
      flush(); // indented code
      continue;
    }
    if (chars && SETEXT.test(rest)) {
      flush(); // the paragraph above was a heading; this line is its underline
      continue;
    }
    if (THEMATIC.test(rest)) {
      flush();
      inList = false;
      continue;
    }
    const atx = ATX.exec(rest);
    if (atx) {
      const close = ATX_CLOSE.exec(rest);
      open(p + atx[0].length, close ? p + close.index : line.end);
      flush();
      continue;
    }
    if (HTML_BLOCK.test(rest)) {
      flush();
      const until = HTML_UNTIL.find(([start]) => start.test(rest));
      if (until) {
        const opened = rest.replace(until[0], "");
        if (!until[1].test(opened)) htmlUntil = until[1];
        prevBlank = true;
      } else html = true;
      continue;
    }
    const next = lines[i + 1];
    if (rest.includes("|") && next && DELIMITER_ROW.test(body.slice(next.start, next.end))) {
      flush();
      table(b, body, lines, i);
      while (i + 1 < lines.length) {
        const l = lines[i + 1] as Line;
        const t = body.slice(l.start, l.end);
        if (!t.trim() || !t.includes("|")) break;
        i++;
      }
      continue;
    }
    const item = ITEM.exec(rest);
    if (item) {
      inList = true;
      open(p + item[0].length, line.end);
      continue;
    }
    const lead = /^[ \t]*/.exec(rest)?.[0].length ?? 0;
    if (chars) {
      // A soft line break: the join stands for "\n" and the next line's prefix.
      const prev = lines[i - 1] as Line;
      (chars as Chars).push("\n", prev.end, p + lead);
      (chars as Chars).add(body, p + lead, line.end);
    } else {
      if (wasBlank) inList = false;
      open(p + lead, line.end);
    }
  }
  flush();
  return b.done();
}

/** A table starting at line `at`: one block per cell; pipes and the delimiter row are not text. */
function table(b: TextBuilder, body: string, lines: Line[], at: number): void {
  for (let n = at; n < lines.length; n++) {
    const l = lines[n] as Line;
    const t = body.slice(l.start, l.end);
    if (n > at && (!t.trim() || !t.includes("|"))) break;
    if (n === at + 1) continue;
    let from = l.start;
    let code = false;
    for (let k = l.start; k <= l.end; k++) {
      const ch = body[k];
      if (ch === "\\") {
        k++;
        continue;
      }
      if (ch === "`") code = !code;
      if (k === l.end || (ch === "|" && !code)) {
        const cell = body.slice(from, k);
        const lead = cell.length - cell.trimStart().length;
        const trail = cell.length - cell.trimEnd().length;
        if (cell.trim()) {
          const chars = new Chars();
          chars.add(body, from + lead, k - trail);
          inline(b, body, chars, 0, chars.length, b.next());
        }
        from = k + 1;
      }
    }
  }
}
