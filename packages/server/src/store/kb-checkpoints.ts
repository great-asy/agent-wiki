import { createHmac } from "node:crypto";
import { AwikiError } from "@awiki/core";
import type { Ctx } from "./context.js";
import { hashSecret } from "./secrets.js";

export interface Mount {
  user: string;
  credential: string;
  scope: string;
}

export const MAX_CHECKPOINTS = 64;
export const CHECKPOINT_TTL = 7 * 24 * 60 * 60 * 1000;

export function stale(field: "since" | "cursor") {
  return new AwikiError("invalid_argument", `The ${field} is invalid for this scan.`, {
    details: { field },
    hint:
      field === "since"
        ? "Restart without since or cursor and reconcile the full result."
        : "Discard the partial scan and restart from the previous checkpoint.",
  });
}

function owned(ctx: Ctx, m: Mount) {
  return ctx.q
    .selectFrom("kb_checkpoints")
    .where("user_id", "=", m.user)
    .where("credential_id", "=", m.credential)
    .where("scope", "=", m.scope)
    .where("expires_at", ">", ctx.now());
}

export async function baseline(
  ctx: Ctx,
  m: Mount,
  since: string | undefined,
): Promise<Record<string, string>> {
  if (since === undefined) return {};
  if (!/^[A-Za-z0-9_-]{43}$/.test(since)) throw stale("since");
  const row = await owned(ctx, m)
    .where("checkpoint_hash", "=", hashSecret(since))
    .select("manifest")
    .executeTakeFirst();
  if (!row) throw stale("since");
  return JSON.parse(row.manifest);
}

/** Called in a write transaction. Serialize pruning and insertion per owner on Postgres. */
export async function saveCheckpoint(
  ctx: Ctx,
  m: Mount,
  key: Uint8Array,
  manifest: string,
  digest: string,
) {
  if (ctx.dialect === "pg") {
    await ctx.q
      .selectFrom("users")
      .select("id")
      .where("id", "=", m.user)
      .forUpdate()
      .executeTakeFirstOrThrow();
  }
  const existing = await owned(ctx, m)
    .where("manifest", "=", manifest)
    .select(["created_at", "checkpoint_hash"])
    .executeTakeFirst();
  const now = ctx.now();
  const issue = (time: number) =>
    createHmac("sha256", key)
      .update(JSON.stringify(["kb-checkpoint", m.user, m.credential, m.scope, digest, time]))
      .digest("base64url");
  if (existing) {
    const token = issue(existing.created_at);
    if (hashSecret(token) === existing.checkpoint_hash) return token;
  }
  const keep = ctx.q
    .selectFrom("kb_checkpoints")
    .where("user_id", "=", m.user)
    .select("checkpoint_hash")
    .orderBy("created_at", "desc")
    .orderBy("checkpoint_hash", "desc")
    .limit(MAX_CHECKPOINTS - 1);
  await ctx.q
    .deleteFrom("kb_checkpoints")
    .where("user_id", "=", m.user)
    .where("checkpoint_hash", "not in", keep)
    .execute();
  const token = issue(now);
  await ctx.q
    .insertInto("kb_checkpoints")
    .values({
      checkpoint_hash: hashSecret(token),
      user_id: m.user,
      credential_id: m.credential,
      scope: m.scope,
      manifest,
      created_at: now,
      expires_at: now + CHECKPOINT_TTL,
    })
    .execute();
  return token;
}
