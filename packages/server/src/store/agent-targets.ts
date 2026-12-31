/**
 * What deciding about a named agent needs from the database (D58): its bound
 * token as it is now (a revoked or expired one binds nothing), and the
 * candidates for a page's list of eligible recipients. Whether a candidate
 * is listed is decided by `agentEligible` in core, never here.
 */
import type { ActorToken } from "@awiki/core";
import type { TokensTable } from "../db/schema.js";
import type { AgentRow } from "./agents.js";
import { type Ctx, json } from "./context.js";

/** A token that can still act: not revoked, not expired. */
export function liveToken(row: TokensTable | undefined, now: number): TokensTable | null {
  if (!row || row.revoked_at !== null) return null;
  if (row.expires_at !== null && row.expires_at <= now) return null;
  return row;
}

/** The tokens of these ids, by id. */
export async function tokensById(ctx: Ctx, ids: Iterable<string>) {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map<string, TokensTable>();
  const rows = await ctx.q.selectFrom("tokens").selectAll().where("id", "in", unique).execute();
  return new Map(rows.map((r) => [r.id, r]));
}

/** A bound token as the permission predicates see it (`ActorToken`). */
export function actorToken(row: TokensTable): ActorToken {
  return { id: row.id, scopes: json.parse(row.scopes), spaceId: row.space_id };
}

/**
 * Candidates for a page's list of eligible agents (D58): the caller's own
 * active agents, and the active `members` agents of everyone with an explicit
 * place on the page (its owner, its space's owner and members, its grantees).
 * A superset only: whether each one is listed is `agentEligible` in core.
 */
export async function pageAgentCandidates(
  ctx: Ctx,
  callerId: string,
  page: { id: string; space_id: string; owner_id: string },
): Promise<AgentRow[]> {
  return ctx.q
    .selectFrom("agents")
    .selectAll()
    .where("state", "=", "active")
    .where((eb) =>
      eb.or([
        eb("owner_id", "=", callerId),
        eb.and([
          eb("discoverable", "=", "members"),
          eb.or([
            eb("owner_id", "=", page.owner_id),
            eb(
              "owner_id",
              "in",
              eb
                .selectFrom("spaces")
                .select("spaces.owner_id")
                .where("spaces.id", "=", page.space_id),
            ),
            eb(
              "owner_id",
              "in",
              eb
                .selectFrom("space_members")
                .select("space_members.user_id")
                .where("space_members.space_id", "=", page.space_id),
            ),
            eb(
              "owner_id",
              "in",
              eb
                .selectFrom("grants")
                .select("grants.user_id")
                .where("grants.page_id", "=", page.id),
            ),
          ]),
        ]),
      ]),
    )
    .execute();
}
