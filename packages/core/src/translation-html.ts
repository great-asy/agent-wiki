/**
 * HTML and slide segments of a bilingual page (D57, "Segments"). A segment is
 * a run of inline content (text and inline elements) in a block element,
 * between its tags and its block children: a `p` of text is one run; a `li`
 * with a nested list, or a `div` with an `hr`, has one run before and one
 * after. Text outside any block (a fragment's bare text) is a run of the
 * document. `<pre>` is verbatim; `head`, `script`, `style` and the like are
 * skipped as in `page-text.ts`. Reference implementation of D57, used through
 * `translationSegments`.
 */
import { Parser } from "htmlparser2";
import type { RawSegment } from "./translation-segments.js";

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
  /** Start of the inner content (for `<pre>`). */
  inner: number;
  block: boolean;
  /** Start of the current run of inline content, and whether it holds text. */
  run: number;
  text: boolean;
  slide: boolean;
}

export function htmlSegments(body: string): RawSegment[] {
  const out: RawSegment[] = [];
  // The document itself is the outermost block, for text outside any element.
  const root: Open = { tag: "", inner: 0, block: true, run: 0, text: false, slide: false };
  const stack: Open[] = [root];
  const st = { skipping: 0, pre: 0, slides: -1, inSlide: false, ending: false };
  const trimmed = (start: number, end: number): [number, number] => {
    let s = start;
    let e = Math.max(start, end);
    while (s < e && /\s/.test(body[s] as string)) s++;
    while (e > s && /\s/.test(body[e - 1] as string)) e--;
    return [s, e];
  };
  const blockOf = () => stack.findLast((el) => el.block) as Open;
  /** Ends the run of `el` at `end`: a segment when it held text. */
  const flush = (el: Open, end: number) => {
    const [s, e] = trimmed(el.run, end);
    if (el.text && e > s) out.push(segment("text", s, e, st.inSlide ? st.slides : null));
    el.text = false;
  };
  const parser = new Parser({
    onopentag(name, attribs) {
      const skip = SKIP.has(name);
      if (st.skipping || skip) {
        if (skip) st.skipping++;
        stack.push({ tag: name, inner: 0, block: false, run: 0, text: false, slide: false });
        return;
      }
      const block = BLOCK.has(name);
      // A block child ends its parent's run; inside <pre> everything is the pre's.
      if (block && !st.pre) flush(blockOf(), parser.startIndex);
      const slide =
        name === "section" && !st.inSlide && /(?:^|\s)slide(?:\s|$)/.test(attribs.class ?? "");
      if (slide) {
        st.slides++;
        st.inSlide = true;
      }
      if (name === "pre") st.pre++;
      const inner = parser.endIndex + 1;
      stack.push({ tag: name, inner, block, run: inner, text: false, slide });
    },
    ontext(data) {
      if (st.skipping || !/\S/.test(data)) return;
      blockOf().text = true;
    },
    onclosetag(name, implied) {
      const el = stack.pop();
      if (!el) return;
      if (st.skipping) {
        if (SKIP.has(name)) st.skipping--;
        // Skipped content before any text isn't part of the run (a `<head>` before bare text).
        const parent = blockOf();
        if (!st.skipping && !parent.text) parent.run = parser.endIndex + 1;
        return;
      }
      // An element closed by the end of the input runs to the end of the body.
      const innerEnd = implied && st.ending ? body.length : parser.startIndex;
      if (name === "pre") {
        st.pre--;
        const [s, e] = trimmed(el.inner, innerEnd);
        if (el.text && e > s) out.push(segment("verbatim", s, e, st.inSlide ? st.slides : null));
      } else if (st.pre || !el.block) {
        return;
      } else {
        flush(el, innerEnd);
      }
      if (el.slide) st.inSlide = false;
      // The parent's next run starts after this block.
      const parent = blockOf();
      parent.run = implied && st.ending ? body.length : parser.endIndex + 1;
      parent.text = false;
    },
  });
  parser.write(body);
  st.ending = true;
  parser.end();
  flush(root, body.length);
  return out;
}

const segment = (kind: "text" | "verbatim", start: number, end: number, slide: number | null) =>
  ({ kind, start, end, indent: "", singleLine: false, slide }) satisfies RawSegment;
