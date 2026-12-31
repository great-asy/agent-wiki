/**
 * Named agents (0027, §11.8, D58): a name an owner gives to one watcher. The
 * watcher is the API token in `token_id`, and nothing a client says about
 * itself proves anything. One token binds at most one agent (`agents_token`),
 * names are unique per owner (`agents_owner_name`). Who may do what is
 * `core/permissions-agents.ts`; this module only reads and writes rows.
 *
 * Unbinding, rebinding and disabling release the claims of the token that
 * loses the agent (`pending` again), and disabling also cancels every
 * unfinished request, in the caller's transaction, with one
 * `agent_request.updated` event per changed request (D58, D37).
 */
import {
  AwikiError,
  effectiveRequestState,
  isOpenRequest,
  newId,
  OPEN_AGENT_REQUEST_STATES,
} from "@awiki/core";
import type { AgentRequestsTable, AgentsTable } from "../db/schema.js";
import { type Ctx, isUniqueViolation } from "./context.js";
import { appendEvent } from "./events.js";

export type AgentRow = AgentsTable;

export function getAgent(ctx: Ctx, id: string) {
  return ctx.q.selectFrom("agents").selectAll().where("id", "=", id).executeTakeFirst();
}

export function findAgentByName(ctx: Ctx, ownerId: string, name: string) {
  return ctx.q
    .selectFrom("agents")
    .selectAll()
    .where("owner_id", "=", ownerId)
    .where("name", "=", name)
    .executeTakeFirst();
}

/** The agent a token is bound to as its watcher, if any (whatever the agent's state). */
export function agentOfToken(ctx: Ctx, tokenId: string) {
  return ctx.q.selectFrom("agents").selectAll().where("token_id", "=", tokenId).executeTakeFirst();
}

/** An owner's agents, newest first, after an optional cursor; `limit + 1` rows. */
export function listOwnAgents(
  ctx: Ctx,
  ownerId: string,
  limit: number,
  before?: { c: number; i: string },
) {
  let q = ctx.q.selectFrom("agents").selectAll().where("owner_id", "=", ownerId);
  if (before) {
    q = q.where((eb) =>
      eb.or([
        eb("created_at", "<", before.c),
        eb.and([eb("created_at", "=", before.c), eb("id", "<", before.i)]),
      ]),
    );
  }
  return q
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .limit(limit + 1)
    .execute();
}

export function agentNameTaken(name: string): AwikiError {
  return new AwikiError("conflict", `You already have an agent named "${name}".`, {
    hint: "Pick another name, or rename the other one with `awiki agent rename <name> <new>`.",
    next: ["awiki agent ls --json"],
    details: { reason: "agent_name_taken", field: "name" },
  });
}

export function agentBound(agent: Pick<AgentsTable, "id" | "name">): AwikiError {
  return new AwikiError(
    "conflict",
    `This token is already the watcher of your agent "${agent.name}" (${agent.id}).`,
    {
      hint: "One token watches one agent. Unbind or disable that one first, or use another token.",
      next: [`awiki agent unbind ${agent.id}`],
      details: { reason: "agent_bound", agent: agent.id },
    },
  );
}

/** A unique index the insert or update ran into: the name, or the token. */
function uniqueError(err: unknown, o: { name: string; tokenId: string | null }): unknown {
  if (!isUniqueViolation(err)) return err;
  const e = err as { constraint?: string; message?: string };
  const about = `${e.constraint ?? ""} ${e.message ?? ""}`;
  if (o.tokenId !== null && /token/.test(about)) {
    // A racing bind won; on Postgres the transaction is aborted, so name what we can.
    return new AwikiError("conflict", "This token is already the watcher of another agent.", {
      hint: "One token watches one agent. Unbind or disable that one first, or use another token.",
      next: ["awiki agent ls --json"],
      details: { reason: "agent_bound" },
    });
  }
  return agentNameTaken(o.name);
}

export async function createAgent(
  ctx: Ctx,
  input: {
    ownerId: string;
    name: string;
    discoverable: AgentsTable["discoverable"];
    tokenId: string | null;
  },
): Promise<AgentRow> {
  if (await findAgentByName(ctx, input.ownerId, input.name)) throw agentNameTaken(input.name);
  if (input.tokenId !== null) {
    const bound = await agentOfToken(ctx, input.tokenId);
    if (bound) throw agentBound(bound);
  }
  const now = ctx.now();
  const row: AgentRow = {
    id: newId("agent"),
    owner_id: input.ownerId,
    name: input.name,
    discoverable: input.discoverable,
    state: "active",
    token_id: input.tokenId,
    bound_at: input.tokenId === null ? null : now,
    last_seen_at: null,
    created_at: now,
    updated_at: now,
    disabled_at: null,
  };
  try {
    await ctx.q.insertInto("agents").values(row).execute();
  } catch (err) {
    throw uniqueError(err, { name: input.name, tokenId: input.tokenId });
  }
  return row;
}

/** Renames and changes discoverability. A taken name is `409 agent_name_taken`. */
export async function updateAgentFields(
  ctx: Ctx,
  agent: AgentRow,
  patch: { name?: string; discoverable?: AgentsTable["discoverable"] },
): Promise<AgentRow> {
  const next = { ...agent };
  if (patch.name !== undefined && patch.name !== agent.name) {
    if (await findAgentByName(ctx, agent.owner_id, patch.name)) throw agentNameTaken(patch.name);
    next.name = patch.name;
  }
  if (patch.discoverable !== undefined) next.discoverable = patch.discoverable;
  if (next.name === agent.name && next.discoverable === agent.discoverable) return agent;
  next.updated_at = Math.max(ctx.now(), agent.created_at);
  try {
    await ctx.q
      .updateTable("agents")
      .set({ name: next.name, discoverable: next.discoverable, updated_at: next.updated_at })
      .where("id", "=", agent.id)
      .execute();
  } catch (err) {
    throw uniqueError(err, { name: next.name, tokenId: null });
  }
  return next;
}

type RequestRow = Pick<
  AgentRequestsTable,
  "id" | "group_id" | "page_id" | "thread_id" | "kind" | "agent_id" | "target_user_id"
>;

async function requestEvent(
  ctx: Ctx,
  actorId: string,
  row: RequestRow,
  state: AgentRequestsTable["state"],
): Promise<void> {
  await appendEvent(ctx, {
    type: "agent_request.updated",
    pageId: row.page_id,
    actorId,
    payload: {
      page: row.page_id,
      thread: row.thread_id,
      request: row.id,
      group: row.group_id,
      kind: row.kind,
      agent: row.agent_id,
      target: row.target_user_id,
      state,
      reply: null,
    },
  });
}

const REQUEST_EVENT_COLUMNS = [
  "id",
  "group_id",
  "page_id",
  "thread_id",
  "kind",
  "agent_id",
  "target_user_id",
] as const;

/**
 * Puts the claims `tokenId` holds on the agent's requests back to `pending`
 * (rebinding, unbinding). A claim whose lease already ran out reads as
 * `pending` anyway, so only live claims are changed and announced.
 */
async function releaseClaims(
  ctx: Ctx,
  actorId: string,
  agentId: string,
  tokenId: string,
): Promise<void> {
  const now = ctx.now();
  const held = await ctx.q
    .selectFrom("agent_requests")
    .select(REQUEST_EVENT_COLUMNS)
    .where("agent_id", "=", agentId)
    .where("claimed_by_token", "=", tokenId)
    .where("state", "in", ["claimed", "working"])
    .where("lease_until", ">", now)
    .execute();
  await ctx.q
    .updateTable("agent_requests")
    .set({ state: "pending", claimed_by_token: null, lease_until: null, updated_at: now })
    .where("agent_id", "=", agentId)
    .where("claimed_by_token", "=", tokenId)
    .where("state", "in", ["claimed", "working"])
    .execute();
  for (const row of held) await requestEvent(ctx, actorId, row, "pending");
}

/**
 * Binds `tokenId` as the agent's watcher, replacing the earlier token (whose
 * claims are released). The same token again changes nothing. A token that
 * watches another agent is `409 agent_bound`.
 */
export async function bindAgent(
  ctx: Ctx,
  actorId: string,
  agent: AgentRow,
  tokenId: string,
): Promise<AgentRow> {
  if (agent.token_id === tokenId) return agent;
  const other = await agentOfToken(ctx, tokenId);
  if (other && other.id !== agent.id) throw agentBound(other);
  const now = Math.max(ctx.now(), agent.created_at);
  if (agent.token_id !== null) await releaseClaims(ctx, actorId, agent.id, agent.token_id);
  try {
    await ctx.q
      .updateTable("agents")
      .set({ token_id: tokenId, bound_at: now, last_seen_at: null, updated_at: now })
      .where("id", "=", agent.id)
      .execute();
  } catch (err) {
    throw uniqueError(err, { name: agent.name, tokenId });
  }
  return { ...agent, token_id: tokenId, bound_at: now, last_seen_at: null, updated_at: now };
}

/** Unbinds the watcher, releasing its claims. Requests keep waiting for a new binding. */
export async function unbindAgent(ctx: Ctx, actorId: string, agent: AgentRow): Promise<AgentRow> {
  if (agent.token_id === null) return agent;
  const now = Math.max(ctx.now(), agent.created_at);
  await releaseClaims(ctx, actorId, agent.id, agent.token_id);
  await ctx.q
    .updateTable("agents")
    .set({ token_id: null, bound_at: null, last_seen_at: null, updated_at: now })
    .where("id", "=", agent.id)
    .execute();
  return { ...agent, token_id: null, bound_at: null, last_seen_at: null, updated_at: now };
}

/**
 * Disables the agent: every unfinished request is cancelled
 * (`cancel_reason: "agent_disabled"`) and its claim released, and the watcher
 * is unbound, so its token is free again and delivery stops at once. Enabling
 * starts afresh: an unbound agent that needs `awiki agent bind`.
 */
export async function disableAgent(ctx: Ctx, actorId: string, agent: AgentRow): Promise<AgentRow> {
  if (agent.state === "disabled") return agent;
  const now = Math.max(ctx.now(), agent.created_at);
  // Unfinished as of now (D36): a pending request past its lifetime is expired, not cancelled.
  const open = (
    await ctx.q
      .selectFrom("agent_requests")
      .select([...REQUEST_EVENT_COLUMNS, "state", "lease_until", "expires_at"])
      .where("agent_id", "=", agent.id)
      .where("state", "in", [...OPEN_AGENT_REQUEST_STATES])
      .execute()
  ).filter((r) =>
    isOpenRequest(
      effectiveRequestState(
        { state: r.state, leaseUntil: r.lease_until, expiresAt: r.expires_at },
        now,
      ),
    ),
  );
  if (open.length > 0) {
    await ctx.q
      .updateTable("agent_requests")
      .set({
        state: "cancelled",
        cancel_reason: "agent_disabled",
        claimed_by_token: null,
        lease_until: null,
        updated_at: now,
      })
      .where(
        "id",
        "in",
        open.map((r) => r.id),
      )
      .where("state", "in", [...OPEN_AGENT_REQUEST_STATES])
      .execute();
    for (const row of open) await requestEvent(ctx, actorId, row, "cancelled");
  }
  const next: AgentRow = {
    ...agent,
    state: "disabled",
    disabled_at: now,
    token_id: null,
    bound_at: null,
    last_seen_at: null,
    updated_at: now,
  };
  await ctx.q
    .updateTable("agents")
    .set({
      state: "disabled",
      disabled_at: now,
      token_id: null,
      bound_at: null,
      last_seen_at: null,
      updated_at: now,
    })
    .where("id", "=", agent.id)
    .execute();
  return next;
}

/** Enables a disabled agent again. Its cancelled requests stay cancelled. */
export async function enableAgent(ctx: Ctx, agent: AgentRow): Promise<AgentRow> {
  if (agent.state === "active") return agent;
  const now = Math.max(ctx.now(), agent.created_at);
  await ctx.q
    .updateTable("agents")
    .set({ state: "active", disabled_at: null, updated_at: now })
    .where("id", "=", agent.id)
    .execute();
  return { ...agent, state: "active", disabled_at: null, updated_at: now };
}
