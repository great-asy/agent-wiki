import { randomBytes } from "node:crypto";
import { AwikiError, type UserRole } from "@awiki/core";
import { sql } from "kysely";
import { type Ctx, isUniqueViolation } from "../../store/context.js";
import { createUser } from "../../store/users.js";
import { LoginFailure } from "./client.js";

export interface VerifiedIdentity {
  issuer: string;
  subject: string;
  email: string;
  role: UserRole;
}

/** Called inside the transaction that creates the local session. */
export async function oidcAccount(ctx: Ctx, identity: VerifiedIdentity) {
  const { issuer, subject, email, role } = identity;
  // Serialize first-time provisioning and email reassignment across replicas.
  if (ctx.dialect === "pg")
    await sql`select pg_advisory_xact_lock(hashtext('awiki.oidc.accounts'))`.execute(ctx.q);
  const existing = await ctx.q
    .selectFrom("oidc_identities")
    .innerJoin("users", "users.id", "oidc_identities.user_id")
    .select(["users.id", "users.disabled_at"])
    .where("issuer", "=", issuer)
    .where("subject", "=", subject)
    .executeTakeFirst();
  if (existing?.disabled_at != null) throw new LoginFailure(403);
  const occupied = await ctx.q
    .selectFrom("users")
    .select("id")
    .where((eb) => eb(eb.fn<string>("lower", ["email"]), "=", email.toLowerCase()))
    .execute();
  if (occupied.some((u) => u.id !== existing?.id)) throw new LoginFailure(409);
  try {
    if (existing) {
      const result = await ctx.q
        .updateTable("users")
        .set({ email, role })
        .where("id", "=", existing.id)
        .where("disabled_at", "is", null)
        .executeTakeFirst();
      if (!Number(result.numUpdatedRows)) throw new LoginFailure(403);
      return existing.id;
    }
    const base =
      (email.split("@")[0] ?? "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .slice(0, 48)
        .replace(/^-|-$/g, "") || "user";
    const occupiedHandle = await ctx.q
      .selectFrom("spaces")
      .select("id")
      .where("name", "=", base)
      .executeTakeFirst();
    const handle = occupiedHandle ? `${base}-${randomBytes(5).toString("hex")}` : base;
    const { user } = await createUser(ctx, { handle, displayName: handle, email, role });
    await ctx.q
      .insertInto("oidc_identities")
      .values({ issuer, subject, user_id: user.id, created_at: ctx.now() })
      .execute();
    return user.id;
  } catch (err) {
    if (isUniqueViolation(err) || (err instanceof AwikiError && err.code === "conflict"))
      throw new LoginFailure(409);
    throw err;
  }
}
