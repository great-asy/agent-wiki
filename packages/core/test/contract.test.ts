import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { ERROR_EXIT, ERROR_RETRYABLE, ERROR_STATUS, type ErrorCode } from "../src/errors.js";
import {
  FORKABLE_KINDS,
  MERGE_PROPOSAL_CLOSED_NOTE_MAX,
  MERGE_PROPOSAL_NOTE_MAX,
  MERGE_PROPOSAL_STATES,
  MERGE_STATUSES,
} from "../src/forks.js";
import { ID_PREFIXES } from "../src/ids.js";

// Keeps the three error lists in sync: core/errors.ts, api/openapi.yaml, docs/errors.md.

const root = new URL("../../../", import.meta.url);
const spec = parse(readFileSync(new URL("api/openapi.yaml", root), "utf8"));
const errorsDoc = readFileSync(new URL("docs/errors.md", root), "utf8");

/** Rows of the `## 2. Codes` table: code → { status, retryable, exit }. */
function docCodes(): Map<string, { status: number; retryable: boolean; exit: number }> {
  const section = errorsDoc.split(/^## 2\. Codes$/m)[1]?.split(/^## /m)[0] ?? "";
  const rows = new Map<string, { status: number; retryable: boolean; exit: number }>();
  for (const line of section.split("\n")) {
    const cells = line.split("|").map((c) => c.trim());
    const code = /^`([a-z_]+)`$/.exec(cells[1] ?? "")?.[1];
    if (!code || !/^\d{3}$/.test(cells[2] ?? "")) continue;
    rows.set(code, {
      status: Number(cells[2]),
      retryable: cells[3] === "yes",
      exit: Number(cells.at(-2)),
    });
  }
  return rows;
}

describe("error contract", () => {
  const codes = Object.keys(ERROR_STATUS).sort();

  it("lists the same codes in core, the OpenAPI spec and docs/errors.md", () => {
    expect([...spec.components.schemas.ErrorCode.enum].sort()).toEqual(codes);
    expect([...docCodes().keys()].sort()).toEqual(codes);
  });

  it("agrees on HTTP status, retryability and CLI exit code", () => {
    const xStatus = spec.components.schemas.ErrorCode["x-status"];
    for (const [code, row] of docCodes()) {
      const c = code as ErrorCode;
      expect(xStatus[c], code).toBe(ERROR_STATUS[c]);
      expect(row.status, code).toBe(ERROR_STATUS[c]);
      expect(row.retryable, code).toBe(ERROR_RETRYABLE[c]);
      expect(row.exit, code).toBe(ERROR_EXIT[c]);
    }
  });

  it("requires every field of the error body in the spec", () => {
    const body = spec.components.schemas.Error.properties.error;
    expect([...body.required].sort()).toEqual(
      ["code", "hint", "message", "next", "request_id", "retryable"].sort(),
    );
  });
});

describe("route contract", () => {
  // Design §9.5 (v0.1), plus space member routes for D26.
  const v01 = [
    "GET /health",
    "GET /ready",
    "POST /auth/login",
    "POST /auth/logout",
    "POST /auth/cli/start",
    "POST /auth/cli/poll",
    "GET /me",
    "GET /tokens",
    "POST /tokens",
    "DELETE /tokens/{token_id}",
    "GET /spaces",
    "POST /spaces",
    "GET /spaces/{space}",
    "PATCH /spaces/{space}",
    "GET /spaces/{space}/avatar",
    "PUT /spaces/{space}/avatar",
    "DELETE /spaces/{space}/avatar",
    "GET /spaces/{space}/members",
    "PUT /spaces/{space}/members/{user}",
    "DELETE /spaces/{space}/members/{user}",
    "POST /pages",
    "GET /pages",
    "GET /pages/{page_id}",
    "PATCH /pages/{page_id}",
    "DELETE /pages/{page_id}",
    "POST /pages/{page_id}/restore",
    "GET /pages/{page_id}/versions",
    "POST /pages/{page_id}/versions",
    "GET /resolve",
    "GET /pages/{page_id}/content",
    "GET /pages/{page_id}/rendition",
    "GET /pages/{page_id}/diff",
    "POST /pages/{page_id}/passes",
    "POST /pages/{page_id}/unlock",
    "GET /pages/{page_id}/grants",
    "PUT /pages/{page_id}/grants/{user}",
    "DELETE /pages/{page_id}/grants/{user}",
    // accounts (D30)
    "PATCH /me/profile",
    "PUT /me/password",
    "GET /me/sessions",
    "DELETE /me/sessions",
    "DELETE /me/sessions/{session_id}",
    "GET /invites",
    "POST /invites",
    "DELETE /invites/{invite_id}",
    "POST /invites/check",
    "POST /invites/accept",
    "PUT /me/avatar",
    "DELETE /me/avatar",
    "GET /users/{user}/avatar",
    // folders (D31)
    "GET /spaces/{space}/folders",
    "POST /spaces/{space}/folders",
    "PATCH /folders/{folder_id}",
    "DELETE /folders/{folder_id}",
    "PUT /folders/{folder_id}/pages/{page_id}",
    "DELETE /folders/{folder_id}/pages/{page_id}",
    // comments (D32)
    "GET /pages/{page_id}/comments",
    "POST /pages/{page_id}/comments",
    "PATCH /comments/{comment_id}",
    "DELETE /comments/{comment_id}",
    "POST /comments/{comment_id}/resolve",
    "POST /comments/{comment_id}/reopen",
    "PUT /comments/{comment_id}/reactions/{name}",
    "DELETE /comments/{comment_id}/reactions/{name}",
    // v0.2 events contract (D37)
    "GET /webhooks",
    "POST /webhooks",
    "DELETE /webhooks/{webhook_id}",
    "GET /events",
    "GET /pages/{page_id}/events",
    "GET /pages/{page_id}/subscription",
    "PUT /pages/{page_id}/subscription",
    "DELETE /pages/{page_id}/subscription",
    // v0.2 handoffs contract (D21)
    "POST /comments/{comment_id}/handoffs",
    "GET /handoffs",
    "POST /handoffs/watch",
    "GET /handoffs/{handoff_id}",
    "POST /handoffs/{handoff_id}/claim",
    "POST /handoffs/{handoff_id}/working",
    "POST /handoffs/{handoff_id}/done",
    "POST /handoffs/{handoff_id}/failed",
    // v0.4 assets contract (D44)
    "GET /assets",
    "POST /assets",
    "GET /assets/{asset_id}",
    "DELETE /assets/{asset_id}",
    "GET /assets/{asset_id}/content",
    "GET /pages/{page_id}/assets",
    // v0.4 app pages contract (D45)
    "POST /blobs:check",
    "PUT /blobs/{sha256}",
    // v0.4 PDF and covers contract (D47)
    "POST /comments/{comment_id}/crop",
    "GET /comments/{comment_id}/crop",
    "POST /pages/{page_id}/pdf",
    "GET /pages/{page_id}/pdf",
    "GET /pages/{page_id}/cover",
    // v0.3 search contract (D39)
    "GET /search",
    "GET /pages/{page_id}/related",
    // v0.3 notifications contract (D40)
    "GET /notifications",
    "POST /notifications/read",
    // v0.3 sharing contract (D38)
    "GET /pages/{page_id}/share-links",
    "POST /pages/{page_id}/share-links",
    "DELETE /share-links/{share_link_id}",
    "POST /share-links/redeem",
    "POST /pages/{page_id}/access-requests",
    "GET /access-requests",
    "POST /access-requests/{access_request_id}/approve",
    "POST /access-requests/{access_request_id}/reject",
    // v0.5 knowledge-base mounts (D50)
    "GET /changes",
    // v0.5 read stats (D54)
    "GET /pages/{page_id}/reads",
    // v0.7 forks and merge proposals (D55)
    "POST /pages/{page_id}/forks",
    "GET /pages/{page_id}/merge-proposals",
    "POST /pages/{page_id}/merge-proposals",
    "GET /merge-proposals/{merge_proposal_id}",
    "PATCH /merge-proposals/{merge_proposal_id}",
    "GET /merge-proposals/{merge_proposal_id}/compare",
    "GET /merge-proposals/{merge_proposal_id}/content",
    "POST /merge-proposals/{merge_proposal_id}/accept",
    "POST /merge-proposals/{merge_proposal_id}/reject",
    "POST /merge-proposals/{merge_proposal_id}/withdraw",
    // §18.6 metrics (#156); outside /api/v1
    "GET /metrics",
  ].sort();
  const methods = ["get", "put", "post", "patch", "delete"];

  it("has exactly the agreed routes", () => {
    const routes: string[] = [];
    for (const [path, item] of Object.entries(spec.paths as Record<string, object>)) {
      for (const m of methods) if (m in item) routes.push(`${m.toUpperCase()} ${path}`);
    }
    expect(routes.sort()).toEqual(v01);
  });

  it("serves every path under /api/v1 except /metrics, which is at the root", () => {
    expect(spec.servers.map((s: { url: string }) => s.url)).toEqual(["/api/v1"]);
    const outside: Record<string, string[]> = {};
    type Item = { servers?: { url: string }[] };
    for (const [path, item] of Object.entries(spec.paths as Record<string, Item>)) {
      if (item.servers) outside[path] = item.servers.map((s) => s.url);
    }
    expect(outside).toEqual({ "/metrics": ["/"] });
  });

  it("sends X-Request-Id on every response", () => {
    type Response = { $ref?: string; headers?: object };
    type Operation = { responses: Record<string, Response> };
    const resolve = (r: Response): Response =>
      r.$ref ? spec.components.responses[r.$ref.split("/").pop() as string] : r;
    const paths = spec.paths as Record<string, Record<string, Operation>>;
    for (const [path, item] of Object.entries(paths)) {
      for (const [method, op] of Object.entries(item)) {
        if (!methods.includes(method)) continue; // e.g. a path-level `servers`
        for (const [status, res] of Object.entries(op.responses)) {
          expect(resolve(res).headers, `${method} ${path} ${status}`).toHaveProperty(
            "X-Request-Id",
          );
        }
      }
    }
  });
});

describe("OIDC-only sign-in (D52)", () => {
  it.each(["/auth/login", "/invites/accept"])("documents local rejection on %s", (path) => {
    expect(spec.paths[path].post.responses["403"].$ref).toBe("#/components/responses/Forbidden");
  });
});

describe("webhook registration contract (D53)", () => {
  const path = spec.paths["/webhooks"];
  it("limits the signing secret to creation and keeps the full destination private", () => {
    const registration = spec.components.schemas.Webhook;
    expect(registration.additionalProperties).toBe(false);
    expect(registration.properties).not.toHaveProperty("url");
    expect(registration.properties).not.toHaveProperty("secret");
    expect(path.post.responses["201"].content["application/json"].schema.required).toContain(
      "secret",
    );
    expect(
      path.get.responses["200"].content["application/json"].schema.properties.items.items.$ref,
    ).toBe("#/components/schemas/Webhook");
  });
});

describe("publish contract", () => {
  type Branch = { required?: string[]; properties?: Record<string, { const?: unknown }> };
  /** Evaluates just the `required` / `const` keywords the publish branches use. */
  const matches = (body: Record<string, unknown>, b: Branch) =>
    (b.required ?? []).every((k) => k in body) &&
    Object.entries(b.properties ?? {}).every(
      ([k, p]) => !("const" in p) || !(k in body) || body[k] === p.const,
    );

  it("requires base_version unless force is true (hard rule 4)", () => {
    const schema = spec.components.schemas.PublishVersionRequest;
    const branches = schema.anyOf as Branch[];
    expect(branches).toHaveLength(2);
    const valid = (body: Record<string, unknown>) => branches.some((b) => matches(body, b));
    expect(valid({ content: "x", base_version: "v_aaaaaaaaaaaa" })).toBe(true);
    expect(valid({ content: "x", force: true })).toBe(true);
    expect(valid({ content: "x", base_version: "v_aaaaaaaaaaaa", force: false })).toBe(true);
    expect(valid({ content: "x" })).toBe(false);
    expect(valid({ content: "x", force: false })).toBe(false);
  });

  it("keeps the live title on update", () => {
    const op = spec.paths["/pages/{page_id}/versions"].post;
    expect(op.description).toContain("live version's title is kept");
  });
});

describe("KB change feed contract (D50)", () => {
  const op = spec.paths["/changes"].get;
  const response = op.responses["200"];
  const schemas = spec.components.schemas;
  const feed = schemas.KbChanges;
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

  it("requires sign-in and an unambiguous space or folder scope", () => {
    expect(op.security).toEqual([{ bearer: [] }, { session: [] }]);
    expect(op.parameters).toEqual([
      expect.objectContaining({
        name: "scope",
        in: "query",
        required: true,
        schema: { oneOf: [ref("SpaceName"), ref("FolderId")] },
      }),
      expect.objectContaining({ name: "since", in: "query", schema: ref("KbToken") }),
      { $ref: "#/components/parameters/Limit" },
      { $ref: "#/components/parameters/Cursor" },
    ]);
    expect(response.headers["Cache-Control"].schema.const).toBe("no-store");
    expect(response.content["application/json"].schema).toEqual(ref("KbChanges"));
  });

  it("returns a continuation or a completed checkpoint, never both", () => {
    expect(feed.required).toEqual(["items", "next_cursor", "checkpoint"]);
    expect(feed.oneOf).toEqual([
      {
        properties: {
          items: { minItems: 1 },
          next_cursor: ref("KbToken"),
          checkpoint: { type: "null" },
        },
      },
      { properties: { next_cursor: { type: "null" }, checkpoint: ref("KbToken") } },
    ]);
    expect(schemas.KbToken.minLength).toBe(1);
    expect(schemas.KbToken.maxLength).toBeLessThanOrEqual(
      spec.components.parameters.Cursor.schema.maxLength,
    );
  });

  it("allows only an id on removal and pins the rendition on upsert", () => {
    expect(feed.additionalProperties).toBe(false);
    expect(feed.properties.items.items.oneOf).toEqual([ref("KbUpsert"), ref("KbRemoval")]);
    expect(schemas.KbRemoval).toEqual({
      type: "object",
      additionalProperties: false,
      required: ["type", "page"],
      properties: { type: { type: "string", const: "remove" }, page: ref("PageId") },
    });
    expect(schemas.KbUpsert.properties.version).toEqual(ref("VersionRef"));
    expect(schemas.KbUpsert.required).toEqual(
      expect.arrayContaining(["page", "version", "rendition_revision"]),
    );
  });
});

describe("image caption contract (D51)", () => {
  it("identifies a linked asset and rejects multiline or empty descriptions", () => {
    const { RenditionData, RenditionImageCaption: caption } = spec.components.schemas;
    const ref = RenditionData.discriminator.mapping.image_caption;
    expect(RenditionData.oneOf).toContainEqual({ $ref: ref });
    expect(ref).toBe("#/components/schemas/RenditionImageCaption");
    expect(caption.required).toEqual(["kind", "id", "caption"]);
    expect(caption.properties.id.$ref).toBe("#/components/schemas/AssetId");
    const pattern = new RegExp(caption.properties.caption.pattern);
    expect(pattern.test(caption.examples[0].caption)).toBe(true);
    expect(pattern.test("")).toBe(false);
    expect(pattern.test("line one\nline two")).toBe(false);
  });
});

describe("read stats contract (D54)", () => {
  const op = spec.paths["/pages/{page_id}/reads"].get;
  const schemas = spec.components.schemas;
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const json = op.responses["200"].content["application/json"];
  const [shown, hidden] = schemas.ReadWindow.oneOf;
  type Counts = Record<string, number | null>;
  type Answer = Record<"last_7_days" | "last_30_days", Counts>;
  const examples = Object.values(json.examples).map((e) => (e as { value: Answer }).value);

  /** Every object schema reachable from PageReads, with $refs followed. */
  function objectsIn(s: Record<string, unknown>, out = new Set<Record<string, unknown>>()) {
    const r = s.$ref as string | undefined;
    if (r) return objectsIn(schemas[r.split("/").at(-1) as string], out);
    if (s.properties) out.add(s);
    const props = (s.properties ?? {}) as Record<string, Record<string, unknown>>;
    for (const v of Object.values(props)) objectsIn(v, out);
    for (const v of (s.oneOf ?? []) as Record<string, unknown>[]) objectsIn(v, out);
    return out;
  }
  const flat = (t: string) => t.replace(/\s+/g, " ");

  it("needs sign-in and canRead, names the CLI command, and never names a reader", () => {
    expect(op.security).toEqual([{ bearer: [] }, { session: [] }]);
    expect(op.parameters).toEqual([{ $ref: "#/components/parameters/PageIdPath" }]);
    expect(op.description).toContain("`canRead`");
    expect(op.description).toContain("CLI `awiki reads <page> --json` (#192)");
    expect(op.responses["404"]).toEqual({ $ref: "#/components/responses/NotFound" });
    expect(json.schema).toEqual(ref("PageReads"));
    // No field of the stats can carry a person.
    const shapes = [...objectsIn(ref("PageReads"))];
    expect(shapes.length).toBe(3); // PageReads, shown and hidden window
    for (const s of shapes) {
      expect(s.additionalProperties).toBe(false);
      for (const k of Object.keys(s.properties as object))
        expect(k).not.toMatch(/user|handle|actor|who/);
    }
  });

  it("gives no time: `through` is the only date, and no field is a timestamp", () => {
    const shapes = [...objectsIn(ref("PageReads"))];
    const fields = shapes.flatMap((s) =>
      Object.entries(s.properties as Record<string, { format?: string }>),
    );
    expect(fields.filter(([, f]) => f.format).map(([k, f]) => [k, f.format])).toEqual([
      ["through", "date"],
    ]);
    for (const [k] of fields) expect(k).not.toMatch(/_at$|timestamp|hour|minute|last_read|first/);
    const p = schemas.PageReads.properties;
    expect(p.through.description).toContain("Never today");
    expect(flat(p.through.description)).toContain("the last finished day the hourly fold has");
    for (const ex of Object.values(json.examples) as { value: Record<string, unknown> }[])
      expect(ex.value.through).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("shows a window whole or not at all: readers null means reads null", () => {
    expect(schemas.ReadWindow.oneOf).toHaveLength(2);
    expect(shown.properties.readers.$ref).toBe(ref("ReadCount").$ref);
    expect(shown.properties.reads.$ref).toBe(ref("ReadCount").$ref);
    expect(hidden.properties).toEqual({ readers: { type: "null" }, reads: { type: "null" } });
    for (const s of [shown, hidden]) expect(s.required).toEqual(["readers", "reads"]);
    expect(flat(schemas.ReadWindow.description)).toContain("at least 6 different people");
    expect(flat(op.description)).toContain("at least 6 different people");
    // The threshold doesn't depend on the caller: comparing answers pins nothing.
    expect(flat(schemas.ReadWindow.description)).toContain("the same for every caller");
    expect(flat(op.description)).toContain("Every caller gets the same answer");
    for (const t of [op.description, schemas.ReadWindow.description])
      expect(flat(t)).not.toContain("other than the caller");
    for (const ex of examples)
      for (const w of [ex.last_7_days, ex.last_30_days]) {
        expect(w.readers === null).toBe(w.reads === null);
      }
    // The quiet example is a page shared with two people: nothing shows at all.
    expect(json.examples.quiet.value).toMatchObject({
      last_7_days: { readers: null, reads: null },
      last_30_days: { readers: null, reads: null },
    });
  });

  it("counts one read per person per UTC day: reads are reader-days, readers are distinct", () => {
    const d = flat(op.description);
    expect(d).toContain("at most once per page per UTC day");
    expect(d).toContain("coming back on a different UTC day adds one more");
    expect(d).toContain("1 reader and 3 reads");
    expect(flat(shown.properties.reads.description)).toContain("Reader-days in the window");
    expect(flat(shown.properties.reads.description)).toContain(
      "a repeat visit on a different day adds one",
    );
    expect(flat(shown.properties.readers.description)).toContain("Each person counts once");
    // The 30-minute rule and its stored time are gone (D54, decided).
    for (const t of [d, flat(shown.properties.reads.description)])
      expect(t).not.toMatch(/30 minutes|last counted read|across midnight/);
    // Underneath, reads >= readers; rounding down keeps that order in the examples.
    for (const ex of examples)
      for (const w of [ex.last_7_days, ex.last_30_days])
        if (w.reads !== null) expect(w.reads).toBeGreaterThanOrEqual(w.readers as number);
  });

  it("has no all-time count: nothing that only goes up (D54, decided)", () => {
    expect(Object.keys(schemas.PageReads.properties)).toEqual([
      "page",
      "through",
      "last_7_days",
      "last_30_days",
    ]);
    expect(flat(op.description)).toContain("There is no all-time count");
    for (const ex of Object.values(json.examples) as { value: Record<string, unknown> }[])
      expect(ex.value).not.toHaveProperty("all_time");
  });

  it("rounds every shown number down to a multiple of 5, and doesn't overclaim", () => {
    expect(schemas.ReadCount).toMatchObject({ type: "integer", minimum: 5, multipleOf: 5 });
    // Rounding doesn't stop a caller who injects reads; the text must say so (D54).
    expect(flat(op.description)).toContain("not a privacy guarantee");
    expect(flat(op.description)).toContain('"What remains"');
    expect(flat(schemas.ReadCount.description)).not.toMatch(/never differ|no exact/);
    expect(flat(op.description)).not.toMatch(/gives the exact number|no exact count/);
    const shownNumbers = examples.flatMap((ex) =>
      [ex.last_7_days, ex.last_30_days].flatMap((w) => Object.values(w)),
    );
    expect(shownNumbers.some((n) => n !== null)).toBe(true);
    // So any difference of two shown numbers (two windows, or two days) is a whole step.
    for (const n of shownNumbers) if (n !== null) expect(n % 5).toBe(0);
  });

  it("hides the smaller windows first, so no shown window minus another gives a hidden one", () => {
    const p = schemas.PageReads.properties;
    expect(schemas.PageReads.required).toEqual(["page", "through", "last_7_days", "last_30_days"]);
    expect(p.last_7_days.description).toContain("7 UTC days");
    expect(p.last_30_days.description).toContain("30 UTC days");
    // Windows nest (7 ⊂ 30), and the shown ones are always the larger ones.
    for (const ex of examples) {
      if (ex.last_30_days.readers === null) expect(ex.last_7_days.readers).toBeNull();
      if (ex.last_7_days.reads !== null && ex.last_30_days.reads !== null) {
        expect(ex.last_30_days.reads).toBeGreaterThanOrEqual(ex.last_7_days.reads);
        expect(ex.last_30_days.readers as number).toBeGreaterThanOrEqual(
          ex.last_7_days.readers as number,
        );
      }
    }
  });

  it("lets a mount fetch renditions without counting as reads", () => {
    const params = spec.paths["/pages/{page_id}/rendition"].get.parameters;
    expect(params).toContainEqual(
      expect.objectContaining({
        name: "X-Awiki-Purpose",
        in: "header",
        schema: { type: "string", enum: ["read", "sync"], default: "read" },
      }),
    );
  });

  it("adds co-reading to related pages with a 7-day window and no names or counts", () => {
    const items = schemas.RelatedPage.properties.reasons.items;
    const item = items.properties;
    expect(item.type.enum).toContain("co_read");
    const why = flat(item.type.description);
    expect(why).toContain("amends D39");
    expect(why).toContain("at least 6 different people, the caller counted like anyone");
    expect(why).toContain("The same for every caller");
    expect(why).toContain("finished UTC days (never today)");
    expect(why).toContain("at most 6 days apart (a 7-day window)");
    expect(why).toContain("within the 30 days");
    expect(item.detail.description).toContain("never a name or a count");
    // The detail is pinned: one fixed text for every co_read reason.
    expect(items.if).toEqual({ required: ["type"], properties: { type: { const: "co_read" } } });
    expect(items.then).toEqual({
      properties: { detail: { const: "read together within 7 days" } },
    });
  });
});

describe("fork and merge proposal contract (D55)", () => {
  const schemas = spec.components.schemas;
  const paths = spec.paths;
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const flat = (t: string) => t.replace(/\s+/g, " ");
  const migration = readFileSync(
    new URL("packages/server/migrations/0024_forks.sql", root),
    "utf8",
  );
  const forkOps: [string, { description: string; parameters?: { $ref?: string }[] }][] = [
    ["POST /pages/{page_id}/forks", paths["/pages/{page_id}/forks"].post],
    ["GET /pages/{page_id}/merge-proposals", paths["/pages/{page_id}/merge-proposals"].get],
    ["POST /pages/{page_id}/merge-proposals", paths["/pages/{page_id}/merge-proposals"].post],
    ["GET /merge-proposals/{id}", paths["/merge-proposals/{merge_proposal_id}"].get],
    ["PATCH /merge-proposals/{id}", paths["/merge-proposals/{merge_proposal_id}"].patch],
    ["GET …/compare", paths["/merge-proposals/{merge_proposal_id}/compare"].get],
    ["GET …/content", paths["/merge-proposals/{merge_proposal_id}/content"].get],
    ["POST …/accept", paths["/merge-proposals/{merge_proposal_id}/accept"].post],
    ["POST …/reject", paths["/merge-proposals/{merge_proposal_id}/reject"].post],
    ["POST …/withdraw", paths["/merge-proposals/{merge_proposal_id}/withdraw"].post],
  ];

  it("agrees with core and the migration on states, kinds, statuses, limits and the id", () => {
    expect(schemas.MergeProposalState.enum).toEqual([...MERGE_PROPOSAL_STATES]);
    expect(schemas.ForkableKind.enum).toEqual([...FORKABLE_KINDS]);
    expect(schemas.MergeComparison.properties.status.enum).toEqual([...MERGE_STATUSES]);
    expect(schemas.MergeProposalNote.maxLength).toBe(MERGE_PROPOSAL_NOTE_MAX);
    expect(schemas.MergeProposalClosedNote.maxLength).toBe(MERGE_PROPOSAL_CLOSED_NOTE_MAX);
    expect(schemas.MergeProposalId.pattern).toBe(
      `^${ID_PREFIXES.merge_proposal}_[0-9a-hjkmnp-tv-z]{12}$`,
    );
    const check = /state\s+TEXT NOT NULL CHECK \(state IN \(([^)]*)\)\)/.exec(migration)?.[1];
    expect(check?.split(",").map((s) => s.trim().replace(/'/g, ""))).toEqual([
      ...MERGE_PROPOSAL_STATES,
    ]);
    expect(migration).toContain("CREATE UNIQUE INDEX merge_proposals_open");
  });

  it("names a CLI command for every operation, and takes an idempotency key on every write", () => {
    for (const [name, op] of forkOps) {
      expect(op.description, name).toMatch(/CLI `awiki (fork|proposal) /);
    }
    for (const [name, op] of forkOps.filter(([n]) => /^(POST|PATCH)/.test(n))) {
      expect(op.parameters, name).toContainEqual({
        $ref: "#/components/parameters/IdempotencyKey",
      });
    }
  });

  it("creates a private fork: no visibility, grants or sharing in the request", () => {
    const req = schemas.CreateForkRequest;
    expect(req.additionalProperties).toBe(false);
    expect(Object.keys(req.properties).sort()).toEqual(
      ["folder", "provenance", "slug", "space", "title", "version"].sort(),
    );
    const d = flat(paths["/pages/{page_id}/forks"].post.description);
    expect(d).toContain("new private page");
    for (const left of ["grants", "share links", "tokens", "comments", "handoffs"])
      expect(d).toContain(left);
    expect(d).toContain("leaves nothing behind");
    expect(d).toContain('"unsupported_kind"');
    expect(schemas.ForkResult.required).toEqual(["page", "version", "forked_from"]);
  });

  it("shows a fork's source only to readers of the source, and nowhere else", () => {
    const page = schemas.Page.properties;
    expect(page.forked_from).toMatchObject(ref("ForkSourceOrNull"));
    expect(schemas.ForkSourceOrNull.oneOf).toEqual([ref("ForkSource"), { type: "null" }]);
    expect(flat(page.forked_from.description)).toContain(
      "whenever the caller can't read the source",
    );
    // The source is never in version provenance, events or notifications.
    const prov = Object.keys(schemas.Provenance.properties);
    for (const k of prov) expect(k).not.toMatch(/fork|source_page|upstream/);
    expect(schemas.Provenance.properties.merge_proposal).toMatchObject({
      ...ref("MergeProposalId"),
      readOnly: true,
    });
    for (const s of ["PageEventData", "Notification"])
      for (const k of Object.keys(schemas[s].properties)) expect(k, s).not.toMatch(/fork|source/);
    expect(schemas.Notification.properties.kind.enum).not.toContain("forked");
  });

  it("keeps the fork out of proposal events and names it in a proposal only when readable", () => {
    const data = schemas.MergeProposalEventData;
    expect(data.additionalProperties).toBe(false);
    expect(Object.keys(data.properties).sort()).toEqual(
      ["head", "page", "proposal", "result", "state"].sort(),
    );
    expect(flat(data.description)).toContain("never the fork's id, a title, a body or a note");
    expect(schemas.Event.properties.data.oneOf).toContainEqual(ref("MergeProposalEventData"));
    expect(schemas.EventType.enum).toEqual(
      expect.arrayContaining(["merge_proposal.created", "merge_proposal.updated"]),
    );
    expect(schemas.EventType.enum.filter((t: string) => t.includes("fork"))).toEqual([]);
    const p = schemas.MergeProposal;
    expect(p.additionalProperties).toBe(false);
    expect(p.properties.fork.oneOf).toEqual([ref("PageLocator"), { type: "null" }]);
    expect(Object.keys(p.properties.head.properties)).not.toContain("page");
    expect(p.properties.head.additionalProperties).toBe(false);
  });

  it("accepts only the reviewed head onto the version the reviewer saw, without force", () => {
    const req = schemas.AcceptMergeProposalRequest;
    expect(req.required).toEqual(["head", "base_version"]);
    expect(req.additionalProperties).toBe(false);
    expect(req.properties).not.toHaveProperty("force");
    const reject = paths["/merge-proposals/{merge_proposal_id}/reject"].post;
    expect(reject.requestBody.content["application/json"].schema.required).toEqual(["head"]);
    const d = flat(paths["/merge-proposals/{merge_proposal_id}/accept"].post.description);
    for (const reason of ["stale_head", "stale_base", "merge_conflict", "proposal_state"])
      expect(d).toContain(reason);
    expect(d).toContain("There is no `force`");
    expect(d).toContain("never a second version");
    expect(d).toContain("It names neither the fork nor the proposer");
    const examples =
      paths["/merge-proposals/{merge_proposal_id}/accept"].post.responses["409"].content[
        "application/json"
      ].examples;
    expect(examples.stale_head.value.error.details.reason).toBe("stale_head");
    expect(examples.merge_conflict.value.error.details.conflicts).toBeGreaterThan(0);
  });

  it("lists the new conflict reasons in the spec and in docs/errors.md", () => {
    const reasons = [
      "fork_source_unavailable",
      "proposal_open",
      "proposal_state",
      "stale_head",
      "merge_conflict",
    ];
    expect(schemas.ConflictDetails.properties.reason.enum).toEqual(expect.arrayContaining(reasons));
    for (const r of reasons) expect(errorsDoc).toContain(`| \`${r}\` |`);
    // A conflict count, never the conflicting text.
    expect(schemas.ConflictDetails.properties.conflicts.type).toBe("integer");
  });

  it("says that no proposal grants access, and hides proposals as 404", () => {
    const create = flat(paths["/pages/{page_id}/merge-proposals"].post.description);
    expect(create).toContain("No one is given access to either page");
    expect(create).toContain('"fork_source_unavailable"');
    const get = flat(paths["/merge-proposals/{merge_proposal_id}"].get.description);
    expect(get).toContain("the same as an unknown id");
    const withdraw = flat(paths["/merge-proposals/{merge_proposal_id}/withdraw"].post.description);
    expect(withdraw).toContain("never learn that the fork was deleted");
  });
});
