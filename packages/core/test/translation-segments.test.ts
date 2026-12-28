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
    ["an unclosed fence, to its last line", "~~~\ncode\n\n", [["verbatim", "~~~\ncode"]]],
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

  // Code in containers, link definitions, HTML block starts and list
  // interruption (review of #223, round 2), against CommonMark.
  it.each<[string, string, [string, string][]]>([
    [
      "a fence inside a list item: code, not the item's text",
      "- item\n\n  ```\n  code\n  ```\n",
      [
        ["text", "item"],
        ["verbatim", "  ```\n  code\n  ```"],
      ],
    ],
    [
      "a fence right under an item's text interrupts it",
      "1. item\n   ```js\n   let x = 1;\n   ```\n   after\n",
      [
        ["text", "item"],
        ["verbatim", "   ```js\n   let x = 1;\n   ```"],
        ["text", "after"],
      ],
    ],
    [
      "a fence deeper than four spaces in a nested item",
      "- a\n  - b\n\n    ```\n    x\n    ```\n",
      [
        ["text", "a"],
        ["text", "b"],
        ["verbatim", "    ```\n    x\n    ```"],
      ],
    ],
    [
      "a list item that starts with a fence",
      "- ```\n  code\n  ```\n- next\n",
      [
        ["verbatim", "- ```\n  code\n  ```"],
        ["text", "next"],
      ],
    ],
    [
      "indented code inside a list item",
      "- item\n\n      code line\n      more\n\n  para\n",
      [
        ["text", "item"],
        ["verbatim", "      code line\n      more"],
        ["text", "para"],
      ],
    ],
    [
      "a list paragraph indented to the content is text, not code",
      "1. item\n\n   para\n",
      [
        ["text", "item"],
        ["text", "para"],
      ],
    ],
    [
      "a fence inside a quote",
      "> said\n> ```\n> code\n> ```\n> after\n",
      [
        ["text", "said"],
        ["verbatim", "> ```\n> code\n> ```"],
        ["text", "after"],
      ],
    ],
    [
      "indented code inside a quote",
      "> said\n>\n>     code\n",
      [
        ["text", "said"],
        ["verbatim", ">     code"],
      ],
    ],
    [
      "a fence in a quote ends with the quote",
      "> ```\n> code\n\nText\n",
      [
        ["verbatim", "> ```\n> code"],
        ["text", "Text"],
      ],
    ],
    [
      "link reference definitions are verbatim",
      "See [x].\n\n[x]: https://a.example\n[y]: </p> 'T'\n",
      [
        ["text", "See [x]."],
        ["verbatim", "[x]: https://a.example"],
        ["verbatim", "[y]: </p> 'T'"],
      ],
    ],
    [
      "a definition-like line inside a paragraph is text",
      "Text\n[x]: y\n",
      [["text", "Text\n[x]: y"]],
    ],
    [
      "a paragraph starting with an inline tag is text",
      "<b>Bold</b> start of a sentence.\n",
      [["text", "<b>Bold</b> start of a sentence."]],
    ],
    [
      "a paragraph starting with an autolink is text",
      "<https://a.example> is the address.\n",
      [["text", "<https://a.example> is the address."]],
    ],
    [
      "a lone inline tag after a blank line is an HTML block (type 7)",
      "<span>\nx\n</span>\n\nText\n",
      [
        ["verbatim", "<span>\nx\n</span>"],
        ["text", "Text"],
      ],
    ],
    ["a lone inline tag can't interrupt a paragraph", "Text\n<span>\n", [["text", "Text\n<span>"]]],
    [
      "a block tag interrupts a paragraph",
      "Text\n<div>x</div>\n",
      [
        ["text", "Text"],
        ["verbatim", "<div>x</div>"],
      ],
    ],
    [
      "a comment runs to its end, blank lines included",
      "<!--\n\nnote\n-->\nText\n",
      [
        ["verbatim", "<!--\n\nnote\n-->"],
        ["text", "Text"],
      ],
    ],
    [
      "a continuation line starting with 2. stays in the paragraph",
      "The year was\n2. or so.\n",
      [["text", "The year was\n2. or so."]],
    ],
    [
      "1. interrupts a paragraph",
      "Steps:\n1. one\n2. two\n",
      [
        ["text", "Steps:"],
        ["text", "one"],
        ["text", "two"],
      ],
    ],
    ["an empty item can't interrupt a paragraph", "Text\n*\n", [["text", "Text\n*"]]],
    [
      "four spaces at the top level after a blank line are code",
      "A\n\n    - x\n",
      [
        ["text", "A"],
        ["verbatim", "    - x"],
      ],
    ],
  ])("%s", (_name, body, want) => {
    expect(spans("md", body)).toEqual(want);
  });

  // Fence info strings and link definitions (review of #223, round 3), against CommonMark.
  it.each<[string, string, [string, string][]]>([
    [
      "a backtick run with a backtick after it is inline code",
      "```npm i```\n",
      [["text", "```npm i```"]],
    ],
    [
      "so it doesn't swallow what follows",
      "```a`\n\nText\n",
      [
        ["text", "```a`"],
        ["text", "Text"],
      ],
    ],
    ["a longer run with a backtick in its info string", "````js `x`\n", [["text", "````js `x`"]]],
    [
      "an info string without backticks still opens a fence",
      "```js title\nx\n```\n",
      [["verbatim", "```js title\nx\n```"]],
    ],
    [
      "a tilde fence may have backticks in its info string",
      "~~~ `x`\ncode\n~~~\n",
      [["verbatim", "~~~ `x`\ncode\n~~~"]],
    ],
    [
      "a backtick line inside a list item isn't a fence",
      "- ```x```\n- next\n",
      [
        ["text", "```x```"],
        ["text", "next"],
      ],
    ],
    [
      "a label, a colon and words is a paragraph",
      "[Note]: some words\n",
      [["text", "[Note]: some words"]],
    ],
    [
      "a definition with a title in each quoting style",
      "[a]: /u \"T\"\n[b]: /u 'T'\n[c]: <a b> (T)\n",
      [
        ["verbatim", '[a]: /u "T"'],
        ["verbatim", "[b]: /u 'T'"],
        ["verbatim", "[c]: <a b> (T)"],
      ],
    ],
    [
      "a title on the next line belongs to the definition",
      '[a]: /u\n  "Title"\n\nText\n',
      [
        ["verbatim", '[a]: /u\n  "Title"'],
        ["text", "Text"],
      ],
    ],
    ["text after a title: a paragraph", '[a]: /u "T" more\n', [["text", '[a]: /u "T" more']]],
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
    [
      "text outside any block: a run of the document",
      "bare <b>text</b>",
      [["text", "bare <b>text</b>"]],
    ],
  ])("%s", (_name, body, want) => {
    expect(spans("html", body)).toEqual(want);
  });

  // Text next to block children is never lost (review of #223, round 2).
  it.each<[string, string, [string, string][]]>([
    [
      "a list item with a nested list: its own text, then the nested item",
      "<ul><li>Intro <b>x</b><ul><li>a</li></ul></li></ul>",
      [
        ["text", "Intro <b>x</b>"],
        ["text", "a"],
      ],
    ],
    [
      "text before and after a nested list",
      "<li>before<ol><li>a</li></ol>after</li>",
      [
        ["text", "before"],
        ["text", "a"],
        ["text", "after"],
      ],
    ],
    [
      "a div with an hr: the text on both sides",
      "<div>one<hr>two</div>",
      [
        ["text", "one"],
        ["text", "two"],
      ],
    ],
    [
      "a div with text around a paragraph",
      "<div>intro <p>para</p> outro</div>",
      [
        ["text", "intro"],
        ["text", "para"],
        ["text", "outro"],
      ],
    ],
    [
      "bare text in a body around a block",
      "<html><head><title>T</title></head><body>Hello<p>x</p></body></html>",
      [
        ["text", "Hello"],
        ["text", "x"],
      ],
    ],
    [
      "inline elements stay in the run",
      '<div><span>a</span> <a href="/x">b</a><br>c</div>',
      [["text", '<span>a</span> <a href="/x">b</a><br>c']],
    ],
    ["only whitespace around blocks: no segment", "<div>\n  <p>a</p>\n</div>", [["text", "a"]]],
  ])("%s", (_name, body, want) => {
    expect(spans("html", body)).toEqual(want);
  });

  it("composes and re-segments the runs of a block with block children", () => {
    const body = "<ul><li>Intro<ul><li>a</li></ul>tail</li></ul>";
    const segs = translationSegments("html", body);
    const texts = ["引言", "甲", "结尾"];
    expect(composeSegments(body, segs, texts)).toBe(
      "<ul><li>引言<ul><li>甲</li></ul>结尾</li></ul>",
    );
    expect(structureBreak("html", body, segs, texts)).toBeNull();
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
  it.each<[string, string, string]>([
    ["drops a line break between Han characters", "中文\n段落", "中文段落"],
    ["drops it with spaces around it", "中文  \n   段落。", "中文段落。"],
    ["between kana and CJK punctuation", "テスト\n。です", "テスト。です"],
    ["keeps a space the author typed between Han characters", "中文 段落", "中文 段落"],
    ["a break between Han and Latin is a space", "中文\nAPI", "中文 API"],
    ["a break between Latin and Han is a space", "the\n中文", "the 中文"],
    ["Hangul words keep their space", "한국어\n문장", "한국어 문장"],
  ])("%s", (_name, s, want) => {
    expect(normalizeSegmentText(s)).toBe(want);
  });

  it("so reflowing a Chinese paragraph changes nothing (no false stale)", () => {
    const a = translationSegments("md", "这是一个很长的\n中文段落。\n")[0]?.text;
    const b = translationSegments("md", "这是一个很长的中文\n段落。\n")[0]?.text;
    expect(a).toBe("这是一个很长的中文段落。");
    expect(b).toBe(a);
  });

  it("nor does reflowing one inside a quote: the `> ` prefixes aren't compared", () => {
    const a = translationSegments("md", "> 这是一个很长的\n> 中文段落。\n")[0]?.text;
    const b = translationSegments("md", "> 这是一个很长的中文\n> 段落。\n")[0]?.text;
    expect(a).toBe("这是一个很长的中文段落。");
    expect(b).toBe(a);
    expect(translationSegments("md", "> one\n> two\n")[0]?.text).toBe("one two");
  });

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
      reason: "segment_count",
      expected: 2,
      got: 1,
      index: null,
    });
    expect(splitParallel("md", "A\n\n```\nx\n```\n", "a\n\nb\n")).toMatchObject({
      ok: false,
      reason: "segment_structure",
      index: 1,
    });
  });

  it.each<[string, PageKind, string, string, number | null]>([
    ["a translated code comment", "md", "A\n\n```\n# note\n```\n", "a\n\n```\n# 注释\n```\n", 1],
    ["changed indented code", "md", "A\n\n    x = 1\n", "a\n\n    x = 2\n", 1],
    ["a changed link definition", "md", "A\n\n[x]: https://a\n", "a\n\n[x]: https://b\n", 1],
    ["changed <pre>", "html", "<p>A</p><pre>x</pre>", "<p>a</p><pre>y</pre>", 1],
    ["code kept, CRLF line ends", "md", "A\n\n```\nx\n```\n", "a\r\n\r\n```\r\nx\r\n```\r\n", null],
  ])(
    "refuses a parallel file whose code differs, never drops it: %s",
    (_n, kind, src, dst, index) => {
      const got = splitParallel(kind, src, dst);
      if (index === null) expect(got.ok).toBe(true);
      else expect(got).toMatchObject({ ok: false, reason: "verbatim_segment", index });
    },
  );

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
