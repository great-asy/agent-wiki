import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { ERROR_STATUS } from "../src/errors.js";
import { LANG_TAG, LANG_TAG_INPUT, SEGMENT_KEY } from "../src/lang-tags.js";
import { TRANSLATION_REFUSALS } from "../src/translation-writes.js";
import {
  MAX_SEGMENT_CHARS,
  MAX_TRANSLATION_DOCUMENT_BYTES,
  MAX_TRANSLATION_REQUEST_BYTES,
  MAX_TRANSLATION_SEGMENTS,
  TRANSLATABLE_KINDS,
  TRANSLATION_CONFLICT_REASONS,
  TRANSLATION_OPS,
  TRANSLATION_ORIGINS,
  TRANSLATION_STATUSES,
} from "../src/translations.js";

// The bilingual pages contract (D57): api/openapi.yaml, docs/errors.md and
// migration 0026 agree with core/translations.ts. What the rules do is
// translations.test.ts, translation-align.test.ts and
// translation-segments.test.ts; what the database refuses is
// server/test/migrations.test.ts.

const root = new URL("../../../", import.meta.url);
const spec = parse(readFileSync(new URL("api/openapi.yaml", root), "utf8"));
const errorsDoc = readFileSync(new URL("docs/errors.md", root), "utf8");
const decisions = readFileSync(new URL("docs/DECISIONS.md", root), "utf8");
const migration = readFileSync(
  new URL("packages/server/migrations/0026_translations.sql", root),
  "utf8",
);
const schemas = spec.components.schemas;
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const param = (name: string) => ({ $ref: `#/components/parameters/${name}` });
const response = (name: string) => ({ $ref: `#/components/responses/${name}` });
const op = (path: string, method: string) => spec.paths[path][method];
const T = "/pages/{page_id}/translation";

describe("bilingual pages contract (D57)", () => {
  it("agrees with core on kinds, statuses, origins, ops, keys, tags and limits", () => {
    expect(schemas.TranslatableKind.enum).toEqual([...TRANSLATABLE_KINDS]);
    expect(schemas.TranslationStatus.enum).toEqual([...TRANSLATION_STATUSES]);
    expect(schemas.TranslationOrigin.enum).toEqual([...TRANSLATION_ORIGINS]);
    expect(schemas.TranslationOp.enum).toEqual([...TRANSLATION_OPS]);
    expect(schemas.SegmentKey.pattern).toBe(SEGMENT_KEY.source);
    expect(schemas.LangTag.pattern).toBe(LANG_TAG.source);
    // One tag rule for translations, anchors and `?lang=`: any case in, canonical out.
    expect(schemas.LangTagInput.pattern).toBe(LANG_TAG_INPUT.source);
    expect(schemas.AnchorLang.$ref).toBe("#/components/schemas/LangTagInput");
    expect(spec.components.parameters.LangQuery.schema).toEqual(ref("LangTagInput"));
    expect(schemas.TranslationText.maxLength).toBe(MAX_SEGMENT_CHARS);
    for (const f of ["text", "covers"])
      expect(schemas.PreviousTranslation.properties[f].maxLength).toBe(MAX_SEGMENT_CHARS);
    expect(schemas.TranslationInputSegment.properties.covers.maxLength).toBe(MAX_SEGMENT_CHARS);
    // Sizes: the document has its own 10 MiB; a request's JSON up to 24 MiB.
    const mib = (n: number) => `${n / 1024 / 1024} MiB`;
    expect(schemas.TranslationInput.description).toContain(mib(MAX_TRANSLATION_DOCUMENT_BYTES));
    expect(schemas.TranslationInput.description).toContain(mib(MAX_TRANSLATION_REQUEST_BYTES));
    expect(schemas.TranslationInput.properties.segments.maxItems).toBe(MAX_TRANSLATION_SEGMENTS);
    expect(schemas.TranslationSummary.properties.segments.maximum).toBe(MAX_TRANSLATION_SEGMENTS);
    expect(schemas.TranslationView.properties.segments.maxItems).toBe(MAX_TRANSLATION_SEGMENTS);
    expect(migration).toContain(`CHECK (segments BETWEEN 0 AND ${MAX_TRANSLATION_SEGMENTS})`);
    // `app` can't have a translation; every other kind can.
    expect(
      schemas.PageKind.enum.filter((k: string) => !TRANSLATABLE_KINDS.includes(k as never)),
    ).toEqual(["app"]);
  });

  it("stores one count column per status, adding up to the segments", () => {
    for (const s of TRANSLATION_STATUSES) expect(migration).toContain(`${s}_count`);
    expect(migration).toContain(
      `CHECK (${TRANSLATION_STATUSES.map((s) => `${s}_count`).join(" + ")} = segments)`,
    );
    expect(Object.keys(schemas.TranslationSummary.properties)).toEqual(
      expect.arrayContaining([...TRANSLATION_STATUSES]),
    );
    expect(Object.keys(schemas.TranslationView.properties.counts.properties)).toEqual([
      "segments",
      ...TRANSLATION_STATUSES,
    ]);
  });

  it("is read with canRead and written with canEdit and the write scope, idempotently", () => {
    const get = op(T, "get");
    const post = op(T, "post");
    expect(get.tags).toEqual(["translations"]);
    expect(get.description).toContain("`canRead`");
    expect(get.parameters).toEqual(
      expect.arrayContaining([param("PageIdPath"), param("VersionQuery")]),
    );
    expect(post.description).toContain("`canEdit` and the `write` scope");
    expect(post.parameters).toContainEqual(param("IdempotencyKey"));
    expect(post.requestBody.content["application/json"].schema).toEqual(
      ref("UpdateTranslationRequest"),
    );
    expect(post.responses["409"]).toEqual(response("Conflict"));
    expect(post.responses["201"].content["application/json"].schema).toEqual(
      ref("UpdateTranslationResult"),
    );
  });

  it("updates only against the live base and the expected source, without force (hard rule 4)", () => {
    const req = schemas.UpdateTranslationRequest;
    expect(req.required).toEqual(["base_version", "segments"]);
    expect(req.additionalProperties).toBe(false);
    expect(req.properties.force).toBeUndefined();
    expect(schemas.TranslationSegmentUpdate.required).toEqual(["key", "expect_source", "text"]);
    expect(schemas.ConflictDetails.properties.reason.enum).toEqual(
      expect.arrayContaining([...TRANSLATION_CONFLICT_REASONS, "stale_base"]),
    );
    // source_changed names keys and statuses, never text.
    const item = schemas.ConflictDetails.properties.segments.items;
    expect(Object.keys(item.properties)).toEqual(["key", "status"]);
  });

  it("keeps the single-language path: translation is optional everywhere and nullable", () => {
    expect(schemas.PublishFields.required ?? []).not.toContain("translation");
    expect(schemas.PublishFields.properties.translation.oneOf).toEqual([
      ref("TranslationInput"),
      { type: "null" },
    ]);
    for (const s of ["Version", "Page"]) {
      expect(schemas[s].required).not.toContain("translation");
      expect(schemas[s].properties.translation).toMatchObject(ref("TranslationSummaryOrNull"));
    }
    for (const s of ["TextAnchor", "ElementAnchor"]) {
      expect(schemas[s].required).not.toContain("lang");
      expect(schemas[s].properties.lang).toEqual(ref("AnchorLang"));
      expect(schemas[s].properties.segment).toEqual(ref("AnchorSegment"));
    }
    for (const s of ["PageAnchor", "ImageAnchor", "SlideAnchor"])
      expect(schemas[s].properties.lang).toBeUndefined();
    expect(schemas.KbUpsert.required).not.toContain("translation");
    expect(schemas.SearchHit.required).not.toContain("lang");
    expect(schemas.Rendition.required).not.toContain("lang");
  });

  it("serves the translated body through `lang` on content, rendition, diff and passes", () => {
    for (const path of [
      "/pages/{page_id}/content",
      "/pages/{page_id}/rendition",
      "/pages/{page_id}/diff",
    ])
      expect(op(path, "get").parameters).toContainEqual(param("LangQuery"));
    expect(
      op("/pages/{page_id}/passes", "post").requestBody.content["application/json"].schema
        .properties.lang,
    ).toBeDefined();
  });

  it("answers a language the version doesn't have with the source, not an error", () => {
    const lang = spec.components.parameters.LangQuery.description;
    expect(lang).toContain("single-language version");
    expect(lang).not.toContain("unknown_lang");
    expect(schemas.Rendition.properties.lang.oneOf).toEqual([ref("LangTag"), { type: "null" }]);
    // diff can't compare a translation with a source: that stays an error.
    expect(op("/pages/{page_id}/diff", "get").description).toContain("unknown_lang");
  });

  it("records what a version did to the translation in provenance, server-side", () => {
    const p = schemas.Provenance.properties.translation;
    expect(p.readOnly).toBe(true);
    expect(p.properties.op).toEqual(ref("TranslationOp"));
  });

  it("documents every refusal and conflict reason in docs/errors.md and the spec", () => {
    for (const r of TRANSLATION_REFUSALS) expect(errorsDoc).toContain(`"${r}"`);
    for (const r of TRANSLATION_CONFLICT_REASONS) {
      expect(errorsDoc).toContain(`| \`${r}\` |`);
      expect(errorsDoc).toContain(`"${r}"`);
    }
    const inputDoc = schemas.TranslationInput.description;
    for (const r of TRANSLATION_REFUSALS.filter(
      (r) => !["unknown_segment", "duplicate_segment", "unknown_lang"].includes(r),
    ))
      expect(inputDoc).toContain(`\`${r}\``);
    expect(ERROR_STATUS.conflict).toBe(409);
  });

  it("is written down as D57, proposed, with the points to confirm marked", () => {
    const d57 = decisions.split(/^### /m).find((s) => s.startsWith("D57."));
    expect(d57).toBeDefined();
    expect(d57).toMatch(/Status: \*\*proposed\*\*/);
    expect(d57).toContain("*(to confirm)*");
  });
});
