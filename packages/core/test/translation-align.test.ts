import { describe, expect, it } from "vitest";
import { carryTranslation } from "../src/translation-align.js";
import { translationSegments } from "../src/translation-segments.js";
import { buildTranslation } from "../src/translation-writes.js";
import {
  type TranslationDocument,
  translationCounts,
  translationStatus,
} from "../src/translations.js";

// Carrying a translation over a source edit (D57, "Alignment"), and the
// freshness that follows from it. Bodies are Markdown paragraphs written as
// arrays; each paragraph P is translated as "t:P".

const md = (paras: string[]) => `${paras.join("\n\n")}\n`;

function translated(paras: string[], origin: "human" | "machine" = "machine"): TranslationDocument {
  const body = md(paras);
  const built = buildTranslation(
    "md",
    body,
    {
      source_lang: "en",
      target_lang: "zh-CN",
      segments: paras.map((p) => ({ text: p.startsWith("```") ? null : `t:${p}` })),
    },
    origin,
  );
  if (!built.ok) throw new Error(JSON.stringify(built.refusal));
  return built.doc;
}

/** Carry `before`'s translation to `after`: [key, status, translation, previous texts] per segment. */
function carry(before: string[], after: string[], doc = translated(before)) {
  const a = translationSegments("md", md(before));
  const b = translationSegments("md", md(after));
  const out = carryTranslation(a, doc, b);
  return {
    rows: b.map((s, i) => {
      const slot = out.doc.segments[i];
      if (!slot) throw new Error("no slot");
      return [
        slot.key,
        translationStatus(s, slot),
        slot.translation?.text ?? null,
        slot.previous.map((p) => p.text),
      ];
    }),
    report: out.report,
    doc: out.doc,
    segments: b,
  };
}

describe("carrying a translation forward", () => {
  it("keeps everything current when nothing changed", () => {
    const { rows, report } = carry(["A", "B"], ["A", "B"]);
    expect(rows).toEqual([
      ["s1", "current", "t:A", []],
      ["s2", "current", "t:B", []],
    ]);
    expect(report).toMatchObject({ kept: 2, edited: 0, inserted: 0, deleted: 0, ambiguous: 0 });
  });

  it("marks only the edited paragraph stale, keeping its key and old translation", () => {
    const { rows } = carry(["A", "B", "C", "D"], ["A", "B2", "C", "D"]);
    expect(rows).toEqual([
      ["s1", "current", "t:A", []],
      ["s2", "stale", "t:B", []],
      ["s3", "current", "t:C", []],
      ["s4", "current", "t:D", []],
    ]);
  });

  it("ignores reflowed whitespace", () => {
    const { rows } = carry(["One two"], ["One\ntwo"]);
    expect(rows).toEqual([["s1", "current", "t:One two", []]]);
  });

  it("makes an inserted paragraph missing, with a new key", () => {
    const { rows, report } = carry(["A", "B"], ["A", "N", "B"]);
    expect(rows).toEqual([
      ["s1", "current", "t:A", []],
      ["s3", "missing", null, []],
      ["s2", "current", "t:B", []],
    ]);
    expect(report.inserted).toBe(1);
  });

  it("drops a deleted paragraph's entry and never reuses its key", () => {
    const first = carry(["A", "B", "C"], ["A", "C"]);
    expect(first.rows).toEqual([
      ["s1", "current", "t:A", []],
      ["s3", "current", "t:C", []],
    ]);
    expect(first.report.deleted).toBe(1);
    const again = carryTranslation(
      first.segments,
      first.doc,
      translationSegments("md", md(["A", "B", "C"])),
    );
    expect(again.doc.segments.map((s) => s.key)).toEqual(["s1", "s4", "s3"]);
  });

  it("follows a moved paragraph: a move alone is never stale", () => {
    const { rows, report } = carry(["A", "B", "C", "D"], ["C", "A", "B", "D"]);
    expect(rows).toEqual([
      ["s3", "current", "t:C", []],
      ["s1", "current", "t:A", []],
      ["s2", "current", "t:B", []],
      ["s4", "current", "t:D", []],
    ]);
    expect(report.moved).toBe(1);
  });

  it("follows a move and an edit made together", () => {
    const { rows } = carry(["A", "B", "C"], ["C", "A", "B2"]);
    expect(rows).toEqual([
      ["s3", "current", "t:C", []],
      ["s1", "current", "t:A", []],
      ["s2", "stale", "t:B", []],
    ]);
  });

  it("doesn't guess at a split: ambiguous, with the old translation as previous", () => {
    const { rows, report } = carry(["A", "B C", "D"], ["A", "B", "C", "D"]);
    expect(rows).toEqual([
      ["s1", "current", "t:A", []],
      ["s4", "ambiguous", null, ["t:B C"]],
      ["s5", "ambiguous", null, ["t:B C"]],
      ["s3", "current", "t:D", []],
    ]);
    expect(report.ambiguous).toBe(2);
  });

  it("doesn't guess at a join", () => {
    const { rows } = carry(["A", "B", "C", "D"], ["A", "B C", "D"]);
    expect(rows).toEqual([
      ["s1", "current", "t:A", []],
      ["s5", "ambiguous", null, ["t:B", "t:C"]],
      ["s4", "current", "t:D", []],
    ]);
  });

  it("doesn't guess at a regrouping (2 into 3)", () => {
    const { rows } = carry(["A", "B", "C", "Z"], ["A", "X", "Y", "W", "Z"]);
    expect(rows.map((r) => r[1])).toEqual([
      "current",
      "ambiguous",
      "ambiguous",
      "ambiguous",
      "current",
    ]);
    expect(rows[1]?.[3]).toEqual(["t:B", "t:C"]);
  });

  it("pairs repeated paragraphs in order", () => {
    const { rows } = carry(["Same", "X", "Same"], ["Same", "Y", "Same"]);
    expect(rows).toEqual([
      ["s1", "current", "t:Same", []],
      ["s2", "stale", "t:X", []],
      ["s3", "current", "t:Same", []],
    ]);
  });

  it("keeps a human translation exactly, current or stale", () => {
    const doc = translated(["A", "B"], "human");
    const { doc: out } = carry(["A", "B"], ["A", "B2"], doc);
    expect(out.segments.map((s) => s.translation?.origin)).toEqual(["human", "human"]);
  });

  it("keeps a stale translation stale until it is redone, however often the page changes", () => {
    const one = carry(["A", "B"], ["A", "B2"]);
    const two = carryTranslation(
      one.segments,
      one.doc,
      translationSegments("md", md(["Z", "A", "B2"])),
    );
    const segs = translationSegments("md", md(["Z", "A", "B2"]));
    expect(segs.map((s, i) => translationStatus(s, two.doc.segments[i] as never))).toEqual([
      "missing",
      "current",
      "stale",
    ]);
  });

  it("treats a changed code block as new code: verbatim, new key, no entry", () => {
    const { rows } = carry(["A", "```\nx\n```"], ["A", "```\ny\n```"]);
    expect(rows).toEqual([
      ["s1", "current", "t:A", []],
      ["s3", "verbatim", null, []],
    ]);
  });

  it("treats an edit next to an insertion as ambiguous: it can't tell an edit from a split", () => {
    const { rows } = carry(["A", "B", "C"], ["A", "B2", "N", "C"]);
    expect(rows.map((r) => r[1])).toEqual(["current", "ambiguous", "ambiguous", "current"]);
    expect(rows[1]?.[3]).toEqual(["t:B"]);
  });

  it("counts statuses for a version", () => {
    const { doc, segments } = carry(
      ["A", "B", "C", "```\nx\n```"],
      ["A", "B2", "C", "N", "```\nx\n```"],
    );
    expect(translationCounts(segments, doc)).toEqual({
      segments: 5,
      current: 2,
      stale: 1,
      missing: 1,
      ambiguous: 0,
      verbatim: 1,
    });
  });
});
