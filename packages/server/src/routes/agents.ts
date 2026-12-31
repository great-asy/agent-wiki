/**
 * Named agents: the registry and a page's eligible recipients (#226, §11.8,
 * D58, api/openapi.yaml › agents). Who may do what is decided only by
 * `registerAgentDenial`, `agentManageDenial`, `agentRequestDenial` and
 * `agentEligible` in core (hard rule 6).
 *
 * The watcher is the token: registering with a token, or `PUT …/binding`,
 * binds the calling token, and nothing a client says about itself (a display
 * name, an agent session id) is ever taken as proof. Nobody but its owner
 * sees an agent as an object; others see it only as a recipient on a page
 * (`AgentRef`), filtered before pagination and never as a global directory.
 *
 * The requests people send to agents (`/agent-requests…`) are #228–#230.
 */
import {
  type Actor,
  AGENT_DISCOVERABILITY,
  AGENT_REQUEST_KINDS,
  AGENT_STATES,
  type AgentDiscoverability,
  type AgentRequestKind,
  type AgentState,
  API_PREFIX,
  AwikiError,
  agentEligible,
  agentManageDenial,
  agentRequestDenial,
  type CommentsMode,
  type Denial,
  isAgentName,
  isId,
  registerAgentDenial,
} from "@awiki/core";
import type { Context, Hono } from "hono";
import { agentOwnerJson, agentRefJson, agentsOwnerJson, loadTargets } from "../http/agent-json.js";
import { requireUser } from "../http/auth.js";
import { encodeCursor, pageQuery } from "../http/body.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { invalid } from "../http/handoff-args.js";
import { idempotentWrite } from "../http/idempotent.js";
import { displayOf } from "../http/page-json.js";
import { denialError, loadPage } from "../http/pages.js";
import { FixedWindowLimiter } from "../http/rate-limit.js";
import { objectBody, scopeForbidden } from "../http/sharing-args.js";
import { pageAgentCandidates } from "../store/agent-targets.js";
import {
  type AgentRow,
  agentOfToken,
  bindAgent,
  createAgent,
  disableAgent,
  enableAgent,
  getAgent,
  listOwnAgents,
  unbindAgent,
  updateAgentFields,
} from "../store/agents.js";
import type { Ctx } from "../store/context.js";
import { readCtx } from "../store/tx.js";

/** Registrations per user: plenty for people, a brake for a runaway script. */
export function agentLimiter(clock?: ConstructorParameters<typeof FixedWindowLimiter>[1]) {
  return new FixedWindowLimiter({ limit: 30, windowMs: 60 * 60 * 1000 }, clock);
}

export function agentNotFound(ref: string): AwikiError {
  return new AwikiError("not_found", `No agent ${ref} of yours.`, {
    hint: "List your agents with `awiki agent ls`; register one with `awiki agent register <name>`.",
    next: ["awiki agent ls --json"],
  });
}

/** A denial about an agent, not a page: a missing scope is a 403, the rest the agent's 404. */
function agentDenialError(denial: Denial, ref: string): AwikiError {
  if (denial.code === "forbidden" && denial.reason === "scope") return scopeForbidden(denial.need);
  if (denial.code === "forbidden" && denial.need === "comment") {
    return new AwikiError("forbidden", "Sign in to manage agents.", {
      hint: "Sign in with `awiki login <url>`.",
      details: { need: "comment" },
    });
  }
  return agentNotFound(ref);
}

function nameArg(v: unknown, field = "name"): string {
  if (typeof v !== "string" || !isAgentName(v)) {
    throw new AwikiError(
      "invalid_argument",
      `\`${field}\` must be 1–32 lower-case letters, digits and inner hyphens.`,
      {
        hint: "For example reviewer, docs-bot or qa2.",
        details: { field, reason: v === undefined ? "missing" : "pattern" },
      },
    );
  }
  return v;
}

function enumArg<T extends string>(v: unknown, field: string, values: readonly T[]): T {
  if (typeof v !== "string" || !(values as readonly string[]).includes(v)) {
    throw invalid(field, `\`${field}\` must be one of ${values.join(", ")}.`);
  }
  return v as T;
}

function tokenRequired(): AwikiError {
  return new AwikiError("invalid_argument", "Only an API token can be an agent's watcher.", {
    hint: "Run `awiki agent bind <name>` with the watcher's token (AWIKI_TOKEN, or the one `awiki login` stored); a browser can't watch.",
    details: { reason: "token_required" },
  });
}

/** Why the caller can't list a page's agents, as the error the API returns. */
function askDenialError(denial: Denial, page: Parameters<typeof denialError>[1]): AwikiError {
  if (denial.code === "forbidden" && denial.reason === "agent_token") {
    return new AwikiError("forbidden", "A token bound to an agent can't ask agents.", {
      hint: "Agents don't start other agents' work. Ask from a browser or a token that isn't an agent's watcher.",
      details: { need: "person", reason: "agent_token" },
    });
  }
  if (denial.code === "forbidden" && denial.reason === "comments_off") {
    return new AwikiError("forbidden", "Comments are turned off on this page.", {
      hint: "Questions and reviews are answered in a comment; ask for a fix, or turn comments on.",
      details: { need: "comment", reason: "comments_off" },
    });
  }
  return denialError(denial, page);
}

/** The keys a page's list is sorted by: the caller's own first, then owner handle, name, id. */
type SortKey = [number, string, string, string];

function compareKeys(a: SortKey, b: SortKey): number {
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as string | number;
    const y = b[i] as string | number;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}

function cursorKey(raw: unknown): SortKey {
  const k = raw as unknown[];
  if (
    !Array.isArray(k) ||
    k.length !== 4 ||
    typeof k[0] !== "number" ||
    k.slice(1).some((v) => typeof v !== "string")
  ) {
    throw invalid("cursor", "`cursor` is not one this server issued.");
  }
  return k as SortKey;
}

export function agentRoutes(app: Hono<AppEnv>, deps: AppDeps, limiter: FixedWindowLimiter): void {
  const P = API_PREFIX;
  const read = () => readCtx(deps.db, deps.clock);

  /** One of the caller's agents, or its 404 (also when it is someone else's). */
  async function ownAgent(ctx: Ctx, actor: Actor, id: string): Promise<AgentRow> {
    const row = isId("agent", id) ? await getAgent(ctx, id) : undefined;
    if (!row) throw agentNotFound(id);
    const denial = agentManageDenial(actor, {
      id: row.id,
      ownerId: row.owner_id,
      state: row.state,
      discoverable: row.discoverable,
      boundTokenId: row.token_id,
    });
    if (denial) throw agentDenialError(denial, id);
    return row;
  }

  function signedIn(c: Context<AppEnv>) {
    const auth = requireUser(c);
    const denial = registerAgentDenial(auth.actor);
    if (denial) throw agentDenialError(denial, "");
    return auth;
  }

  // The registry. ---------------------------------------------------------------

  app.get(`${P}/agents`, async (c) => {
    const auth = signedIn(c);
    const ctx = read();
    const { limit, cursor } = pageQuery<{ c: number; i: string }>(c);
    const rows = await listOwnAgents(ctx, auth.user.id, limit, cursor);
    const shown = rows.slice(0, limit);
    const last = shown[shown.length - 1];
    return c.json({
      items: await agentsOwnerJson(ctx, shown),
      next_cursor:
        rows.length > limit && last ? encodeCursor({ c: last.created_at, i: last.id }) : null,
    });
  });

  app.post(`${P}/agents`, async (c) => {
    const auth = signedIn(c);
    const { raw, body } = await objectBody(c, ["name", "discoverable"], { required: true });
    const name = nameArg(body.name);
    const discoverable: AgentDiscoverability =
      body.discoverable === undefined || body.discoverable === null
        ? "members"
        : enumArg(body.discoverable, "discoverable", AGENT_DISCOVERABILITY);
    limiter.check(auth.user.id);
    limiter.hit(auth.user.id);
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: "POST /agents", rawBody: raw },
      async (tx) => {
        // With a token, that token is the watcher; from a browser it starts unbound.
        const row = await createAgent(tx, {
          ownerId: auth.user.id,
          name,
          discoverable,
          tokenId: auth.token?.id ?? null,
        });
        return { status: 201, body: await agentOwnerJson(tx, row) };
      },
    );
  });

  app.get(`${P}/agents/:agent_id`, async (c) => {
    const auth = requireUser(c);
    const ctx = read();
    const row = await ownAgent(ctx, auth.actor, c.req.param("agent_id"));
    return c.json(await agentOwnerJson(ctx, row));
  });

  app.patch(`${P}/agents/:agent_id`, async (c) => {
    const auth = requireUser(c);
    const { raw, body } = await objectBody(c, ["name", "discoverable", "state"], {
      required: true,
    });
    if (Object.keys(body).length === 0) {
      throw invalid("body", "Give at least one of `name`, `discoverable` and `state`.", "missing");
    }
    const name = body.name === undefined ? undefined : nameArg(body.name);
    const discoverable =
      body.discoverable === undefined
        ? undefined
        : enumArg(body.discoverable, "discoverable", AGENT_DISCOVERABILITY);
    const state: AgentState | undefined =
      body.state === undefined ? undefined : enumArg(body.state, "state", AGENT_STATES);
    const id = c.req.param("agent_id");
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: "PATCH /agents/:agent_id", rawBody: `${id}\n${raw}` },
      async (tx) => {
        let row = await ownAgent(tx, auth.actor, id);
        row = await updateAgentFields(tx, row, {
          ...(name !== undefined ? { name } : {}),
          ...(discoverable !== undefined ? { discoverable } : {}),
        });
        if (state === "disabled") row = await disableAgent(tx, auth.user.id, row);
        if (state === "active") row = await enableAgent(tx, row);
        return { status: 200, body: await agentOwnerJson(tx, row) };
      },
    );
  });

  app.put(`${P}/agents/:agent_id/binding`, async (c) => {
    const auth = requireUser(c);
    const { raw } = await objectBody(c, []);
    const id = c.req.param("agent_id");
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: "PUT /agents/:agent_id/binding", rawBody: `${id}\n${raw}` },
      async (tx) => {
        const row = await ownAgent(tx, auth.actor, id);
        // The calling token itself, never a name or session it sends (D58).
        if (!auth.token) throw tokenRequired();
        const bound = await bindAgent(tx, auth.user.id, row, auth.token.id);
        return { status: 200, body: await agentOwnerJson(tx, bound) };
      },
    );
  });

  app.delete(`${P}/agents/:agent_id/binding`, async (c) => {
    const auth = requireUser(c);
    const id = c.req.param("agent_id");
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: "DELETE /agents/:agent_id/binding", rawBody: id },
      async (tx) => {
        const row = await ownAgent(tx, auth.actor, id);
        await unbindAgent(tx, auth.user.id, row);
        return { status: 204, body: null };
      },
    );
  });

  // A page's eligible recipients. -----------------------------------------------

  app.get(`${P}/pages/:page_id/agents`, async (c) => {
    const auth = requireUser(c);
    const rawKind = c.req.query("kind");
    const kind: AgentRequestKind =
      rawKind === undefined || rawKind === ""
        ? "review"
        : enumArg(rawKind, "kind", AGENT_REQUEST_KINDS);
    const { limit, cursor } = pageQuery<unknown>(c);
    const after = cursor === undefined ? undefined : cursorKey(cursor);
    const ctx = read();
    const { page, access } = await loadPage(ctx, auth.actor, c.req.param("page_id"), "read");
    const comments = displayOf(page).comments as CommentsMode;
    const callerIsAgent =
      auth.token !== null && (await agentOfToken(ctx, auth.token.id)) !== undefined;
    const denial = agentRequestDenial(auth.actor, access, kind, comments, callerIsAgent);
    if (denial) throw askDenialError(denial, page);

    // The whole candidate set is filtered by `agentEligible` before paging (hard rule 6).
    const candidates = await pageAgentCandidates(ctx, auth.user.id, page);
    const eligible = (await loadTargets(ctx, candidates, page.id))
      .filter((t) => agentEligible(auth.actor, t.target, kind, comments))
      .map((t) => ({
        t,
        key: [
          t.row.owner_id === auth.user.id ? 0 : 1,
          t.owner.handle,
          t.row.name,
          t.row.id,
        ] as SortKey,
      }))
      .sort((a, b) => compareKeys(a.key, b.key));
    const rest = after ? eligible.filter((e) => compareKeys(e.key, after) > 0) : eligible;
    const shown = rest.slice(0, limit);
    const last = shown[shown.length - 1];
    const now = ctx.now();
    return c.json({
      items: shown.map((e) => agentRefJson(e.t, now)),
      next_cursor: rest.length > limit && last ? encodeCursor(last.key) : null,
    });
  });
}
