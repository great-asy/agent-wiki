import { describe, expect, it } from "vitest";
import {
  locateQuote,
  type Quote,
  SUGGESTION_TARGET_STATUSES,
  sourceText,
  spanRefusal,
  suggestionTarget,
} from "../src/suggestion-locate.js";
import { suggestedBody } from "../src/suggestions.js";

// The quote → source rules of D56 (§11.8), with the reasons each refusal gives.

const q = (exact: string, prefix?: string, suffix?: string): Quote => ({ exact, prefix, suffix });
/** The source text a located quote's span covers, or the refusal. */
function at(
  kind: "md" | "html" | "slides",
  body: string,
  quote: Quote,
  slide: number | null = null,
) {
  const r = locateQuote(kind, body, quote, slide);
  return "span" in r ? body.slice(r.span.start, r.span.end) : r.refusal;
}

describe("locating a quote in HTML (D56)", () => {
  const cases: [string, string, Quote, string][] = [
    ["plain text", "<p>p99 latency dropped by 18%.</p>", q("18%"), "18%"],
    ["entity decoded", "<p>Tom &amp; Jerry</p>", q("Tom & Jerry"), "Tom &amp; Jerry"],
    ["nbsp entity", "<p>p99&nbsp;latency</p>", q("p99 latency"), "p99&nbsp;latency"],
    ["numeric entity", "<p>caf&#233; time</p>", q("café"), "caf&#233;"],
    ["inside an inline element", "<p><b>p99</b> latency</p>", q("p99"), "p99"],
    [
      "over a whole inline element",
      "<p><b>p99</b> latency</p>",
      q("p99 latency"),
      "<b>p99</b> latency",
    ],
    [
      "nested inline elements",
      "<p>a <em><b>bold</b></em> b</p>",
      q("a bold b"),
      "a <em><b>bold</b></em> b",
    ],
    [
      "part of an element and text outside",
      "<p>x <b>p99 latency</b> today</p>",
      q("latency today"),
      "quote_crosses_markup",
    ],
    [
      "across blocks",
      "<h2>Latency</h2><p>p99 dropped</p>",
      q("Latency p99"),
      "quote_crosses_markup",
    ],
    ["across a line break", "<p>one<br>two</p>", q("one two"), "quote_not_in_source"],
    ["over a comment", "<p>one <!-- x --> two</p>", q("one two"), "quote_crosses_markup"],
    ["inside a script", "<p>a</p><script>var p99 = 1</script>", q("p99"), "quote_not_in_source"],
    ["in an attribute", '<p title="p99">a</p>', q("p99"), "quote_not_in_source"],
    ["twice", "<p>18%</p><p>18%</p>", q("18%"), "quote_ambiguous"],
    ["twice, suffix tells", "<p>18% up</p><p>18% down</p>", q("18%", "", " down"), "18%"],
    ["twice, prefix tells", "<p>was 18%</p><p>is 18%</p>", q("18%", "is "), "18%"],
    ["whitespace collapsed", "<p>p99\n   latency</p>", q("p99 latency"), "p99\n   latency"],
    ["empty quote", "<p>a</p>", q("  "), "quote_not_in_source"],
  ];
  for (const [name, body, quote, want] of cases)
    it(name, () => expect(at("html", body, quote)).toBe(want));

  it("looks only at the anchor's slide", () => {
    const deck =
      '<section class="slide"><h1>Q3</h1><p>18%</p></section><section class="slide"><h1>Q4</h1><p>18%</p></section>';
    expect(at("slides", deck, q("18%"))).toBe("quote_ambiguous");
    const r = locateQuote("slides", deck, q("18%"), 1);
    expect("span" in r && r.span.start).toBe(deck.lastIndexOf("18%"));
    expect(at("slides", deck, q("Q3"), 1)).toBe("quote_not_in_source");
  });
});

describe("locating a quote in Markdown (D56)", () => {
  const cases: [string, string, Quote, string][] = [
    [
      "source as shown",
      "p99 **latency** dropped\n",
      q("**latency** dropped"),
      "**latency** dropped",
    ],
    ["over emphasis markers", "**p99** latency\n", q("p99 latency"), "**p99** latency"],
    ["inside emphasis", "**p99 latency** now\n", q("latency"), "latency"],
    ["cutting emphasis", "x **p99 latency** now\n", q("latency now"), "quote_crosses_markup"],
    ["underscore emphasis", "a _very_ big b\n", q("very big"), "_very_ big"],
    ["code span", "run `make` now\n", q("make now"), "`make` now"],
    ["link text", "see [the report](https://x.test/r) today\n", q("the report"), "the report"],
    [
      "whole link",
      "see [the report](https://x.test/r) today\n",
      q("see the report today"),
      "see [the report](https://x.test/r) today",
    ],
    [
      "link address",
      "see [the report](https://x.test/r) today\n",
      q("x.test"),
      "quote_crosses_markup",
    ],
    ["image", "a ![chart](ast_x) b\n", q("chart"), "quote_crosses_markup"],
    ["entity", "Tom &amp; Jerry\n", q("Tom & Jerry"), "Tom &amp; Jerry"],
    ["escape", "costs 5\\* more\n", q("5* more"), "5\\* more"],
    ["soft line break", "p99 latency\ndropped by 18%\n", q("latency dropped"), "latency\ndropped"],
    ["across paragraphs", "one two\n\nthree four\n", q("two three"), "quote_crosses_markup"],
    ["heading text", "# Q4 latency\n\ntext\n", q("Q4 latency"), "Q4 latency"],
    ["heading marker", "# Q4 latency\n\ntext\n", q("# Q4"), "quote_crosses_markup"],
    ["list item", "- first item\n- second item\n", q("second item"), "second item"],
    [
      "across list items",
      "- first item\n- second item\n",
      q("item second"),
      "quote_crosses_markup",
    ],
    ["table cell", "| a | b |\n| - | - |\n| 18% | 20% |\n", q("20%"), "20%"],
    [
      "across table cells",
      "| a | b |\n| - | - |\n| 18% | 20% |\n",
      q("18% 20%"),
      "quote_crosses_markup",
    ],
    ["code fence", "```\nlet p99 = 1\n```\n", q("p99"), "quote_crosses_markup"],
    ["raw HTML", "a <b>bold</b> c\n", q("a bold c"), "quote_crosses_markup"],
    ["front matter", "---\ntitle: p99\n---\n\nbody\n", q("p99"), "quote_crosses_markup"],
    // Refused places are dropped before ambiguity is judged (rule 2).
    ["link text, not its address", "[example](https://example.com)\n", q("example"), "example"],
    [
      "in text and in a code block: the text",
      "```\nlet p99 = 1\n```\n\np99 is fine\n",
      q("p99"),
      "p99",
    ],
    [
      "every source place refused: the rendered text",
      "![p99 latency](a.png) **p99** latency\n",
      q("p99 latency"),
      "**p99** latency",
    ],
    [
      "comment until its end, blank lines included",
      "<!-- draft\n\np99\n-->\n\np99 ok\n",
      q("p99"),
      "p99",
    ],
    ["only inside a comment", "<!-- draft\n\np99\n-->\n", q("p99"), "quote_crosses_markup"],
  ];
  for (const [name, body, quote, want] of cases)
    it(name, () => expect(at("md", body, quote)).toBe(want));
});

describe("a confirmed span (D56, #220)", () => {
  const body = "<p>x <b>p99 latency</b> today</p><p>next</p>";
  const t = sourceText("html", body);
  const span = (s: string, n = 0) => {
    let i = -1;
    for (let k = 0; k <= n; k++) i = body.indexOf(s, i + 1);
    return { start: i, end: i + s.length };
  };
  it("takes text, or an element whole", () => {
    expect(spanRefusal(t, span("latency"))).toBeNull();
    expect(spanRefusal(t, span("<b>p99 latency</b> today"))).toBeNull();
  });
  it("refuses markup, half elements, two blocks and empty spans", () => {
    expect(spanRefusal(t, span("<b>p99"))).toBe("quote_crosses_markup");
    expect(spanRefusal(t, span("latency</b> today"))).toBe("quote_crosses_markup");
    expect(spanRefusal(t, span("today</p><p>next"))).toBe("quote_crosses_markup");
    expect(spanRefusal(t, { start: 5, end: 5 })).toBe("quote_crosses_markup");
  });
});

describe("where the target is on the live version (#220)", () => {
  const original = "# Q4\n\nIntro.\n\np99 latency dropped by 18% after the cache.\n\nOutro.\n";
  const span = { start: original.indexOf("18%"), end: original.indexOf("18%") + 3 };
  const target = (live: string, quote = q("18%")) =>
    suggestionTarget({ originalKind: "md", original, span, liveKind: "md", live, quote });

  it("has five statuses", () =>
    expect([...SUGGESTION_TARGET_STATUSES]).toEqual([
      "unchanged",
      "moved",
      "changed",
      "ambiguous",
      "missing",
    ]));

  it("unchanged: its lines are untouched, wherever they are now", () => {
    const live = original.replace("Intro.", "Intro, longer.\n\nAnd more.");
    const t = target(live);
    expect(t.status).toBe("unchanged");
    expect(live.slice(t.matches[0]?.start, t.matches[0]?.end)).toBe("18%");
  });

  it("moved: the same paragraph elsewhere, past more lines than it has", () => {
    const para = "p99 latency dropped by 18% after the cache.\n";
    const before = `${para}\nA.\n\nB.\n\nC.\n`;
    const s = { start: before.indexOf("18%"), end: before.indexOf("18%") + 3 };
    const live = `A.\n\nB.\n\nC.\n\n${para}`;
    const t = suggestionTarget({
      originalKind: "md",
      original: before,
      span: s,
      liveKind: "md",
      live,
      quote: q("18%"),
    });
    expect(t.status).toBe("moved");
    expect(live.slice(t.matches[0]?.start, t.matches[0]?.end)).toBe("18%");
    // Moved a short way, the line diff keeps the paragraph and moves the others:
    // then it is `unchanged`, as for merge3, which applies it in place.
    const near = original.replace(`${para}\n`, "").replace("# Q4\n\n", `# Q4\n\n${para}\n`);
    expect(target(near).status).toBe("unchanged");
  });

  it("changed: the paragraph was edited around the quote, or the quote itself", () => {
    const around = original.replace("after the cache", "after the new cache");
    expect(target(around)).toMatchObject({ status: "changed", region: null });
    const words = original.replace("18%", "19%");
    const t = target(words);
    expect(t.status).toBe("changed");
    expect(t.matches).toEqual([]);
    expect(words.slice(t.region?.start, t.region?.end)).toBe(
      "p99 latency dropped by 19% after the cache.\n",
    );
  });

  it("ambiguous: the quote is there several times now", () => {
    const live = original
      .replace("after the cache.", "after the cache.\n\nThen 18% again.")
      .replace("p99", "P99");
    const t = target(live);
    expect(t.status).toBe("ambiguous");
    expect(t.matches).toHaveLength(2);
  });

  it("not unchanged when untouched lines became code, a comment or a script above them", () => {
    for (const opener of ["```\n", "<!-- \n", "<script>\n"]) {
      const live = original.replace("Intro.\n", `Intro.\n\n${opener}`);
      const t = target(live);
      expect(t.status, opener).toBe("missing");
      expect(t.matches, opener).toEqual([]);
    }
    const html = "<p>a</p><p>p99 18% now</p>";
    const s = { start: html.indexOf("18%"), end: html.indexOf("18%") + 3 };
    const t = suggestionTarget({
      originalKind: "html",
      original: html,
      span: s,
      liveKind: "html",
      live: `<script>\n${html}`,
      quote: q("18%"),
    });
    expect(t.status).toBe("missing");
  });

  it("missing: the paragraph was deleted", () => {
    const live = original.replace("p99 latency dropped by 18% after the cache.\n\n", "");
    expect(target(live)).toEqual({ status: "missing", matches: [], region: null });
  });

  it("a confirmed target is applied on the live body, nowhere else", () => {
    const live = original.replace("after the cache", "after the new cache");
    const [m] = target(live).matches;
    expect(m && suggestedBody("md", live, m, "21%")).toBe(live.replace("18%", "21%"));
  });
});
