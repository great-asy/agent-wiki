/**
 * Named agents as the API shows them (api/openapi.yaml › agents, D58), and the
 * inputs `core/permissions-agents.ts` needs to decide about them.
 *
 * - `AgentOwnerView` is for the agent's owner only: its binding shows the
 *   token's id and name, never a secret.
 * - `AgentRef` is what anyone else sees of an agent: id, name, `owner/name`
 *   label, owner and `online`/`offline`. Never a token, a session id or when
 *   the watcher was last seen.
 *
 * A bound token that was revoked or has expired binds nothing: it is read as
 * unbound everywhere (D58), without a write.
 */
import {
  type Actor,
  type AgentAccess,
  type AgentPresence,
  type AgentTarget,
  agentLabel,
  availability,
  ownerAvailability,
  type PageAccess,
} from "@awiki/core";
import type { TokensTable, UsersTable } from "../db/schema.js";
import { actorToken, liveToken, tokensById } from "../store/agent-targets.js";
import type { AgentRow } from "../store/agents.js";
import type { Ctx } from "../store/context.js";
import { pageAccessMap } from "../store/pages.js";
import { userRef } from "./serialize.js";

/** The users of these ids, by id. */
export async function usersById(ctx: Ctx, ids: Iterable<string>) {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map<string, UsersTable>();
  const rows = await ctx.q.selectFrom("users").selectAll().where("id", "in", unique).execute();
  return new Map(rows.map((r) => [r.id, r]));
}

/** The bound token if it can still act for the agent's owner, else null. */
function boundToken(
  agent: AgentRow,
  tokens: Map<string, TokensTable>,
  now: number,
): TokensTable | null {
  if (agent.token_id === null) return null;
  const t = liveToken(tokens.get(agent.token_id), now);
  return t && t.user_id === agent.owner_id ? t : null;
}

function presence(agent: AgentRow, token: TokensTable | null): AgentPresence {
  return { state: agent.state, boundTokenId: token?.id ?? null, lastSeenAt: agent.last_seen_at };
}

const unknownUser = (id: string) => ({ id, handle: "unknown", display_name: "Unknown user" });

/** `AgentOwnerView` for each row, in order. */
export async function agentsOwnerJson(ctx: Ctx, rows: AgentRow[]) {
  const now = ctx.now();
  const [owners, tokens] = await Promise.all([
    usersById(
      ctx,
      rows.map((r) => r.owner_id),
    ),
    tokensById(
      ctx,
      rows.flatMap((r) => (r.token_id ? [r.token_id] : [])),
    ),
  ]);
  return rows.map((r) => {
    const owner = owners.get(r.owner_id);
    const token = boundToken(r, tokens, now);
    return {
      id: r.id,
      name: r.name,
      label: agentLabel(owner?.handle ?? "unknown", r.name),
      owner: owner ? userRef(owner) : unknownUser(r.owner_id),
      state: r.state,
      discoverable: r.discoverable,
      availability: ownerAvailability(presence(r, token), now),
      binding: token
        ? {
            token: token.id,
            token_name: token.name,
            since: r.bound_at ?? r.updated_at,
            last_seen_at: r.last_seen_at,
          }
        : null,
      created_at: r.created_at,
      updated_at: r.updated_at,
      disabled_at: r.disabled_at,
    };
  });
}

export async function agentOwnerJson(ctx: Ctx, row: AgentRow) {
  const [json] = await agentsOwnerJson(ctx, [row]);
  return json;
}

/** One candidate recipient: what the predicates need, and what the list shows. */
export interface LoadedTarget {
  row: AgentRow;
  owner: UsersTable;
  target: AgentTarget;
  presence: AgentPresence;
}

/**
 * Builds each agent's `AgentTarget` on one page: the agent as `AgentAccess`,
 * its owner acting through the bound token (or, while none is bound, with a
 * browser session's scopes), and the page built for the owner. Agents of
 * disabled or missing users are left out: their owner can't act.
 */
export async function loadTargets(
  ctx: Ctx,
  rows: AgentRow[],
  pageId: string,
): Promise<LoadedTarget[]> {
  const now = ctx.now();
  const [owners, tokens] = await Promise.all([
    usersById(
      ctx,
      rows.map((r) => r.owner_id),
    ),
    tokensById(
      ctx,
      rows.flatMap((r) => (r.token_id ? [r.token_id] : [])),
    ),
  ]);
  // A page's access depends on the user, not on the token: one lookup per owner.
  const pages = new Map<string, PageAccess | undefined>();
  for (const owner of owners.values()) {
    if (owner.disabled_at !== null) continue;
    const actor: Actor = {
      kind: "user",
      userId: owner.id,
      role: owner.role,
      token: null,
      unlocked: [],
    };
    pages.set(owner.id, (await pageAccessMap(ctx, actor, [pageId])).get(pageId));
  }
  const out: LoadedTarget[] = [];
  for (const row of rows) {
    const owner = owners.get(row.owner_id);
    const page = pages.get(row.owner_id);
    if (!owner || owner.disabled_at !== null || !page) continue;
    const token = boundToken(row, tokens, now);
    const agent: AgentAccess = {
      id: row.id,
      ownerId: row.owner_id,
      state: row.state,
      discoverable: row.discoverable,
      boundTokenId: token?.id ?? null,
    };
    const actor: Actor = {
      kind: "user",
      userId: owner.id,
      role: owner.role,
      token: token ? actorToken(token) : null,
      unlocked: [],
    };
    out.push({ row, owner, target: { agent, owner: actor, page }, presence: presence(row, token) });
  }
  return out;
}

/** `AgentRef`: an agent as a recipient. */
export function agentRefJson(t: Pick<LoadedTarget, "row" | "owner" | "presence">, now: number) {
  return {
    id: t.row.id,
    name: t.row.name,
    label: agentLabel(t.owner.handle, t.row.name),
    owner: userRef(t.owner),
    availability: availability(t.presence, now),
  };
}
