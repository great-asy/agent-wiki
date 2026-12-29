import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { merge3 } from "../src/diff/index.js";
import { MERGE_STATUSES } from "../src/forks.js";
import { ID_PREFIXES } from "../src/ids.js";
import { SUGGESTION_TARGET_STATUSES } from "../src/suggestion-locate.js";
import {
  decisionNoteRefusal,
  nextSuggestionState,
  replacementRefusal,
  replacementSource,
  SUGGESTABLE_KINDS,
  SUGGESTION_ANCHOR_REFUSALS,
  SUGGESTION_CONFLICT_REASONS,
  SUGGESTION_DECISION_NOTE_MAX,
  SUGGESTION_REPLACEMENT_MAX,
  SUGGESTION_REPLACEMENT_REFUSALS,
  SUGGESTION_STATES,
  SUGGESTION_TARGET_REFUSALS,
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
    expect(schemas.SuggestionComparison.properties.status.oneOf[0].enum).toEqual([
      ...MERGE_STATUSES,
    ]);
    expect(schemas.SuggestionTargetStatus.enum).toEqual([...SUGGESTION_TARGET_STATUSES]);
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
    expect(sql).toContain(
      "FOREIGN KEY (page_id, target_version_id) REFERENCES versions (page_id, id)",
    );
  });

  it("clears the replacement in storage, and needs a reason to decline, in the schema", () => {
    const sql = migration.replace(/\s+/g, " ");
    // Nullable, so deleting the root can clear it; never null while open.
    expect(sql).toMatch(/ replacement TEXT, /);
    expect(sql).toContain("CHECK (replacement IS NOT NULL OR state <> 'open')");
    // The backstop trims a literal line feed, space and tab (portable TRIM(X, Y)); `\S` is the API's.
    expect(migration).toContain(
      "CHECK (state <> 'declined' OR (decision_note IS NOT NULL AND TRIM(decision_note, '\n \t') <> ''))",
    );
    expect(sql).toContain("CHECK (target_version_id IS NULL OR state = 'accepted')");
    expect(sql).toContain("CHECK (target_text IS NULL OR target_version_id IS NOT NULL)");
    // The API's limits, in the schema too.
    expect(sql).toContain(
      `CHECK (replacement IS NULL OR LENGTH(replacement) <= ${SUGGESTION_REPLACEMENT_MAX})`,
    );
    expect(sql).toContain(
      `CHECK (decision_note IS NULL OR LENGTH(decision_note) <= ${SUGGESTION_DECISION_NOTE_MAX})`,
    );
  });

  it("names one `awiki suggestion` command and one MCP tool for every operation (#221)", () => {
    const tools: Record<string, string> = {
      "GET /pages/{page_id}/suggestions": "suggestion ls <page>",
      "POST /pages/{page_id}/suggestions": "suggestion create <page>[@version]",
      "GET …": "suggestion show <sg_>",
      "GET …/compare": "suggestion show <sg_> --compare",
      "POST …/accept": "suggestion accept <sg_> --base",
      "POST …/decline": "suggestion decline <sg_> --decision-note",
      "POST …/withdraw": "suggestion withdraw <sg_> [--decision-note",
    };
    const mcp: Record<string, string> = {
      "GET /pages/{page_id}/suggestions": "list_suggestions",
      "POST /pages/{page_id}/suggestions": "suggest_edit",
      "GET …": "show_suggestion",
      "GET …/compare": "show_suggestion",
      "POST …/accept": "accept_suggestion",
      "POST …/decline": "decline_suggestion",
      "POST …/withdraw": "withdraw_suggestion",
    };
    for (const [name, o] of OPS) {
      const d = flat(o.description);
      expect(d, name).toContain(`CLI \`awiki ${tools[name]}`);
      expect(d, name).toContain(`MCP \`${mcp[name]}\``);
      expect(d, name).not.toMatch(/awiki suggest |awiki suggestions /);
      // One flag for the decision's note on accept, decline and withdraw.
      expect(d, name).not.toMatch(/--reason|--note …|--note </);
    }
    expect(flat(op(`${SG}/accept`, "post").description)).toContain("[--decision-note …]");
    const decisions = JSON.stringify(examples(op(`${SG}/accept`, "post"), "409"));
    expect(decisions).not.toContain("--reason");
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
      const { field, reason } = e.value.error.details;
      const known =
        field === "anchor" ? SUGGESTION_ANCHOR_REFUSALS : SUGGESTION_REPLACEMENT_REFUSALS;
      expect(known as readonly unknown[], name).toContain(reason);
    }
    expect(ex.replacement_changes_markup?.value.error.details).toEqual({
      field: "replacement",
      reason: "replacement_changes_markup",
    });
  });

  it("shows the suggestion to readers, tied to one version and span, accepted exactly with a result", () => {
    const s = schemas.Suggestion;
    expect(s.additionalProperties).toBe(false);
    for (const k of [
      "version",
      "source",
      "replacement",
      "thread",
      "author",
      "result",
      "kind",
      "target",
    ])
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
    // A confirmed target says which live words it replaced when they weren't the quote (#218).
    const target = s.properties.target.oneOf[0];
    expect(target.required).toEqual(["version", "source", "replaced_text"]);
    expect(target.properties.replaced_text.type).toEqual(["string", "null"]);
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
    // The version's note and the decision's note have different names.
    expect(req.properties).not.toHaveProperty("note");
    expect(req.properties.version_note.maxLength).toBe(200);
    expect(req.properties.decision_note).toEqual(ref("SuggestionDecisionNote"));
    // A target an editor confirms (#220): a span from compare, or a quote on the base.
    expect(req.properties.target).toMatchObject(ref("ConfirmedTarget"));
    const confirmed = schemas.ConfirmedTarget.oneOf;
    expect(confirmed.map((o: { required: string[] }) => o.required)).toEqual([
      ["source"],
      ["anchor"],
    ]);
    const accept = op(`${SG}/accept`, "post");
    expect(Object.keys(accept.responses)).toEqual(expect.arrayContaining(["200", "201", "409"]));
    const ex = examples(accept, "409");
    expect(ex.stale_base?.value.error.details.reason).toBe("stale_base");
    expect(ex.merge_conflict?.value.error.details).toMatchObject({
      reason: "merge_conflict",
      suggestion: { state: "open" },
    });
    const conflict = ex.merge_conflict?.value.error as unknown as {
      next: string[];
      details: { suggestion: { target: string } };
    };
    expect(SUGGESTION_TARGET_STATUSES as readonly unknown[]).toContain(
      conflict.details.suggestion.target,
    );
    expect(ex.merge_conflict?.value.error.details.conflicts).toBeGreaterThan(0);
    expect(ex.merge_conflict?.value.error.details).not.toHaveProperty("proposal");
    // The conflict is actionable: compare, then accept with a target, or decline with a reason.
    const next = conflict.next.join(" ");
    expect(next).toContain("--compare");
    expect(next).toContain("--target");
    expect(next).toContain("decline");
    expect(ex.kind_changed?.value.error.details.reason).toBe("kind_changed");
    const target400 = examples(accept, "400");
    expect(target400.target_ambiguous?.value.error.details).toEqual({
      field: "target",
      reason: "quote_ambiguous",
    });
    expect(target400.target_text_differs?.value.error.details).toEqual({
      field: "target",
      reason: "target_text_differs",
    });
    for (const [name, e] of Object.entries(target400))
      expect(SUGGESTION_TARGET_REFUSALS as readonly unknown[], name).toContain(
        e.value.error.details.reason,
      );
    expect(ex.replacement_changes_markup?.value.error.details).toMatchObject({
      reason: "replacement_changes_markup",
      suggestion: { state: "open" },
    });
    expect(ex.suggestion_state?.value.error.details).toMatchObject({
      reason: "suggestion_state",
      suggestion: { state: "accepted", result: { number: 5 } },
    });
    expect(flat(accept.description)).toContain("never a second version");
    expect(flat(accept.description)).toContain(
      "a declined or withdrawn (revoked) suggestion is never applied",
    );
    for (const decide of [op(`${SG}/decline`, "post"), op(`${SG}/withdraw`, "post")])
      expect(decide.responses["409"]).toEqual(response("Conflict"));
  });

  it("declines only with a reason", () => {
    const decline = op(`${SG}/decline`, "post");
    expect(decline.requestBody?.content["application/json"]?.schema).toEqual(
      ref("DeclineSuggestionRequest"),
    );
    const req = schemas.DeclineSuggestionRequest;
    expect(req.required).toEqual(["decision_note"]);
    expect(req.additionalProperties).toBe(false);
    expect(new RegExp(req.properties.decision_note.pattern).test("   ")).toBe(false);
    expect(new RegExp(req.properties.decision_note.pattern).test("dup of sg_x")).toBe(true);
    expect(schemas).not.toHaveProperty("DecideSuggestionRequest");
  });

  it("compares the suggestion apart from what changed since, in every state (#219)", () => {
    const c = schemas.SuggestionComparison;
    expect(c.additionalProperties).toBe(false);
    for (const k of ["proposed", "since", "status", "changes", "conflicts", "target", "state"])
      expect(c.required, k).toContain(k);
    expect(c.properties.target.oneOf).toEqual([ref("SuggestionTarget"), { type: "null" }]);
    expect(c.if.properties.state).toEqual({ const: "open" });
    for (const k of ["live", "since", "status", "changes", "target"])
      expect(c.else.properties[k], k).toEqual({ type: "null" });
    expect(c.else.properties).not.toHaveProperty("proposed");
    // Closed suggestions can be compared: no `409 suggestion_state` from compare.
    expect(flat(op(`${SG}/compare`, "get").description)).toContain("Closed suggestions");
    const t = schemas.SuggestionTarget;
    expect(t.required).toEqual(["status", "matches", "region"]);
    expect(t.properties.matches.maxItems).toBe(20);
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
    for (const r of SUGGESTION_CONFLICT_REASONS) {
      expect(schemas.ConflictDetails.properties.reason.enum, r).toContain(r);
      expect(errorsDoc, r).toContain(`| \`${r}\` |`);
      expect(errorsDoc, r).toContain(`"${r}"`);
    }
    expect(errorsDoc).toContain('field: "decision_note"` with `"required"`');
    expect(schemas.ConflictDetails.properties.suggestion.properties.id).toEqual(
      ref("SuggestionId"),
    );
    for (const r of [
      ...SUGGESTION_ANCHOR_REFUSALS,
      ...SUGGESTION_REPLACEMENT_REFUSALS,
      ...SUGGESTION_TARGET_REFUSALS,
    ])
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
    for (const kind of SUGGESTABLE_KINDS) {
      expect(replacementRefusal(kind, "18%", "18%")).toBe("no_changes");
      expect(replacementRefusal(kind, "18%", "21%\n")).toBe("multiline_replacement");
      expect(replacementRefusal(kind, "18%", "a\r\nb")).toBe("multiline_replacement");
      expect(replacementRefusal(kind, "18%", `a${PS}b`)).toBe("multiline_replacement");
      expect(replacementRefusal(kind, "18%", "")).toBeNull();
      expect(replacementRefusal(kind, "18%", "21%")).toBeNull();
    }
  });

  it("never adds markup: HTML pages escape it, Markdown pages refuse raw HTML", () => {
    const evil = `<img src=x onerror="alert(1)"> & more`;
    expect(replacementSource("html", evil)).toBe(`&lt;img src=x onerror="alert(1)"&gt; &amp; more`);
    expect(replacementSource("slides", "<b>")).toBe("&lt;b&gt;");
    expect(replacementRefusal("html", "x", evil)).toBeNull();
    for (const raw of [evil, "</p>", "<!-- x -->", "<?php", "<!DOCTYPE html>", "<https://x.test>"])
      expect(replacementRefusal("md", "x", raw), raw).toBe("html_in_replacement");
    for (const ok of ["a < b", "<5%", "**21%**", "[the report](https://x.test/r)"])
      expect(replacementRefusal("md", "x", ok), ok).toBeNull();
    expect(replacementSource("md", "**21%**")).toBe("**21%**");
  });

  it("declines only with a non-blank reason; accept and withdraw may leave it out", () => {
    expect(decisionNoteRefusal("decline", undefined)).toBe("required");
    expect(decisionNoteRefusal("decline", "  ")).toBe("required");
    // The API's `\S`: every JavaScript whitespace is blank, as the schema pattern says.
    const blank = " \t\n\r\v\f  　﻿";
    expect(decisionNoteRefusal("decline", blank)).toBe("required");
    const pattern = new RegExp(schemas.DeclineSuggestionRequest.properties.decision_note.pattern);
    expect(pattern.test(blank)).toBe(false);
    expect(decisionNoteRefusal("decline", "Already fixed in v6")).toBeNull();
    expect(decisionNoteRefusal("accept", undefined)).toBeNull();
    expect(decisionNoteRefusal("withdraw", null)).toBeNull();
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
