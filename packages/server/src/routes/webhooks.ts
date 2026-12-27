import {
  type Actor,
  API_PREFIX,
  AwikiError,
  isId,
  NAME_PATTERN,
  newId,
  type Webhook,
} from "@awiki/core";
import type { Context, Hono } from "hono";
import type { Selectable } from "kysely";
import { passKey } from "../config.js";
import type { SpacesTable, WebhooksTable } from "../db/schema.js";
import { EVENT_TYPES } from "../events/types.js";
import { requireScope } from "../http/auth.js";
import { encodeCursor, jsonBody, pageQuery } from "../http/body.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import type { Ctx } from "../store/context.js";
import { getSpace, getSpaceByName } from "../store/spaces.js";
import { readCtx, transaction } from "../store/tx.js";
import {
  canAdministerWebhook,
  webhookDestination,
  webhookSecret,
} from "../webhooks/registration.js";
import { canSeeFolders, spaceAccessFor } from "./folders.js";

function caller(c: Context<AppEnv>) {
  c.header("Cache-Control", "no-store");
  requireScope(c, "read");
  return requireScope(c, "write");
}

const invalid = (field: string, message: string) =>
  new AwikiError("invalid_argument", message, {
    hint: "Check the webhook fields with awiki webhook --help.",
    details: { field },
  });
const hidden = () =>
  new AwikiError("not_found", "No webhook with that id that you can administer.", {
    hint: "List registrations in the appropriate scope with awiki webhook ls.",
  });
async function managedScope(ctx: Ctx, actor: Actor, name: unknown) {
  let space: SpacesTable | null = null;
  if (name !== undefined) {
    if (typeof name !== "string" || !NAME_PATTERN.test(name))
      throw invalid("space", "Supply a space name.");
    space = (await getSpaceByName(ctx, name)) ?? null;
    if (!space || !(await canAdministerWebhook(ctx, actor, space))) {
      if (space && canSeeFolders(actor, await spaceAccessFor(ctx, actor, space)))
        throw new AwikiError("forbidden", "Only admins can manage webhooks in this space.", {
          hint: "Ask a space admin to manage its webhook registrations.",
        });
      throw new AwikiError("not_found", "No space with that name that you can administer.", {
        hint: "Check the space name and your administrative access.",
      });
    }
  } else if (!(await canAdministerWebhook(ctx, actor, null))) {
    throw new AwikiError(
      "forbidden",
      "Deployment webhook administration requires deployment admin authority.",
      { hint: "Pass a space you administer or use deployment admin credentials." },
    );
  }
  return space;
}
function typesOf(raw: unknown): string[] {
  if (
    !Array.isArray(raw) ||
    !raw.length ||
    raw.length > EVENT_TYPES.length ||
    new Set(raw).size !== raw.length ||
    !raw.every((t) => (EVENT_TYPES as readonly unknown[]).includes(t))
  )
    throw invalid("types", "Supply a nonempty list of distinct, exact event types.");
  return raw;
}
function response(
  row: Pick<Selectable<WebhooksTable>, "id" | "url" | "creator_id" | "types" | "created_at">,
  space: SpacesTable | null,
): Webhook {
  return {
    id: row.id,
    space: space ? { id: space.id, name: space.name } : null,
    creator: row.creator_id,
    origin: new URL(row.url).origin,
    types: JSON.parse(row.types),
    created_at: row.created_at,
  };
}

export function webhookRoutes(app: Hono<AppEnv>, deps: AppDeps) {
  app.get(`${API_PREFIX}/webhooks`, async (c) => {
    const auth = caller(c);
    const ctx = readCtx(deps.db, deps.clock);
    const space = await managedScope(ctx, auth.actor, c.req.query("space"));
    const { cursor, limit } = pageQuery<unknown>(c);
    let q = ctx.q.selectFrom("webhooks").select(["id", "url", "types", "creator_id", "created_at"]);
    q = space ? q.where("space_id", "=", space.id) : q.where("space_id", "is", null);
    if (cursor !== undefined) {
      if (typeof cursor !== "string" || !isId("webhook", cursor))
        throw invalid("cursor", "Invalid webhook list cursor.");
      q = q.where("id", ">", cursor);
    }
    const rows = await q
      .orderBy("id")
      .limit(limit + 1)
      .execute();
    const items = rows.slice(0, limit).map((r) => response(r, space));
    return c.json({
      items,
      next_cursor: rows.length > limit ? encodeCursor(items.at(-1)?.id) : null,
    });
  });
  app.post(`${API_PREFIX}/webhooks`, async (c) => {
    const auth = caller(c);
    const body = await jsonBody(c);
    if (Object.keys(body).some((k) => !["url", "space", "types"].includes(k)))
      throw invalid("body", "Unexpected webhook registration field.");
    const result = await transaction(
      deps.db,
      async (ctx) => {
        const space = await managedScope(ctx, auth.actor, body.space);
        const url = webhookDestination(body.url).href;
        const types = typesOf(body.types);
        const now = ctx.now(),
          id = newId("webhook");
        const latest = await ctx.q
          .selectFrom("events")
          .select((eb) => eb.fn.max("seq").as("seq"))
          .executeTakeFirstOrThrow();
        const row = {
          id,
          space_id: space?.id ?? null,
          token_id: auth.token?.id ?? null,
          creator_id: auth.user.id,
          url,
          types: JSON.stringify(types),
          created_at: now,
          cursor_seq: Number(latest.seq ?? 0),
          next_attempt_at: now,
          pending_seq: null,
          first_attempt_at: null,
          lease_id: null,
          lease_until: null,
        };
        await ctx.q.insertInto("webhooks").values(row).execute();
        return { webhook: response(row, space), secret: webhookSecret(passKey(deps.config), id) };
      },
      deps.clock,
    );
    return c.json(result, 201);
  });
  app.delete(`${API_PREFIX}/webhooks/:webhook_id`, async (c) => {
    const auth = caller(c),
      id = c.req.param("webhook_id");
    if (!isId("webhook", id)) throw hidden();
    await transaction(
      deps.db,
      async (ctx) => {
        const hook = await ctx.q
          .selectFrom("webhooks")
          .select("space_id")
          .where("id", "=", id)
          .executeTakeFirst();
        if (!hook) throw hidden();
        const space = hook.space_id ? await getSpace(ctx, hook.space_id) : null;
        if (space === undefined || !(await canAdministerWebhook(ctx, auth.actor, space)))
          throw hidden();
        const result = await ctx.q.deleteFrom("webhooks").where("id", "=", id).executeTakeFirst();
        if (!result.numDeletedRows) throw hidden();
      },
      deps.clock,
    );
    return c.body(null, 204);
  });
}
