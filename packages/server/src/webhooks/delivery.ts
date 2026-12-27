import { createHmac, randomUUID } from "node:crypto";
import type { Actor, TokenScope } from "@awiki/core";
import type { Selectable } from "kysely";
import type { WebhooksTable } from "../db/schema.js";
import { deliverable, eventJson } from "../events/select.js";
import { type Ctx, json } from "../store/context.js";
import { getSpace } from "../store/spaces.js";
import { getUser } from "../store/users.js";
import { canAdministerWebhook, webhookDestination, webhookSecret } from "./registration.js";

const LEASE = 60_000;
export const WINDOW = 24 * 60 * 60_000;
type Hook = Selectable<WebhooksTable>;

/** Session registrations outlive their creating session. Token registrations
 * keep every restriction of the original credential, including its lifetime. */
async function creator(ctx: Ctx, hook: Hook): Promise<Actor | null> {
  const user = await getUser(ctx, hook.creator_id);
  if (!user || user.disabled_at !== null) return null;
  const actor: Actor = {
    kind: "user",
    userId: user.id,
    role: user.role,
    token: null,
    unlocked: [],
  };
  if (hook.token_id) {
    const token = await ctx.q
      .selectFrom("tokens")
      .select(["id", "space_id", "scopes", "expires_at", "revoked_at"])
      .where("id", "=", hook.token_id)
      .where("user_id", "=", user.id)
      .executeTakeFirst();
    if (
      !token ||
      token.revoked_at !== null ||
      (token.expires_at !== null && token.expires_at <= ctx.now())
    )
      return null;
    actor.token = {
      id: token.id,
      spaceId: token.space_id,
      scopes: json.parse<TokenScope[]>(token.scopes),
    };
  }
  const space = hook.space_id ? await getSpace(ctx, hook.space_id) : null;
  if (space === undefined || !(await canAdministerWebhook(ctx, actor, space))) return null;
  return actor;
}

export const release = { lease_id: null, lease_until: null };
export function advance(seq: number, now: number) {
  return {
    ...release,
    cursor_seq: seq,
    pending_seq: null,
    attempts: 0,
    first_attempt_at: null,
    next_attempt_at: now,
  };
}

/** Claim one event and commit its identity before sending anything. The update
 * serializes competitors, but no database lock is held across the HTTPS call. */
export async function claim(ctx: Ctx, id: string, key: Uint8Array) {
  const now = ctx.now();
  const lease = randomUUID();
  const hook = await ctx.q
    .updateTable("webhooks")
    .set({ lease_id: lease, lease_until: now + LEASE })
    .where("id", "=", id)
    .where("next_attempt_at", "<=", now)
    .where((eb) => eb.or([eb("lease_until", "is", null), eb("lease_until", "<=", now)]))
    .returningAll()
    .executeTakeFirst();
  if (!hook) return null;
  const update = ctx.q.updateTable("webhooks").where("id", "=", id).where("lease_id", "=", lease);
  const events = await ctx.q
    .selectFrom("events")
    .selectAll()
    .where("seq", ">", hook.cursor_seq)
    .orderBy("seq")
    .limit(200)
    .execute();
  let url: string;
  try {
    url = webhookDestination(hook.url).href;
  } catch {
    // A stored address can cease to meet destination policy after an upgrade.
    await update.set(advance(Number(events.at(-1)?.seq ?? hook.cursor_seq), now)).execute();
    return { skipped: true };
  }
  const actor = await creator(ctx, hook);
  const can = actor && deliverable(ctx, actor, hook.space_id);
  const types = new Set(json.parse<string[]>(hook.types));
  let cursor = hook.cursor_seq;
  for (const event of events) {
    const seq = Number(event.seq);
    if (!can || !types.has(event.type) || !(await can(event))) {
      cursor = seq;
      continue;
    }
    const retry = hook.pending_seq === seq;
    const first = retry && hook.first_attempt_at !== null ? hook.first_attempt_at : now;
    const delivery = `${hook.id}.${event.id}`;
    if (now - first >= WINDOW) {
      await update.set(advance(seq, now)).execute();
      return { expired: delivery };
    }
    const attempts = retry ? hook.attempts : 0;
    const body = JSON.stringify(eventJson(event));
    const signature = createHmac("sha256", webhookSecret(key, id)).update(body).digest("hex");
    await update
      .set({ cursor_seq: cursor, pending_seq: seq, first_attempt_at: first, attempts })
      .execute();
    return {
      lease,
      seq,
      first,
      attempts,
      url,
      body,
      delivery,
      headers: {
        "Content-Type": "application/json",
        "X-Awiki-Signature": `sha256=${signature}`,
        "X-Awiki-Delivery": delivery,
        "X-Awiki-Event": event.type,
      },
    };
  }
  await update.set(advance(cursor, now)).execute();
  return cursor === hook.cursor_seq ? null : { skipped: true };
}
