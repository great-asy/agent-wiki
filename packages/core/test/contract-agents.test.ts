import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  AGENT_AVAILABILITY,
  AGENT_DISCOVERABILITY,
  AGENT_NAME_MAX,
  AGENT_NAME_PATTERN,
  AGENT_OWNER_AVAILABILITY,
  AGENT_REQUEST_KINDS,
  AGENT_REQUEST_LIMITS,
  AGENT_REQUEST_STATES,
  AGENT_STATES,
  CANCEL_REASONS,
  OPEN_AGENT_REQUEST_STATES,
} from "../src/agents.js";
import { ID_PREFIXES } from "../src/ids.js";

// The named agents contract (D58): api/openapi.yaml, docs/errors.md and
// migration 0027 agree with core/agents.ts, and the legacy handoff contract
// (D21) is untouched. What the predicates allow is permissions-agents.test.ts;
// what the database refuses is server/test/migrations.test.ts and
// server/test/store/agent-requests-schema.test.ts.

const root = new URL("../../../", import.meta.url);
const spec = parse(readFileSync(new URL("api/openapi.yaml", root), "utf8"));
const errorsDoc = readFileSync(new URL("docs/errors.md", root), "utf8");
const migration = readFileSync(
  new URL("packages/server/migrations/0027_agent_targets.sql", root),
  "utf8",
);
const sql = migration.replace(/--[^\n]*/g, "").replace(/\s+/g, " ");
const schemas = spec.components.schemas;
const paths = spec.paths;
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const flat = (t: string) => t.replace(/\s+/g, " ");

type Operation = {
  description: string;
  security?: unknown;
  parameters?: { $ref?: string; name?: string }[];
  responses: Record<string, { $ref?: string; content?: Record<string, { schema: unknown }> }>;
  requestBody?: { content: Record<string, { schema: Record<string, unknown> }> };
};
const op = (path: string, method: string): Operation => paths[path][method];
const RQ = "/agent-requests/{agent_request_id}";
const AGENT_OPS: [string, Operation][] = [
  ["GET /agents", op("/agents", "get")],
  ["POST /agents", op("/agents", "post")],
  ["GET /agents/{id}", op("/agents/{agent_id}", "get")],
  ["PATCH /agents/{id}", op("/agents/{agent_id}", "patch")],
  ["PUT …/binding", op("/agents/{agent_id}/binding", "put")],
  ["DELETE …/binding", op("/agents/{agent_id}/binding", "delete")],
  ["GET /pages/{id}/agents", op("/pages/{page_id}/agents", "get")],
  ["POST /comments/{id}/agent-requests", op("/comments/{comment_id}/agent-requests", "post")],
  ["GET /agent-requests", op("/agent-requests", "get")],
  ["POST /agent-requests/watch", op("/agent-requests/watch", "post")],
  ["GET …", op(RQ, "get")],
  ...(["claim", "working", "done", "failed", "cancel", "retry"] as const).map(
    (a) => [`POST …/${a}`, op(`${RQ}/${a}`, "post")] as [string, Operation],
  ),
];
const sqlList = (re: RegExp) =>
  (re.exec(sql)?.[1] ?? "").split(",").map((s) => s.trim().replace(/'/g, ""));

describe("named agents contract (D58)", () => {
  it("agrees with core and the migration on states, kinds and limits", () => {
    expect(schemas.AgentState.enum).toEqual([...AGENT_STATES]);
    expect(schemas.AgentDiscoverability.enum).toEqual([...AGENT_DISCOVERABILITY]);
    expect(schemas.AgentAvailability.enum).toEqual([...AGENT_AVAILABILITY]);
    expect(schemas.AgentOwnerView.properties.availability.enum).toEqual([
      ...AGENT_OWNER_AVAILABILITY,
    ]);
    expect(schemas.AgentRequestKind.enum).toEqual([...AGENT_REQUEST_KINDS]);
    expect(schemas.AgentRequestState.enum).toEqual([...AGENT_REQUEST_STATES]);
    expect(schemas.AgentRequest.properties.cancel_reason.oneOf[0].enum).toEqual([
      ...CANCEL_REASONS,
    ]);
    expect(sqlList(/state TEXT NOT NULL CHECK \(state IN \(([^)]*)\)\), note/)).toEqual([
      ...AGENT_REQUEST_STATES,
    ]);
    expect(sqlList(/kind TEXT NOT NULL CHECK \(kind IN \(([^)]*)\)\)/)).toEqual([
      ...AGENT_REQUEST_KINDS,
    ]);
    expect(sqlList(/discoverable TEXT NOT NULL CHECK \(discoverable IN \(([^)]*)\)\)/)).toEqual([
      ...AGENT_DISCOVERABILITY,
    ]);
    expect(sqlList(/cancel_reason TEXT CHECK \(cancel_reason IN \(([^)]*)\)\)/)).toEqual([
      ...CANCEL_REASONS,
    ]);
    expect(schemas.AgentName.pattern).toBe(AGENT_NAME_PATTERN.source);
    expect(schemas.AgentName.maxLength).toBe(AGENT_NAME_MAX);
    expect(sql).toContain(`CHECK (length(name) BETWEEN 1 AND ${AGENT_NAME_MAX})`);
    const create = op("/comments/{comment_id}/agent-requests", "post");
    const body = create.requestBody?.content["application/json"]?.schema as {
      properties: { agents: { maxItems: number } };
    };
    expect(body.properties.agents.maxItems).toBe(AGENT_REQUEST_LIMITS.recipients);
    expect(schemas.AgentRequestBatch.properties.recipients.maxItems).toBe(
      AGENT_REQUEST_LIMITS.recipients,
    );
    expect(schemas.HandoffNote.maxLength).toBe(AGENT_REQUEST_LIMITS.note);
    expect(schemas.CommentBody.maxLength).toBe(AGENT_REQUEST_LIMITS.reply);
  });

  it("uses the core id prefixes", () => {
    expect(schemas.AgentId.pattern).toBe(`^${ID_PREFIXES.agent}_[0-9a-hjkmnp-tv-z]{12}$`);
    expect(schemas.AgentRequestId.pattern).toBe(
      `^${ID_PREFIXES.agent_request}_[0-9a-hjkmnp-tv-z]{12}$`,
    );
    expect(schemas.AgentRequestGroupId.pattern).toBe(
      `^${ID_PREFIXES.agent_request_group}_[0-9a-hjkmnp-tv-z]{12}$`,
    );
  });

  it("resolves D21 per recipient: one unfinished request per (thread, agent)", () => {
    const open = OPEN_AGENT_REQUEST_STATES.map((s) => `'${s}'`).join(", ");
    expect(sql).toContain(
      `CREATE UNIQUE INDEX agent_requests_open ON agent_requests (thread_id, agent_id) WHERE state IN (${open})`,
    );
    // The author handoff rule is not touched: 0027 neither alters nor drops anything.
    expect(sql).not.toMatch(/\b(ALTER|DROP)\b/);
    expect(sql).not.toMatch(/\bhandoffs\b/);
  });

  it("guarantees one answer and one retry per request, in its group, for its agent", () => {
    expect(sql).toContain(
      "CREATE UNIQUE INDEX agent_requests_reply ON agent_requests (reply_comment_id)",
    );
    expect(sql).toContain("CREATE UNIQUE INDEX agent_requests_retry ON agent_requests (retry_of)");
    expect(sql).toContain(
      "FOREIGN KEY (retry_of, group_id, agent_id) REFERENCES agent_requests (id, group_id, agent_id)",
    );
    expect(sql).toContain(
      "FOREIGN KEY (agent_id, target_user_id) REFERENCES agents (id, owner_id)",
    );
    expect(sql).toContain("FOREIGN KEY (page_id, version_id) REFERENCES versions (page_id, id)");
    expect(sql).toContain("CREATE UNIQUE INDEX agents_token ON agents (token_id)");
  });

  it("asks for sign-in where it should and documents each CLI command", () => {
    for (const [name, o] of AGENT_OPS) {
      expect(o.description, name).toMatch(/CLI|awiki /);
      if (name === "GET …") continue; // any reader of the page, as GET /handoffs/{id}
      expect(o.responses, name).toHaveProperty("401");
    }
  });

  it("puts an Idempotency-Key on every write that creates or changes state", () => {
    for (const [name, o] of AGENT_OPS) {
      if (!/^(POST|PATCH|PUT)/.test(name)) continue;
      expect(o.parameters ?? [], name).toContainEqual({
        $ref: "#/components/parameters/IdempotencyKey",
      });
    }
  });

  it("binds watchers by token, never by a client-supplied name or session", () => {
    const bind = op("/agents/{agent_id}/binding", "put");
    expect(bind.requestBody).toBeUndefined(); // the calling token is the binding
    expect(flat(bind.description)).toContain('reason: "token_required"');
    const register = op("/agents", "post");
    const props = Object.keys(
      (register.requestBody?.content["application/json"]?.schema.properties ?? {}) as object,
    );
    expect(props.sort()).toEqual(["discoverable", "name"]);
    expect(flat(register.description)).toContain("only the token does");
    const watch = op("/agent-requests/watch", "post");
    const wprops = Object.keys(
      (watch.requestBody?.content["application/json"]?.schema.properties ?? {}) as object,
    );
    expect(wprops).not.toContain("session");
    expect(wprops).toContain("agent");
  });

  it("shows other people's agents only as recipients, without secrets or session ids", () => {
    expect(schemas.AgentRef.additionalProperties).toBe(false);
    expect(Object.keys(schemas.AgentRef.properties).sort()).toEqual(
      ["availability", "id", "label", "name", "owner"].sort(),
    );
    const list = op("/pages/{page_id}/agents", "get");
    expect(list.responses["200"]?.content?.["application/json"]?.schema).toEqual({
      allOf: [
        ref("ListEnvelope"),
        { properties: { items: { type: "array", items: ref("AgentRef") } } },
      ],
    });
    const d = flat(list.description);
    expect(d).toContain("before pagination");
    expect(d).toContain("There is no global directory");
    expect(d).toContain("reading an internal or public page is not a place");
    // Only the owner sees an agent as an object.
    expect(flat(op("/agents/{agent_id}", "get").description)).toContain("`404` to everyone else");
    // Owner view: a token id and name, never a secret.
    const binding = schemas.AgentOwnerView.properties.binding.oneOf[1];
    expect(Object.keys(binding.properties).sort()).toEqual(
      ["last_seen_at", "since", "token", "token_name"].sort(),
    );
  });

  it("never shows a token or session in a request, and keeps events to ids", () => {
    const r = schemas.AgentRequest;
    expect(r.additionalProperties).toBe(false);
    expect(Object.keys(r.properties)).not.toContain("token");
    expect(Object.keys(r.properties)).not.toContain("session");
    expect(Object.keys(r.properties.claim.oneOf[1].properties)).toEqual(["until"]);
    const ev = schemas.AgentRequestEventData;
    expect(ev.additionalProperties).toBe(false);
    for (const k of Object.keys(ev.properties)) expect(k).not.toMatch(/note|body|title|name|text/);
    expect(spec.components.schemas.EventType.enum).toEqual(
      expect.arrayContaining(["agent_request.created", "agent_request.updated"]),
    );
    expect(schemas.Event.properties.data.oneOf).toContainEqual(ref("AgentRequestEventData"));
  });

  it("defines answer-only outcomes and the per-kind done body", () => {
    const done = op(`${RQ}/done`, "post");
    const props = Object.keys(
      (done.requestBody?.content["application/json"]?.schema.properties ?? {}) as object,
    );
    expect(props.sort()).toEqual(["keep_open", "note", "reply", "version"]);
    const d = flat(done.description);
    expect(d).toContain("never change, and no sibling request changes");
    expect(d).toContain("never posts twice");
    expect(d).toContain("never starts another request");
    expect(schemas.AgentRequestKind.description).toContain("answer only");
  });

  it("keeps a retry from repeating completed work", () => {
    const d = flat(op(`${RQ}/retry`, "post").description);
    expect(d).toContain("from `failed`, `expired` or `cancelled`");
    expect(d).toContain("never retried");
    expect(d).toContain("at most once");
  });

  it("stops agents from asking agents (no reply loops)", () => {
    const d = flat(op("/comments/{comment_id}/agent-requests", "post").description);
    expect(d).toContain('reason: "agent_token"');
    expect(d).toContain("Mentions, quotes and replies never send anything (D11)");
    expect(schemas.ForbiddenDetails.properties.reason.enum).toEqual(
      expect.arrayContaining(["not_bound", "not_requester", "agent_token"]),
    );
  });

  it("keeps the two queues separate and the legacy handoff routes as they were", () => {
    expect(flat(op("/agent-requests/watch", "post").description)).toContain(
      "the two queues are separate",
    );
    // D21's routes keep their bodies: no agent, kind or recipients sneak in.
    const create = op("/comments/{comment_id}/handoffs", "post");
    expect(
      Object.keys(
        (create.requestBody?.content["application/json"]?.schema.properties ?? {}) as object,
      ),
    ).toEqual(["note"]);
    const watch = op("/handoffs/watch", "post");
    expect(
      Object.keys(
        (watch.requestBody?.content["application/json"]?.schema.properties ?? {}) as object,
      ).sort(),
    ).toEqual(["page", "session", "timeout"]);
    expect(schemas.HandoffState.enum).toEqual([
      "pending",
      "claimed",
      "working",
      "done",
      "failed",
      "expired",
    ]);
  });

  it("lists the new reasons in the spec and in docs/errors.md", () => {
    const reasons = schemas.ConflictDetails.properties.reason.enum as string[];
    for (const r of [
      "agent_unavailable",
      "agent_name_taken",
      "agent_bound",
      "request_open",
      "request_state",
      "request_blocked",
    ]) {
      expect(reasons, r).toContain(r);
      expect(errorsDoc, r).toContain(`| \`${r}\` |`);
    }
    for (const r of ["not_bound", "not_requester", "agent_token"]) expect(errorsDoc).toContain(r);
    for (const r of ["token_required", "too_many_recipients", "reply_required", "not_for_kind"]) {
      expect(errorsDoc).toContain(r);
    }
  });

  it("adds notifications for the agent's owner and the requester", () => {
    const kinds = schemas.Notification.properties.kind.enum as string[];
    expect(kinds).toEqual(expect.arrayContaining(["agent_request", "agent_request_result"]));
    expect(schemas.Notification.properties.request.oneOf[0].properties.agent).toEqual(
      ref("AgentRef"),
    );
  });

  it("attributes a reply to the accountable user and the agent", () => {
    const via = schemas.Comment.properties.via_agent;
    expect(schemas.Comment.required).not.toContain("via_agent"); // old servers omit it
    expect(via.oneOf[1].required).toEqual(["agent", "request"]);
    expect(flat(via.description)).toContain("`author` is the agent's owner, the accountable user");
    expect(schemas.Provenance.properties.agent_target.readOnly).toBe(true);
  });
});
