/**
 * `GET /pages/:id/reads` (D54, §18.6): how many people read a page in the
 * last 7 and 30 finished UTC days. Signed-in callers with `canRead` (tokens
 * need `read`); a page they can't read is `404`, like every page route.
 *
 * The answer is the same for every caller: nothing below looks at who asks,
 * past the access check. It names nobody and gives no time finer than
 * `through`'s date.
 */
import { API_PREFIX } from "@awiki/core";
import type { Hono } from "hono";
import { requireUser } from "../http/auth.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { loadPage } from "../http/pages.js";
import { dayDate, pageReadCounts } from "../store/read-stats.js";
import { readCtx } from "../store/tx.js";

export function readsRoutes(app: Hono<AppEnv>, deps: AppDeps): void {
  app.get(`${API_PREFIX}/pages/:page_id/reads`, async (c) => {
    const auth = requireUser(c);
    const ctx = readCtx(deps.db, deps.clock);
    const { page } = await loadPage(ctx, auth.actor, c.req.param("page_id"), "read");
    const counts = await pageReadCounts(ctx, page.id);
    // Moves once an hour at most; a shared cache must not keep one caller's answer for another.
    c.header("Cache-Control", "private, no-cache");
    return c.json({
      page: page.id,
      through: dayDate(counts.through),
      last_7_days: counts.last_7_days,
      last_30_days: counts.last_30_days,
    });
  });
}
