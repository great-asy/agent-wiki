/**
 * A stored page body as the text a reader sees, with every piece of it mapped
 * back to the source, for suggested edits (D56, §11.8): where a quote is in
 * the source, and which source spans a replacement may take the place of.
 *
 * Unlike `page-text.ts` (a hint for re-finding comments), this is exact: every
 * text unit knows the source range it comes from (an entity is one range for
 * the characters it decodes to), which block it is in, and which inline
 * elements and non-text pieces surround it. The rules that use it are in
 * `suggestion-locate.ts`; the Markdown side is `suggestion-text-md.ts`.
 */
import { Parser } from "htmlparser2";
import type { Span } from "./find-text.js";

/** An inline element: its whole source range, and the range of its content. */
export interface InlineElement {
  start: number;
  end: number;
  inner: Span;
}

export interface SourceText {
  /** The text, one entry per UTF-16 unit; blocks are separated by "\n". */
  text: string;
  /** For each unit of `text`, the source range it comes from. */
  from: number[];
  to: number[];
  /**
   * For each unit, the block it belongs to (a paragraph, heading, list item,
   * table cell, or an HTML block element's own text). -1: shown, but not
   * editable through a suggestion (a separator between blocks, code).
   */
  block: number[];
  /** Emphasis, code spans, links, escapes; HTML inline elements. */
  inline: InlineElement[];
  /**
   * Source ranges that are not text and that a span may neither cover nor
   * cut: images, line breaks, comments, raw HTML, scripts and the like.
   */
  atoms: Span[];
}

export class TextBuilder {
  readonly units: string[] = [];
  readonly from: number[] = [];
  readonly to: number[] = [];
  readonly block: number[] = [];
  readonly inline: InlineElement[] = [];
  readonly atoms: Span[] = [];
  private blocks = 0;
  private last = -1;

  /** A new block id. */
  next(): number {
    return this.blocks++;
  }

  unit(ch: string, from: number, to: number, block: number): void {
    if (block >= 0 && this.last >= 0 && block !== this.last) this.separate(from);
    if (block >= 0) this.last = block;
    this.units.push(ch);
    this.from.push(from);
    this.to.push(to);
    this.block.push(block);
  }

  /** A zero-width "\n" between blocks: matched as whitespace, never inside a span. */
  private separate(at: number): void {
    this.units.push("\n");
    this.from.push(at);
    this.to.push(at);
    this.block.push(-1);
  }

  /** `raw` at source offset `base`, entities decoded. */
  text(raw: string, base: number, block: number): void {
    for (let i = 0; i < raw.length; ) {
      if (raw.charCodeAt(i) === 0x26) {
        ENTITY.lastIndex = i;
        const m = ENTITY.exec(raw);
        const decoded = m && decodeEntity(m[0]);
        if (m && decoded !== null) {
          for (const ch of splitUnits(decoded))
            this.unit(ch, base + i, base + i + m[0].length, block);
          i += m[0].length;
          continue;
        }
      }
      this.unit(raw[i] as string, base + i, base + i + 1, block);
      i++;
    }
  }

  done(): SourceText {
    return {
      text: this.units.join(""),
      from: this.from,
      to: this.to,
      block: this.block,
      inline: this.inline,
      atoms: this.atoms,
    };
  }
}

const splitUnits = (s: string) => Array.from({ length: s.length }, (_, i) => s[i] as string);

/** A character reference with its `;` (references without one are left as text). */
const ENTITY = /&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/y;
const decoded = new Map<string, string | null>();

/**
 * What an HTML character reference stands for, or null when it isn't one.
 * htmlparser2 decodes it, so the table is the parser's (and the browser's).
 */
export function decodeEntity(ref: string): string | null {
  let v = decoded.get(ref);
  if (v === undefined) {
    const parts: string[] = [];
    new Parser({ ontext: (d) => parts.push(d) }, { decodeEntities: true }).end(ref);
    const out = parts.join("");
    v = out === ref || out === "" ? null : out;
    if (decoded.size < 4096) decoded.set(ref, v);
  }
  return v;
}

/** Elements that start a block: a quote never crosses one. */
const BLOCK = new Set(
  (
    "address article aside blockquote body caption dd details dialog div dl dt fieldset " +
    "figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup html li main nav ol p " +
    "pre section summary table tbody td tfoot th thead tr ul"
  ).split(" "),
);
/** Elements whose content isn't page text (or isn't text at all): one atom each. */
const SKIP = new Set(
  (
    "head title script style noscript template textarea svg math iframe object video audio " +
    "canvas picture select"
  ).split(" "),
);
/** Elements without content: atoms (`hr` also ends a block). */
const VOID = new Set(
  "area base br col embed hr img input link meta param source track wbr".split(" "),
);
const SLIDE = /(?:^|\s)slide(?:\s|$)/;

interface Open {
  name: string;
  start: number;
  openEnd: number;
  role: "block" | "inline" | "skip" | "slide";
}

/**
 * The text of an HTML page as the reader shows it (D56): text between tags,
 * entities decoded; block elements start blocks; other elements are inline;
 * comments, void elements and skipped elements are atoms. With `slide`, only
 * the text of that top-level `section.slide` (0-based) counts.
 */
export function htmlText(body: string, slide: number | null = null): SourceText {
  const b = new TextBuilder();
  const open: Open[] = [];
  let block = b.next();
  let skipping = 0;
  let slides = -1;
  let inSlide = false;
  const active = () => slide === null || inSlide;
  const parser = new Parser(
    {
      onopentag(name, attribs) {
        const start = parser.startIndex;
        const openEnd = parser.endIndex + 1;
        if (skipping) {
          if (!VOID.has(name)) open.push({ name, start, openEnd, role: "skip" });
          if (SKIP.has(name)) skipping++;
          return;
        }
        if (VOID.has(name)) {
          b.atoms.push({ start, end: openEnd });
          if (name === "hr") block = b.next();
          return;
        }
        if (SKIP.has(name)) {
          skipping++;
          open.push({ name, start, openEnd, role: "skip" });
          return;
        }
        if (
          name === "section" &&
          SLIDE.test(attribs.class ?? "") &&
          !open.some((o) => o.role === "slide")
        ) {
          slides++;
          inSlide = slides === slide;
          block = b.next();
          open.push({ name, start, openEnd, role: "slide" });
          return;
        }
        const role = BLOCK.has(name) ? "block" : "inline";
        if (role === "block") block = b.next();
        open.push({ name, start, openEnd, role });
      },
      onclosetag(name, implied) {
        if (VOID.has(name)) return;
        const o = open.pop();
        if (!o) return;
        const closeStart = parser.startIndex;
        const end = implied ? closeStart : parser.endIndex + 1;
        if (o.role === "skip") {
          if (SKIP.has(o.name)) skipping--;
          if (!skipping) b.atoms.push({ start: o.start, end });
          return;
        }
        if (o.role === "inline") {
          if (active())
            b.inline.push({ start: o.start, end, inner: { start: o.openEnd, end: closeStart } });
          return;
        }
        if (o.role === "slide") inSlide = false;
        block = b.next();
      },
      ontext(data) {
        if (skipping || !active()) return;
        b.text(data, parser.startIndex, block);
      },
      oncomment() {
        b.atoms.push({ start: parser.startIndex, end: parser.endIndex + 1 });
      },
      onprocessinginstruction() {
        b.atoms.push({ start: parser.startIndex, end: parser.endIndex + 1 });
      },
    },
    { decodeEntities: false },
  );
  parser.end(body);
  return b.done();
}
