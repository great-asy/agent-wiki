import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  CLOSED_PROPOSAL_RETENTION_DAYS,
  FORKABLE_KINDS,
  HEAD_CONTENT_STATES,
  HEAD_SHOWN_STATES,
  MERGE_PROPOSAL_CLOSED_NOTE_MAX,
  MERGE_PROPOSAL_NOTE_MAX,
  MERGE_PROPOSAL_STATES,
  MERGE_STATUSES,
  type MergeProposalState,
  shownHeadAssets,
  showsHead,
  showsHeadContent,
} from "../src/forks.js";
import { ID_PREFIXES } from "../src/ids.js";

// The fork and merge proposal contract (D55): api/openapi.yaml, docs/errors.md
// and migration 0024 agree with core/forks.ts. These check the schemas'
// structure; what the predicates allow is permissions-forks.test.ts, and what
// the database refuses is server/test/migrations.test.ts.

const root = new URL("../../../", import.meta.url);
const spec = parse(readFileSync(new URL("api/openapi.yaml", root), "utf8"));
const errorsDoc = readFileSync(new URL("docs/errors.md", root), "utf8");
const migration = readFileSync(new URL("packages/server/migrations/0024_forks.sql", root), "utf8");
const schemas = spec.components.schemas;
const paths = spec.paths;
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const param = (name: string) => ({ $ref: `#/components/parameters/${name}` });
const header = (name: string) => ({ $ref: `#/components/headers/${name}` });
const response = (name: string) => ({ $ref: `#/components/responses/${name}` });

type Response = { $ref?: string; headers?: Record<string, unknown>; content?: unknown };
type Operation = {
  description: string;
  parameters?: { $ref?: string }[];
  responses: Record<string, Response>;
  requestBody?: { content: Record<string, { schema: Record<string, unknown> }> };
};
const MP = "/merge-proposals/{merge_proposal_id}";
const op = (path: string, method: string): Operation => paths[path][method];
const FORK_OPS: [string, Operation][] = [
  ["POST /pages/{page_id}/forks", op("/pages/{page_id}/forks", "post")],
  ["GET /pages/{page_id}/merge-proposals", op("/pages/{page_id}/merge-proposals", "get")],
  ["POST /pages/{page_id}/merge-proposals", op("/pages/{page_id}/merge-proposals", "post")],
  ["GET …", op(MP, "get")],
  ["PATCH …", op(MP, "patch")],
  ["GET …/compare", op(`${MP}/compare`, "get")],
  ["GET …/content", op(`${MP}/content`, "get")],
  ["GET …/assets/{asset_id}", op(`${MP}/assets/{asset_id}`, "get")],
  ["POST …/accept", op(`${MP}/accept`, "post")],
  ["POST …/reject", op(`${MP}/reject`, "post")],
  ["POST …/withdraw", op(`${MP}/withdraw`, "post")],
];
const WRITES = FORK_OPS.filter(([n]) => /^(POST|PATCH)/.test(n));
/** The routes that show the head's content, and stop once it is rejected or withdrawn. */
const HEAD_ROUTES: [string, Operation][] = [
  ["compare", op(`${MP}/compare`, "get")],
  ["content", op(`${MP}/content`, "get")],
  ["assets", op(`${MP}/assets/{asset_id}`, "get")],
];
const HEAD_CONTENT_FIELDS = ["title", "sha256", "size", "assets"];

describe("fork and merge proposal contract (D55)", () => {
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
    expect(migration).toMatch(/CREATE UNIQUE INDEX merge_proposals_open .* WHERE state = 'open'/);
  });

  it("keeps a proposal's target the fork's own source in the schema", () => {
    const sql = migration.replace(/\s+/g, " ");
    expect(sql).toContain("UNIQUE (page_id, source_page_id)");
    expect(sql).toContain(
      "FOREIGN KEY (fork_page_id, target_page_id) REFERENCES page_forks (page_id, source_page_id)",
    );
  });

  it("names a CLI command for every operation", () => {
    for (const [name, o] of FORK_OPS)
      expect(o.description, name).toMatch(/CLI `awiki (fork|proposal) /);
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

  it("creates a private fork: no visibility, grants or sharing in the request", () => {
    const req = schemas.CreateForkRequest;
    expect(req.additionalProperties).toBe(false);
    expect(Object.keys(req.properties).sort()).toEqual(
      ["folder", "provenance", "slug", "space", "title", "version"].sort(),
    );
    expect(schemas.ForkResult.required).toEqual(["page", "version", "forked_from"]);
    expect(schemas.ForkResult.properties.forked_from).toMatchObject(ref("ForkSource"));
  });

  it("shows a fork's source only through Page.forked_from, and nowhere else", () => {
    const page = schemas.Page;
    expect(page.properties.forked_from).toMatchObject(ref("ForkSourceOrNull"));
    // Not required yet: today's responses stay valid until #231 sends it.
    expect(page.required).not.toContain("forked_from");
    expect(schemas.ForkSourceOrNull.oneOf).toEqual([ref("ForkSource"), { type: "null" }]);
    expect(schemas.ForkSource.additionalProperties).toBe(false);
    expect(Object.keys(schemas.ForkSource.properties).sort()).toEqual(["page", "version"]);
    for (const k of Object.keys(schemas.Provenance.properties))
      expect(k).not.toMatch(/fork|source_page|upstream/);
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
    expect(data.properties.head).toEqual(ref("VersionRef"));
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
    expect(req.properties.head).toMatchObject(ref("VersionId"));
    expect(req.properties.base_version).toMatchObject(ref("VersionId"));
    const reject = op(`${MP}/reject`, "post");
    expect(reject.requestBody?.content["application/json"].schema.required).toEqual(["head"]);
    const examples = (
      op(`${MP}/accept`, "post").responses["409"].content as Record<
        string,
        { examples: Record<string, { value: { error: { details: Record<string, unknown> } } }> }
      >
    )["application/json"].examples;
    expect(examples.stale_head?.value.error.details.reason).toBe("stale_head");
    expect(examples.stale_head?.value.error.details.head).toBeDefined();
    expect(examples.merge_conflict?.value.error.details.conflicts).toBeGreaterThan(0);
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
});

describe("closed proposals stop showing the fork's content (D55)", () => {
  const p = schemas.MergeProposal;
  const head = p.properties.head;
  const hidden = MERGE_PROPOSAL_STATES.filter((s) => !showsHead(s));

  it("hides the head's content in exactly the states core says", () => {
    expect(hidden).toEqual(["rejected", "withdrawn"]);
    expect([...HEAD_SHOWN_STATES]).toEqual(["open", "accepted"]);
    // The schema's own rule: if the state is one of these, the head's content is null.
    expect(p.if).toEqual({ required: ["state"], properties: { state: { enum: hidden } } });
    for (const f of HEAD_CONTENT_FIELDS) {
      expect(p.then.properties.head.properties[f], f).toEqual({ type: "null" });
      expect(p.else.properties.head.properties[f], f).not.toEqual({ type: "null" });
    }
  });

  it("makes those head fields nullable and required, and keeps the version reference", () => {
    expect(head.required).toEqual(expect.arrayContaining([...HEAD_CONTENT_FIELDS, "id", "number"]));
    const nullable = (s: { type?: unknown; oneOf?: unknown[] }) =>
      (Array.isArray(s.type) && s.type.includes("null")) ||
      (s.oneOf ?? []).some((o) => (o as { type?: string }).type === "null");
    for (const f of HEAD_CONTENT_FIELDS) expect(nullable(head.properties[f]), f).toBe(true);
    for (const f of ["id", "number", "kind", "created_at"])
      expect(nullable(head.properties[f]), f).toBe(false);
  });

  it("answers the head's content routes with 409 proposal_state once it isn't served", () => {
    for (const [name, o] of HEAD_ROUTES)
      expect(o.responses["409"], name).toEqual(response("ProposalNotShown"));
    type Example = {
      value: {
        error: {
          code: string;
          details: { reason: string; proposal: { state: string; result?: unknown } };
        };
      };
    };
    const examples: Record<string, Example> =
      spec.components.responses.ProposalNotShown.content["application/json"].examples;
    // One example per closed state that stops a route, each of them a closed state.
    expect(Object.keys(examples).sort()).toEqual(["accepted", "rejected"]);
    for (const [name, ex] of Object.entries(examples)) {
      const { code, details } = ex.value.error;
      expect(code, name).toBe("conflict");
      expect(details.reason, name).toBe("proposal_state");
      expect(details.proposal.state, name).toBe(name);
      expect(showsHeadContent(details.proposal.state as MergeProposalState), name).toBe(false);
    }
    expect(examples.accepted?.value.error.details.proposal.result).toBeDefined();
  });

  it("serves the head's body only while open, and an accepted head's assets only as far as its result shows them", () => {
    expect([...HEAD_CONTENT_STATES]).toEqual(["open"]);
    for (const s of HEAD_CONTENT_STATES) expect(showsHead(s), s).toBe(true);
    const head = ["ast_a", "ast_b", "ast_c"];
    const result = ["ast_c", "ast_x", "ast_a"];
    const want: Record<MergeProposalState, string[] | null> = {
      open: ["ast_a", "ast_b", "ast_c"],
      accepted: ["ast_a", "ast_c"],
      rejected: null,
      withdrawn: null,
    };
    for (const s of MERGE_PROPOSAL_STATES)
      expect(shownHeadAssets(s, head, result), s).toEqual(want[s]);
    // An accept that kept the live version, which shows none of the head's assets.
    expect(shownHeadAssets("accepted", head, [])).toEqual([]);
    // Wherever the list isn't null, GET shows the head's other fields too.
    for (const s of MERGE_PROPOSAL_STATES)
      expect(shownHeadAssets(s, head, result) !== null, s).toBe(showsHead(s));
  });

  it("deletes rejected and withdrawn proposals as long after closing as the trash keeps a page", () => {
    expect(CLOSED_PROPOSAL_RETENTION_DAYS).toBe(30);
    const idx =
      /CREATE INDEX merge_proposals_closed ON merge_proposals \(closed_at\)\s+WHERE state IN \(([^)]*)\)/.exec(
        migration,
      )?.[1];
    expect(idx?.split(",").map((s) => s.trim().replace(/'/g, ""))).toEqual(hidden);
  });
});

describe("assets in a proposal (D55)", () => {
  it("lists the head's assets by id, and serves only those through the proposal", () => {
    const assets = schemas.MergeProposal.properties.head.properties.assets;
    expect(assets.items).toEqual(ref("AssetId"));
    const route = op(`${MP}/assets/{asset_id}`, "get");
    expect(route.parameters).toEqual([param("MergeProposalPath"), param("AssetIdPath")]);
    expect(Object.keys(route.responses).sort()).toEqual(["200", "401", "403", "404", "409", "500"]);
    expect(Object.keys(route.responses["200"].content as object).sort()).toEqual(
      ["application/octet-stream", "image/*"].sort(),
    );
  });

  it("reports what an accepted version can't show", () => {
    const result = schemas.AcceptMergeProposalResult;
    expect(result.required).not.toContain("missing_assets");
    expect(result.properties.missing_assets.items).toEqual(ref("AssetId"));
  });
});

describe("withdrawing after losing the target (D55)", () => {
  const withdraw = op(`${MP}/withdraw`, "post");

  it("answers everyone who can't see the proposal 204 with no body, and never 404", () => {
    expect(withdraw.responses["204"]).toBeDefined();
    expect(withdraw.responses["204"].content).toBeUndefined();
    const ok = withdraw.responses["200"].content as Record<string, { schema: unknown }>;
    expect(ok["application/json"].schema).toEqual(ref("MergeProposal"));
    // The statuses withdrawOutcome can give, plus the idempotency and server ones.
    expect(Object.keys(withdraw.responses).sort()).toEqual(
      ["200", "204", "401", "403", "409", "422", "500"].sort(),
    );
  });

  it("lets PATCH stay on the target's side: it has no 204", () => {
    expect(op(MP, "patch").responses["204"]).toBeUndefined();
  });
});
