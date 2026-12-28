import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { merge3 } from "../src/diff/index.js";
import { MERGE_STATUSES } from "../src/forks.js";
import { ID_PREFIXES } from "../src/ids.js";
import {
  nextSuggestionState,
  replacementRefusal,
  replacementSource,
  SUGGESTABLE_KINDS,
  SUGGESTION_ANCHOR_REFUSALS,
  SUGGESTION_DECISION_NOTE_MAX,
  SUGGESTION_REPLACEMENT_MAX,
  SUGGESTION_REPLACEMENT_REFUSALS,
  SUGGESTION_STATES,
  type SuggestionAction,
  type SuggestionState,
  suggestedBody,
  suggestionQuote,
} from "../src/suggestions.js";

// The suggested-edit contract (D56): api/openapi.yaml, docs/errors.md and
// migration 0025 agree with core/suggestions.ts. What the predicates allow is
// permissions-suggestions.test.ts; what the database refuses is
// server/test/migrations.test.ts.

const root = new URL("../../../", import.meta.url);
const spec = parse(readFileSync(new URL("api/openapi.yaml", root), "utf8"));
const errorsDoc = readFileSync(new URL("docs/errors.md", root), "utf8");
const migration = readFileSync(
  new URL("packages/server/migrations/0025_suggestions.sql", root),
  "utf8",
);
const schemas = spec.components.schemas;
const paths = spec.paths;
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const param = (name: string) => ({ $ref: `#/components/parameters/${name}` });
const header = (name: string) => ({ $ref: `#/components/headers/${name}` });
const response = (name: string) => ({ $ref: `#/components/responses/${name}` });

type Example = { value: { error: { code: string; details: Record<string, unknown> } } };
type Response = {
  $ref?: string;
  headers?: Record<string, unknown>;
  content?: Record<string, { schema?: unknown; examples?: Record<string, Example> }>;
};
type Operation = {
  description: string;
  parameters?: { $ref?: string }[];
  responses: Record<string, Response>;
  requestBody?: { content: Record<string, { schema: Record<string, unknown> }> };
};
const SG = "/suggestions/{suggestion_id}";
const op = (path: string, method: string): Operation => paths[path][method];
const OPS: [string, Operation][] = [
  ["GET /pages/{page_id}/suggestions", op("/pages/{page_id}/suggestions", "get")],
  ["POST /pages/{page_id}/suggestions", op("/pages/{page_id}/suggestions", "post")],
  ["GET …", op(SG, "get")],
  ["GET …/compare", op(`${SG}/compare`, "get")],
  ["POST …/accept", op(`${SG}/accept`, "post")],
  ["POST …/decline", op(`${SG}/decline`, "post")],
  ["POST …/withdraw", op(`${SG}/withdraw`, "post")],
];
const WRITES = OPS.filter(([n]) => n.startsWith("POST"));
/** Line and paragraph separators, which also break a line. */
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const examples = (o: Operation, status: string) =>
  o.responses[status]?.content?.["application/json"]?.examples ?? {};
const flat = (t: string) => t.replace(/\s+/g, " ");

describe("suggested-edit contract (D56)", () => {
  it("agrees with core and the migration on states, kinds, limits and the id", () => {
    expect(schemas.SuggestionState.enum).toEqual([...SUGGESTION_STATES]);
    expect(schemas.SuggestableKind.enum).toEqual([...SUGGESTABLE_KINDS]);
    expect(schemas.SuggestionReplacement.maxLength).toBe(SUGGESTION_REPLACEMENT_MAX);
    expect(schemas.SuggestionDecisionNote.maxLength).toBe(SUGGESTION_DECISION_NOTE_MAX);
    expect(schemas.SuggestionId.pattern).toBe(`^${ID_PREFIXES.suggestion}_[0-9a-hjkmnp-tv-z]{12}$`);
    expect(schemas.SuggestionComparison.properties.status.enum).toEqual([...MERGE_STATUSES]);
    const check = /state\s+TEXT NOT NULL CHECK \(state IN \(([^)]*)\)\)/.exec(migration)?.[1];
    expect(check?.split(",").map((s) => s.trim().replace(/'/g, ""))).toEqual([
      ...SUGGESTION_STATES,
    ]);
    expect(migration).toMatch(
      /CREATE UNIQUE INDEX suggestions_thread ON suggestions \(thread_id\)/,
    );
  });

  it("binds a suggestion to a root of its page and to versions of that page, in the schema", () => {
    const sql = migration.replace(/\s+/g, " ");
    expect(sql).toContain(
      "CREATE UNIQUE INDEX comments_root_version ON comments (page_id, id, anchor_version_id)",
    );
    expect(sql).toContain(
      "FOREIGN KEY (page_id, thread_id, version_id) REFERENCES comments (page_id, id, anchor_version_id)",
    );
    expect(sql).toContain("FOREIGN KEY (page_id, version_id) REFERENCES versions (page_id, id)");
    expect(sql).toContain(
      "FOREIGN KEY (page_id, result_version_id) REFERENCES versions (page_id, id)",
    );
  });

  it("names a CLI command for every operation", () => {
    for (const [name, o] of OPS)
      expect(o.description, name).toMatch(/CLI `awiki (suggest|suggestions|suggestion) /);
    expect(op("/pages/{page_id}/suggestions", "post").description).toContain(
      "awiki suggest <page>[@version]",
    );
  });

  it("takes an Idempotency-Key on every write and says when it replayed", () => {
    for (const [name, o] of WRITES) {
      expect(o.parameters, name).toContainEqual(param("IdempotencyKey"));
      expect(o.responses["422"], name).toEqual(response("IdempotencyKeyReused"));
      const ok = Object.entries(o.responses).filter(([s]) => /^2/.test(s));
      expect(ok.length, name).toBeGreaterThan(0);
      for (const [status, r] of ok)
        expect(r.headers?.["Idempotent-Replayed"], `${name} ${status}`).toEqual(
          header("IdempotentReplayed"),
        );
    }
  });

  it("creates a thread with the suggestion: a text quote, a version, one line of replacement", () => {
    const req = schemas.CreateSuggestionRequest;
    expect(req.additionalProperties).toBe(false);
    expect(req.required).toEqual(["anchor", "replacement"]);
    expect(Object.keys(req.properties).sort()).toEqual([
      "anchor",
      "body",
      "replacement",
      "version",
    ]);
    expect(req.properties.anchor).toEqual(ref("SuggestionAnchor"));
    expect(schemas.SuggestionAnchor.oneOf).toEqual([ref("TextAnchor"), ref("SlideTextAnchor")]);
    expect(schemas.SlideTextAnchor.required).toEqual(["type", "index", "anchor"]);
    expect(schemas.SlideTextAnchor.properties.anchor).toEqual(ref("TextAnchor"));
    const line = new RegExp(schemas.SuggestionReplacement.pattern);
    expect(line.test("")).toBe(true);
    expect(line.test("dropped by 21%")).toBe(true);
    for (const bad of ["a\nb", "a\rb", `a${LS}b`])
      expect(line.test(bad), JSON.stringify(bad)).toBe(false);
    expect(schemas.CreateSuggestionResult.required).toEqual(["suggestion", "thread"]);
    expect(schemas.CreateSuggestionResult.properties.thread).toMatchObject(ref("Comment"));
    // The create answers say what can't be suggested on, with a reason core knows.
    const ex = examples(op("/pages/{page_id}/suggestions", "post"), "400");
    expect(Object.keys(ex).length).toBeGreaterThan(0);
    for (const [name, e] of Object.entries(ex)) {
      expect(e.value.error.code, name).toBe("invalid_argument");
      expect(SUGGESTION_ANCHOR_REFUSALS as readonly unknown[]).toContain(
        e.value.error.details.reason,
      );
    }
  });

  it("shows the suggestion to readers, tied to one version and span, accepted exactly with a result", () => {
    const s = schemas.Suggestion;
    expect(s.additionalProperties).toBe(false);
    for (const k of ["version", "source", "replacement", "thread", "author", "result", "kind"])
      expect(s.required, k).toContain(k);
    expect(s.properties.version).toMatchObject(ref("VersionRef"));
    expect(s.properties.source).toEqual(ref("SourceSpan"));
    expect(s.properties.replacement.oneOf).toEqual([
      ref("SuggestionReplacement"),
      { type: "null" },
    ]);
    expect(s.if).toEqual({ required: ["state"], properties: { state: { const: "accepted" } } });
    expect(s.then.properties.result).toEqual(ref("VersionRef"));
    expect(s.else.properties.result).toEqual({ type: "null" });
    // A thread carries its suggestion; not required until the feature sends it.
    const thread = schemas.Thread.allOf[1];
    expect(thread.properties.suggestion.oneOf).toEqual([ref("Suggestion"), { type: "null" }]);
    expect(thread.required).not.toContain("suggestion");
  });

  it("accepts onto the live version the editor compared with, without force", () => {
    const req = schemas.AcceptSuggestionRequest;
    expect(req.required).toEqual(["base_version"]);
    expect(req.additionalProperties).toBe(false);
    expect(req.properties).not.toHaveProperty("force");
    expect(req.properties).not.toHaveProperty("replacement");
    expect(req.properties).not.toHaveProperty("content");
    expect(req.properties.base_version).toMatchObject(ref("VersionId"));
    const accept = op(`${SG}/accept`, "post");
    expect(Object.keys(accept.responses)).toEqual(expect.arrayContaining(["200", "201", "409"]));
    const ex = examples(accept, "409");
    expect(ex.stale_base?.value.error.details.reason).toBe("stale_base");
    expect(ex.merge_conflict?.value.error.details).toMatchObject({
      reason: "merge_conflict",
      suggestion: { state: "open" },
    });
    expect(ex.merge_conflict?.value.error.details.conflicts).toBeGreaterThan(0);
    expect(ex.merge_conflict?.value.error.details).not.toHaveProperty("proposal");
    expect(ex.suggestion_state?.value.error.details).toMatchObject({
      reason: "suggestion_state",
      suggestion: { state: "accepted", result: { number: 5 } },
    });
    expect(flat(accept.description)).toContain("never a second version");
    for (const decide of [op(`${SG}/decline`, "post"), op(`${SG}/withdraw`, "post")])
      expect(decide.responses["409"]).toEqual(response("Conflict"));
  });

  it("records the suggestion in the new version's provenance, and nothing else of it", () => {
    expect(schemas.Provenance.properties.suggestion).toMatchObject({
      ...ref("SuggestionId"),
      readOnly: true,
    });
  });

  it("keeps quote, replacement and notes out of events", () => {
    const data = schemas.SuggestionEventData;
    expect(data.additionalProperties).toBe(false);
    expect(Object.keys(data.properties).sort()).toEqual(
      ["original", "page", "result", "state", "suggestion", "thread"].sort(),
    );
    for (const k of Object.keys(data.properties))
      expect(k).not.toMatch(/quote|replacement|note|body|title|text/);
    expect(schemas.Event.properties.data.oneOf).toContainEqual(ref("SuggestionEventData"));
    expect(schemas.EventType.enum).toEqual(
      expect.arrayContaining(["suggestion.created", "suggestion.updated"]),
    );
  });

  it("adds the two notification kinds, never with the replacement", () => {
    const n = schemas.Notification;
    expect(n.properties.kind.enum).toEqual(
      expect.arrayContaining(["suggestion", "suggestion_result"]),
    );
    expect(n.required).not.toContain("suggestion");
    expect(n.properties.suggestion.oneOf[0].properties.id).toEqual(ref("SuggestionId"));
    expect(flat(n.properties.suggestion.description)).toContain("never the replacement");
  });

  it("lists the new reasons in the spec and in docs/errors.md", () => {
    expect(schemas.ConflictDetails.properties.reason.enum).toContain("suggestion_state");
    expect(errorsDoc).toContain("| `suggestion_state` |");
    expect(schemas.ConflictDetails.properties.suggestion.properties.id).toEqual(
      ref("SuggestionId"),
    );
    for (const r of [...SUGGESTION_ANCHOR_REFUSALS, ...SUGGESTION_REPLACEMENT_REFUSALS])
      expect(errorsDoc, r).toContain(`"${r}"`);
    expect(errorsDoc).toContain('\\| "author" \\|');
    expect(schemas.ForbiddenDetails.properties.need.description).toContain("`author`");
  });
});

describe("what a suggestion changes (D56)", () => {
  it("closes only an open suggestion, for good", () => {
    const actions: SuggestionAction[] = ["accept", "decline", "withdraw"];
    const want: Record<SuggestionAction, SuggestionState> = {
      accept: "accepted",
      decline: "declined",
      withdraw: "withdrawn",
    };
    for (const a of actions) {
      expect(nextSuggestionState("open", a)).toBe(want[a]);
      for (const s of SUGGESTION_STATES.filter((x) => x !== "open"))
        expect(nextSuggestionState(s, a), `${s} ${a}`).toBeNull();
    }
  });

  it("is made on a text quote only, and on one slide when the quote is in a slide", () => {
    const quote = { type: "text" as const, quote: { exact: "18%" } };
    expect(suggestionQuote(quote)).toEqual({ quote, slide: null });
    expect(suggestionQuote({ type: "slide", index: 2, anchor: quote })).toEqual({
      quote,
      slide: 2,
    });
    expect(suggestionQuote({ type: "slide", index: 2 })).toBeNull();
    expect(
      suggestionQuote({ type: "slide", index: 2, anchor: { type: "image", src: "ast_x" } }),
    ).toBeNull();
    expect(suggestionQuote({ type: "page" })).toBeNull();
    expect(suggestionQuote({ type: "element", css: "tr", tag: "tr" })).toBeNull();
    expect(suggestionQuote({ type: "image", src: "ast_x" })).toBeNull();
  });

  it("refuses a replacement that changes nothing or spans lines; empty deletes", () => {
    expect(replacementRefusal("18%", "18%")).toBe("no_changes");
    expect(replacementRefusal("18%", "21%\n")).toBe("multiline_replacement");
    expect(replacementRefusal("18%", "a\r\nb")).toBe("multiline_replacement");
    expect(replacementRefusal("18%", `a${PS}b`)).toBe("multiline_replacement");
    expect(replacementRefusal("18%", "")).toBeNull();
    expect(replacementRefusal("18%", "21%")).toBeNull();
  });

  it("never adds markup to an HTML page, and inserts Markdown as written", () => {
    const evil = `<img src=x onerror="alert(1)"> & more`;
    expect(replacementSource("html", evil)).toBe(`&lt;img src=x onerror="alert(1)"&gt; &amp; more`);
    expect(replacementSource("slides", "<b>")).toBe("&lt;b&gt;");
    expect(replacementSource("md", "**21%**")).toBe("**21%**");
  });

  it("applies the replacement at the stored span of the original body", () => {
    const md = "# Q4\n\np99 latency dropped by 18% after the cache.\n";
    const start = md.indexOf("18%");
    expect(suggestedBody("md", md, { start, end: start + 3 }, "21%")).toBe(
      "# Q4\n\np99 latency dropped by 21% after the cache.\n",
    );
    const html = "<p>Tom &amp; Jerry</p>";
    const at = html.indexOf("Jerry");
    expect(suggestedBody("html", html, { start: at, end: at + 5 }, "<Spike>")).toBe(
      "<p>Tom &amp; &lt;Spike&gt;</p>",
    );
    for (const bad of [
      { start: 3, end: 3 },
      { start: -1, end: 2 },
      { start: 0, end: html.length + 1 },
      { start: 0.5, end: 2 },
    ])
      expect(() => suggestedBody("html", html, bad, "x"), JSON.stringify(bad)).toThrow(RangeError);
  });

  it("merges onto a newer live version with the original as base, and never over an edit of the same lines", () => {
    const original = "intro\n\nlatency dropped by 18%.\n\noutro\n";
    const start = original.indexOf("18%");
    const suggested = suggestedBody("md", original, { start, end: start + 3 }, "21%");
    // The page changed elsewhere since: the suggestion still applies (clean).
    const elsewhere = original.replace("outro", "outro, revised");
    const clean = merge3(original, elsewhere, suggested);
    expect(clean.clean).toBe(true);
    expect(clean.text).toBe("intro\n\nlatency dropped by 21%.\n\noutro, revised\n");
    // Still the original: the suggested body as it is (fast forward).
    expect(merge3(original, original, suggested).text).toBe(suggested);
    // The same line changed since: a conflict, so accept is `409 merge_conflict`.
    const same = original.replace("18%", "19%");
    const conflict = merge3(original, same, suggested);
    expect(conflict.clean).toBe(false);
    expect(conflict.conflicts).toHaveLength(1);
    // The live version already reads as suggested: unchanged.
    expect(merge3(original, suggested, suggested).text).toBe(suggested);
  });
});
