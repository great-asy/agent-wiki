import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { PageKind } from "../src/rendition/types.js";
import {
  composeSegments,
  segmentSource,
  splitParallel,
  structureBreak,
} from "../src/translation-compose.js";
import { normalizeSegmentText, translationSegments } from "../src/translation-segments.js";

// What a paragraph is on a bilingual page (D57, "Segments"): the reference
// segmentation, table-tested per kind.

const spans = (kind: PageKind, body: string) =>
  translationSegments(kind, body).map((s) => [s.kind, body.slice(s.start, s.end)]);
const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/translations/${name}`, import.meta.url), "utf8");

describe("Markdown segments", () => {
  it.each<[string, string, [string, string][]]>([
    ["a paragraph over two lines", "One\ntwo.\n", [["text", "One\ntwo."]]],
    [
      "paragraphs split at blank lines",
      "A\n\nB\n",
      [
        ["text", "A"],
        ["text", "B"],
      ],
    ],
    ["an ATX heading without its marks", "## Numbers ##\n", [["text", "Numbers"]]],
    ["a setext heading without its underline", "Title\n=====\n", [["text", "Title"]]],
    [
      "each list item, without its marker",
      "- a\n- b\n",
      [
        ["text", "a"],
        ["text", "b"],
      ],
    ],
    ["an ordered item with a continuation", "1. a\n   more\n", [["text", "a\n   more"]]],
    [
      "a nested item",
      "- a\n  - b\n",
      [
        ["text", "a"],
        ["text", "b"],
      ],
    ],
    ["a quote without its first marker", "> one\n> two\n", [["text", "one\n> two"]]],
    ["a table as one segment", "| a |\n| - |\n| 1 |\n", [["text", "| a |\n| - |\n| 1 |"]]],
    [
      "a fenced code block, blank lines included",
      "```\na\n\nb\n```\n",
      [["verbatim", "```\na\n\nb\n```"]],
    ],
    ["an unclosed fence, to the end", "~~~\ncode\n", [["verbatim", "~~~\ncode\n"]]],
    [
      "indented code",
      "Text\n\n    code\n",
      [
        ["text", "Text"],
        ["verbatim", "    code"],
      ],
    ],
    [
      "a thematic break",
      "A\n\n---\n\nB\n",
      [
        ["text", "A"],
        ["verbatim", "---"],
        ["text", "B"],
      ],
    ],
    [
      "front matter",
      "---\na: 1\n---\nText\n",
      [
        ["verbatim", "---\na: 1\n---"],
        ["text", "Text"],
      ],
    ],
    [
      "a raw HTML block",
      "<div>\nx\n</div>\n\nText\n",
      [
        ["verbatim", "<div>\nx\n</div>"],
        ["text", "Text"],
      ],
    ],
    [
      "CJK text and links as they are",
      "中文[链接](https://x.y)。\n",
      [["text", "中文[链接](https://x.y)。"]],
    ],
    [
      "CRLF line ends",
      "A\r\nB\r\n\r\nC\r\n",
      [
        ["text", "A\r\nB"],
        ["text", "C"],
      ],
    ],
    ["an empty heading or item: no segment", "#\n\n- \n", []],
    ["an empty body", "", []],
  ])("%s", (_name, body, want) => {
    expect(spans("md", body)).toEqual(want);
  });

  it("gives continuation prefixes and marks headings single-line", () => {
    const [item, heading, quote] = translationSegments("md", "- a\n  b\n\n# H\n\n> q\n");
    expect(item?.indent).toBe("  ");
    expect(heading?.singleLine).toBe(true);
    expect(quote?.indent).toBe("> ");
  });
});

describe("HTML and slide segments", () => {
  it.each<[string, string, [string, string][]]>([
    ["a paragraph's content, markup kept", "<p>One <b>two</b></p>", [["text", "One <b>two</b>"]]],
    [
      "leaf blocks only",
      "<ul><li>a</li><li><p>b</p></li></ul>",
      [
        ["text", "a"],
        ["text", "b"],
      ],
    ],
    ["a div of inline text", "<div>x <i>y</i></div>", [["text", "x <i>y</i>"]]],
    ["pre as verbatim", "<pre><code>a\n\nb</code></pre>", [["verbatim", "<code>a\n\nb</code>"]]],
    [
      "implied ends",
      "<p>a<p>b",
      [
        ["text", "a"],
        ["text", "b"],
      ],
    ],
    [
      "head, scripts and styles skipped",
      "<head><title>T</title></head><script>x</script><p>a</p>",
      [["text", "a"]],
    ],
    ["entities as written", "<p>a &amp; b</p>", [["text", "a &amp; b"]]],
    ["whitespace trimmed", "<p>\n  a\n</p>", [["text", "a"]]],
    ["text outside any block: not a segment", "bare <b>text</b>", []],
  ])("%s", (_name, body, want) => {
    expect(spans("html", body)).toEqual(want);
  });

  it("numbers slides", () => {
    const body =
      '<section class="slide"><h2>A</h2><p>a</p></section><section class="slide"><p>b</p></section>';
    expect(translationSegments("slides", body).map((s) => s.slide)).toEqual([0, 0, 1]);
    expect(translationSegments("html", "<p>x</p>").map((s) => s.slide)).toEqual([null]);
  });

  it("has no segments for app pages", () => {
    expect(translationSegments("app", '{"entry":"index.html"}')).toEqual([]);
  });
});

describe("normalized text", () => {
  it("collapses whitespace, line breaks and no-break spaces, and trims", () => {
    expect(normalizeSegmentText("  a\n\tb  c  ")).toBe("a b c");
  });
});

describe("composing and splitting", () => {
  it.each([
    ["md", "report.md", "report.zh-CN.md"],
    ["slides", "deck.html", "deck.zh-CN.html"],
  ] as const)("round-trips the %s fixture through split and compose", (kind, src, dst) => {
    const source = fixture(src);
    const translated = fixture(dst);
    const split = splitParallel(kind, source, translated);
    if (!split.ok) throw new Error(JSON.stringify(split));
    const segments = translationSegments(kind, source);
    expect(composeSegments(source, segments, split.texts)).toBe(translated);
    expect(structureBreak(kind, source, segments, split.texts)).toBeNull();
    // Code is verbatim: never sent as a translation.
    expect(split.texts.filter((t) => t === null).length).toBe(
      segments.filter((s) => s.kind === "verbatim").length,
    );
  });

  it("puts Markdown continuation prefixes back, and keeps headings on one line", () => {
    const body = "# H\n\n- a\n\n> q\n";
    const segs = translationSegments("md", body);
    expect(composeSegments(body, segs, ["X\nY", "one\ntwo", "u\nv"])).toBe(
      "# X Y\n\n- one\n  two\n\n> u\n> v\n",
    );
  });

  it("writes a segment without its continuation prefixes", () => {
    const body = "- one\n  two\n\n> u\n> v\n";
    const [item, quote] = translationSegments("md", body);
    expect(item && segmentSource(body, item)).toBe("one\ntwo");
    expect(quote && segmentSource(body, quote)).toBe("u\nv");
  });

  it("keeps the source where there is no translation", () => {
    const body = "A\n\nB\n";
    expect(composeSegments(body, translationSegments("md", body), [null, "b"])).toBe("A\n\nb\n");
  });

  it("refuses a parallel file with other blocks", () => {
    expect(splitParallel("md", "A\n\nB\n", "a\n")).toEqual({
      ok: false,
      expected: 2,
      got: 1,
      index: null,
    });
    expect(splitParallel("md", "A\n\n```\nx\n```\n", "a\n\nb\n")).toMatchObject({
      ok: false,
      index: 1,
    });
  });

  it.each<[PageKind, string, (string | null)[], number | null]>([
    ["md", "A\n\nB\n", ["a", "b"], null],
    ["md", "A\n\nB\n", ["a\n\nx", "b"], 0],
    ["md", "A\n\nB\n", ["a", "b\n\nx"], 1],
    ["md", "A\n", ["```\ncode"], 0],
    ["html", "<p>A</p><p>B</p>", ["a</p><p>x", "b"], 0],
    ["html", "<p>A</p>", ["a <b>b</b>"], null],
  ])("checks that a translation keeps the structure (%s %j)", (kind, body, texts, want) => {
    expect(structureBreak(kind, body, translationSegments(kind, body), texts)).toBe(want);
  });
});
