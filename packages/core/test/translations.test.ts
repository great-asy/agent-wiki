import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAnchor } from "../src/anchors.js";
import type { PageKind } from "../src/rendition/types.js";
import { splitParallel } from "../src/translation-compose.js";
import { translationSegments } from "../src/translation-segments.js";
import {
  applyTranslationUpdate,
  buildTranslation,
  type TranslationInput,
  translationInput,
} from "../src/translation-writes.js";
import {
  canonicalLang,
  composeTranslation,
  serializeTranslationDocument,
  type TranslationDocument,
  translationCounts,
} from "../src/translations.js";

// The rules a publish and a translation update follow (D57): language tags,
// what may be sent, round trips, and refreshing only some paragraphs.

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/translations/${name}`, import.meta.url), "utf8");

const input = (
  texts: (string | null)[],
  over: Partial<TranslationInput> = {},
): TranslationInput => ({
  source_lang: "en",
  target_lang: "zh-CN",
  segments: texts.map((text) => ({ text })),
  ...over,
});

function built(kind: PageKind, body: string, i: TranslationInput): TranslationDocument {
  const r = buildTranslation(kind, body, i, "machine");
  if (!r.ok) throw new Error(JSON.stringify(r.refusal));
  return r.doc;
}

describe("language tags", () => {
  it.each([
    ["en", "en"],
    ["EN", "en"],
    ["zh-cn", "zh-CN"],
    ["zh-hans", "zh-Hans"],
    ["zh-hant-tw", "zh-Hant-TW"],
    ["es-419", "es-419"],
    ["pt-BR", "pt-BR"],
    ["yue", "yue"],
  ])("%s → %s", (tag, want) => {
    expect(canonicalLang(tag)).toBe(want);
  });

  it.each([
    "",
    "e",
    "english",
    "zh_CN",
    "en-",
    "en-US-x-private",
    "de-CH-1996",
    "i-klingon",
    "zh-Hans-CN-x",
  ])("refuses %j", (tag) => {
    expect(canonicalLang(tag)).toBeNull();
  });
});

describe("publishing a translation", () => {
  const body = "# Title\n\nOne.\n\n```\ncode\n```\n\nTwo.\n";

  it("stores one entry per segment, keyed s1…sN, covering the source as published", () => {
    const doc = built("md", body, input(["标题", "一。", null, null]));
    expect(doc).toEqual({
      format: 1,
      source_lang: "en",
      target_lang: "zh-CN",
      next_key: 5,
      segments: [
        {
          key: "s1",
          translation: { text: "标题", covers: "Title", origin: "machine" },
          previous: [],
        },
        {
          key: "s2",
          translation: { text: "一。", covers: "One.", origin: "machine" },
          previous: [],
        },
        { key: "s3", translation: null, previous: [] },
        { key: "s4", translation: null, previous: [] },
      ],
    });
    const segs = translationSegments("md", body);
    expect(translationCounts(segs, doc)).toMatchObject({ current: 2, missing: 1, verbatim: 1 });
  });

  it("keeps a declared older source: the translation is published stale", () => {
    const doc = built("md", "One.\n", {
      ...input([]),
      segments: [{ text: "一。", covers: "One  ", origin: "human" }],
    });
    expect(doc.segments[0]?.translation).toEqual({ text: "一。", covers: "One", origin: "human" });
    expect(translationCounts(translationSegments("md", "One.\n"), doc).stale).toBe(1);
  });

  it.each<[string, PageKind, string, TranslationInput, object]>([
    ["an app page", "app", "{}", input([]), { reason: "unsupported_kind", field: "kind" }],
    [
      "a bad source tag",
      "md",
      "A\n",
      input(["a"], { source_lang: "english" }),
      { reason: "invalid_lang", field: "translation.source_lang" },
    ],
    [
      "a bad target tag",
      "md",
      "A\n",
      input(["a"], { target_lang: "zh_CN" }),
      { reason: "invalid_lang", field: "translation.target_lang" },
    ],
    [
      "the same language twice",
      "md",
      "A\n",
      input(["a"], { target_lang: "EN" }),
      { reason: "same_lang" },
    ],
    [
      "too few segments",
      "md",
      "A\n\nB\n",
      input(["a"]),
      { reason: "segment_count", expected: 2, got: 1 },
    ],
    [
      "too many segments",
      "md",
      "A\n",
      input(["a", "b"]),
      { reason: "segment_count", expected: 1, got: 2 },
    ],
    [
      "a translated code block",
      "md",
      "```\nx\n```\n",
      input(["y"]),
      { reason: "verbatim_segment", at: [0] },
    ],
    ["a blank translation", "md", "A\n", input(["  "]), { reason: "empty_text", at: [0] }],
    [
      "a translation that adds a block",
      "md",
      "A\n\nB\n",
      input(["a\n\nc", "b"]),
      { reason: "segment_structure", at: [0] },
    ],
  ])("refuses %s", (_n, kind, body, i, want) => {
    const r = buildTranslation(kind, body, i, "machine");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.refusal).toMatchObject(want);
  });

  it("keeps the live version's keys when a whole translation is sent again", () => {
    const v1 = "A\n\nB\n";
    const doc1 = built("md", v1, input(["a", "b"]));
    const v2 = "N\n\nA\n\nB\n";
    const r = buildTranslation("md", v2, input(["n", "a", "b"]), "machine", {
      segments: translationSegments("md", v1),
      doc: doc1,
    });
    if (!r.ok) throw new Error();
    expect(r.doc.segments.map((s) => s.key)).toEqual(["s3", "s1", "s2"]);
  });

  it.each([
    ["md", "report.md", "report.zh-CN.md"],
    ["slides", "deck.html", "deck.zh-CN.html"],
  ] as const)(
    "round-trips the %s fixture: file → document → file, and document → same bytes",
    (kind, src, dst) => {
      const source = fixture(src);
      const split = splitParallel(kind, source, fixture(dst));
      if (!split.ok) throw new Error();
      const doc = built(kind, source, input(split.texts));
      const segments = translationSegments(kind, source);
      expect(composeTranslation(source, segments, doc)).toBe(fixture(dst));
      // Publishing back what `?format=document` gives, on an unchanged body, stores the same bytes (§7.7).
      const again = buildTranslation(kind, source, translationInput(doc), "human", {
        segments,
        doc,
      });
      if (!again.ok) throw new Error();
      expect(serializeTranslationDocument(again.doc)).toBe(serializeTranslationDocument(doc));
    },
  );
});

describe("updating some segments", () => {
  const body = "A\n\nB\n\nC\n\n```\nx\n```\n";
  const base = () => built("md", body, input(["a", "b", null, null]));

  it("changes only the named segments, against their current source", () => {
    const doc = { ...base() };
    doc.segments = doc.segments.map((s, i) =>
      i === 0 && s.translation ? { ...s, translation: { ...s.translation, origin: "human" } } : s,
    );
    const r = applyTranslationUpdate(
      "md",
      body,
      doc,
      [{ key: "s3", expect_source: "C", text: "c" }],
      "machine",
    );
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.changed).toEqual(["s3"]);
    expect(r.doc.segments[0]).toEqual(doc.segments[0]); // the human one untouched
    expect(r.doc.segments[2]?.translation).toEqual({ text: "c", covers: "C", origin: "machine" });
  });

  it("refreshes a stale segment and clears a translation", () => {
    const doc = base();
    const edited = "A\n\nB2\n\nC\n\n```\nx\n```\n";
    const carried = buildTranslation("md", edited, translationInput(doc), "machine", {
      segments: translationSegments("md", body),
      doc,
    });
    if (!carried.ok) throw new Error();
    const r = applyTranslationUpdate(
      "md",
      edited,
      carried.doc,
      [
        { key: "s2", expect_source: "B2", text: "b2", origin: "human" },
        { key: "s1", expect_source: "A", text: null },
      ],
      "machine",
    );
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(translationCounts(translationSegments("md", edited), r.doc)).toMatchObject({
      current: 1,
      stale: 0,
      missing: 2,
    });
  });

  it("is a no-op when the text is already there", () => {
    const r = applyTranslationUpdate(
      "md",
      body,
      base(),
      [{ key: "s1", expect_source: "A", text: "a" }],
      "machine",
    );
    expect(r.ok && r.changed).toEqual([]);
  });

  it("answers source_changed, all or nothing, naming keys and statuses but no text", () => {
    const r = applyTranslationUpdate(
      "md",
      body,
      base(),
      [
        { key: "s1", expect_source: "A", text: "a!" },
        { key: "s2", expect_source: "B (older)", text: "b!" },
      ],
      "machine",
    );
    expect(r).toEqual({
      ok: false,
      conflict: { reason: "source_changed", segments: [{ key: "s2", status: "current" }] },
    });
  });

  it.each<[string, { key: string; expect_source: string; text: string | null }[], object]>([
    [
      "an unknown key",
      [{ key: "s9", expect_source: "A", text: "a" }],
      { reason: "unknown_segment", at: ["s9"] },
    ],
    [
      "a key twice",
      [
        { key: "s1", expect_source: "A", text: "a" },
        { key: "s1", expect_source: "A", text: "b" },
      ],
      { reason: "duplicate_segment" },
    ],
    [
      "a code block",
      [{ key: "s4", expect_source: "```", text: "y" }],
      { reason: "verbatim_segment", at: ["s4"] },
    ],
    ["a blank text", [{ key: "s1", expect_source: "A", text: " " }], { reason: "empty_text" }],
    [
      "a text that adds a block",
      [{ key: "s1", expect_source: "A", text: "a\n\nz" }],
      { reason: "segment_structure", at: ["s1"] },
    ],
  ])("refuses %s", (_n, updates, want) => {
    const r = applyTranslationUpdate("md", body, base(), updates, "machine");
    expect(r.ok).toBe(false);
    if (!r.ok && "refusal" in r) expect(r.refusal).toMatchObject(want);
    else throw new Error("expected a refusal");
  });
});

describe("anchors on a translation", () => {
  it("accepts lang and segment on text and element anchors", () => {
    expect(
      parseAnchor({ type: "text", quote: { exact: "延迟" }, lang: "zh-CN", segment: "s12" }),
    ).toEqual({ type: "text", quote: { exact: "延迟" }, lang: "zh-CN", segment: "s12" });
    expect(parseAnchor({ type: "element", css: "p", tag: "p", lang: "ja" })).toMatchObject({
      lang: "ja",
    });
    expect(
      parseAnchor({
        type: "slide",
        index: 1,
        anchor: { type: "text", quote: { exact: "x" }, lang: "fr" },
      }),
    ).toMatchObject({ anchor: { lang: "fr" } });
  });

  it.each([
    { type: "text", quote: { exact: "x" }, lang: "zh-cn" },
    { type: "text", quote: { exact: "x" }, lang: "" },
    { type: "text", quote: { exact: "x" }, segment: "12" },
    { type: "text", quote: { exact: "x" }, segment: "s0" },
    { type: "image", src: "ast_x", lang: "fr" },
    { type: "page", lang: "fr" },
  ])("refuses %j", (a) => {
    expect(parseAnchor(a)).toBeNull();
  });
});
