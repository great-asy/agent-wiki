import { describe, expect, it } from "vitest";
import { merge3 } from "../src/diff/index.js";
import { appliedRefusal, confirmTarget } from "../src/suggestion-apply.js";
import { locateQuote, type Quote, suggestionTarget } from "../src/suggestion-locate.js";
import { type SuggestableKind, suggestedBody } from "../src/suggestions.js";

// What a replacement does outside its span, and which targets an editor may
// confirm (D56, #218, #220).

const q = (exact: string, prefix?: string, suffix?: string): Quote => ({ exact, prefix, suffix });

/** Locate `quote` in `body` and judge `replacement` there. */
function judge(kind: SuggestableKind, body: string, quote: Quote, replacement: string) {
  const r = locateQuote(kind, body, quote);
  if (!("span" in r)) throw new Error(`not located: ${r.refusal}`);
  return appliedRefusal(kind, body, r.span, replacement);
}

describe("a replacement changes nothing outside its span (D56)", () => {
  const bad = "replacement_changes_markup";
  const cases: [string, SuggestableKind, string, Quote, string, string | null][] = [
    // Allowed: text, and markup the replacement holds whole.
    ["plain words", "md", "p99 latency dropped by 18%.\n", q("18%"), "21%", null],
    ["emphasis of its own", "md", "dropped by 18% now\n", q("18%"), "**21%**", null],
    ["a link of its own", "md", "see the report\n", q("the report"), "[it](https://x.test)", null],
    ["inside link text", "md", "see [the report](https://x.test/r)\n", q("report"), "memo", null],
    ["replacing a whole bold", "md", "**p99** latency\n", q("p99 latency"), "p50 latency", null],
    ["deleting the quote", "md", "a very big b\n", q("very "), "", null],
    ["a lone < before a space", "md", "x is 1 now\n", q("is"), "< 2 or", null],
    ["HTML: escaped", "html", "<p>Tom and Jerry</p>", q("and"), "<b>&</b>", null],
    // Refused: tags made with the text around the span.
    ["< + the letters after it", "md", "This is it\n", q("Th"), "<", bad],
    ["the rest of a tag after a <", "md", "a<b c\n", q("b"), "img src=x onerror=alert(1)>", bad],
    // Refused: markers that pair with markup outside the span.
    ["closing an unpaired **", "md", "a **b c\n", q("c"), "c**", bad],
    ["closing an unpaired *", "md", "a *b c\n", q("c"), "c*", bad],
    ["opening a code span with a backtick", "md", "run `x and y\n", q("y"), "y`", bad],
    [
      "ending a link and starting another",
      "md",
      "see [the report](https://x.test/r) today\n",
      q("report"),
      "x](https://evil) [y",
      bad,
    ],
    [
      "breaking a link's text",
      "md",
      "see [the report](https://x.test/r)\n",
      q("report"),
      "x] [y",
      bad,
    ],
    ["a heading made of a line", "md", "Intro text\nmore here\n", q("more"), "# more", bad],
    ["an entity with the text before", "md", "a &amxy b\n", q("xy"), "p;", bad],
    ["HTML: an entity with the text before", "html", "<p>a &amxy b</p>", q("xy"), "p;", bad],
  ];
  for (const [name, kind, body, quote, replacement, want] of cases)
    it(name, () => expect(judge(kind, body, quote, replacement)).toBe(want));

  it("is the same check on the merge's result: the live body at the unchanged target", () => {
    const original = "intro\n\nlatency dropped by 18% now\n\noutro\n";
    const live = original.replace("outro", "outro, revised");
    const span = { start: original.indexOf("18%"), end: original.indexOf("18%") + 3 };
    const t = suggestionTarget({
      originalKind: "md",
      original,
      span,
      liveKind: "md",
      live,
      quote: q("18%"),
    });
    expect(t.status).toBe("unchanged");
    const at = t.matches[0] as { start: number; end: number };
    // merge3 publishes exactly the live body with the replacement at that span.
    const merged = merge3(original, live, suggestedBody("md", original, span, "21%")).text;
    expect(merged).toBe(suggestedBody("md", live, at, "21%"));
    expect(appliedRefusal("md", live, at, "21%")).toBeNull();
    // The same replacement is refused once the live paragraph left a `*` open before it.
    const open = original.replace("latency dropped", "latency *dropped");
    const there = { start: open.indexOf("18%"), end: open.indexOf("18%") + 3 };
    expect(appliedRefusal("md", open, there, "18%*")).toBe("replacement_changes_markup");
  });
});

describe("confirming a target on the live version (#218, #220)", () => {
  const original = "# Q4\n\np99 latency dropped by 18% after the cache.\n\nOutro.\n";
  const span = { start: original.indexOf("18%"), end: original.indexOf("18%") + 3 };
  const confirm = (live: string, target: { start: number; end: number }, quote = q("18%")) =>
    confirmTarget({ originalKind: "md", original, span, liveKind: "md", live, quote, target });
  const at = (body: string, s: string, n = 0) => {
    let i = -1;
    for (let k = 0; k <= n; k++) i = body.indexOf(s, i + 1);
    return { start: i, end: i + s.length };
  };

  it("takes a span whose text is the quote", () => {
    const live = original.replace("after the cache", "after the new cache");
    expect(confirm(live, at(live, "18%"))).toEqual({ span: at(live, "18%"), replaced: null });
  });

  it("takes the quote as rendered: markers it covers whole, whitespace collapsed", () => {
    const live = original
      .replace("18%", "**18%**")
      .replace("after the cache", "after the new cache");
    expect(confirm(live, at(live, "**18%**"))).toEqual({
      span: at(live, "**18%**"),
      replaced: null,
    });
  });

  it("refuses an unrelated span while the quote is still there", () => {
    const live = original.replace("after the cache", "after the new cache");
    expect(confirm(live, at(live, "cache"))).toEqual({ refusal: "target_text_differs" });
    expect(confirm(live, at(live, "Outro."))).toEqual({ refusal: "target_text_differs" });
  });

  it("takes other text inside the region that replaced the quote's lines, and records it", () => {
    const live = original.replace("18%", "19%");
    expect(confirm(live, at(live, "19%"))).toEqual({ span: at(live, "19%"), replaced: "19%" });
    // Outside that region: refused, though the quote is gone.
    expect(confirm(live, at(live, "Outro"))).toEqual({ refusal: "target_text_differs" });
  });

  it("takes other text anywhere when the quote's lines are gone (missing), and records it", () => {
    const live = original.replace("p99 latency dropped by 18% after the cache.\n\n", "");
    expect(confirm(live, at(live, "Outro"))).toEqual({
      span: at(live, "Outro"),
      replaced: "Outro",
    });
  });

  it("refuses markup, half elements and spans outside the body", () => {
    const live = original.replace("18%", "[18%](https://x.test)").replace("cache", "new cache");
    expect(confirm(live, at(live, "x.test"))).toEqual({ refusal: "quote_crosses_markup" });
    expect(confirm(live, at(live, "18%]("))).toEqual({ refusal: "quote_crosses_markup" });
    expect(confirm(live, { start: 0, end: live.length + 1 })).toEqual({
      refusal: "quote_crosses_markup",
    });
  });
});
