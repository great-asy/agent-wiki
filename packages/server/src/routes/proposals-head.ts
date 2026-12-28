/**
 * A merge proposal's head, for those who see the proposal (§7.10, D55): the
 * comparison with the target, the head's body or the merge, and the assets
 * the head shows. Body and comparison only while `HEAD_CONTENT_STATES`; assets
 * as `shownHeadAssets` says. Nothing here names the fork.
 */
import { type Actor, API_PREFIX, AwikiError, showsHeadContent } from "@awiki/core";
import type { Hono } from "hono";
import type { AppDeps, AppEnv } from "../http/env.js";
import { isRaster } from "../http/sniff.js";
import { shownAssets, stateConflict, viewProposal } from "../proposals/load.js";
import { comparisonJson, mergeNow, mergeSides } from "../proposals/merge.js";
import { getAsset } from "../store/assets.js";
import type { Ctx } from "../store/context.js";
import { readCtx } from "../store/tx.js";

export function proposalHeadRoutes(app: Hono<AppEnv>, deps: AppDeps): void {
  const P = API_PREFIX;
  const read = () => readCtx(deps.db, deps.clock);

  /** A proposal whose head's body is still served (`HEAD_CONTENT_STATES`), else `409`. */
  async function serving(ctx: Ctx, actor: Actor, id: string) {
    const loaded = await viewProposal(ctx, actor, id);
    if (!showsHeadContent(loaded.row.state))
      throw await stateConflict(ctx, loaded.row, { serving: true });
    return loaded;
  }

  app.get(`${P}/merge-proposals/:id/compare`, async (c) => {
    const ctx = read();
    const mode = c.req.query("mode") ?? "text";
    if (mode !== "text" && mode !== "markdown") {
      throw new AwikiError("invalid_argument", "`mode` must be text or markdown.", {
        details: { field: "mode", reason: "invalid" },
      });
    }
    const loaded = await serving(ctx, c.get("auth").actor, c.req.param("id"));
    const sides = await mergeSides(ctx, loaded);
    const outcome = await mergeNow(deps.blobs, sides, loaded.row.id);
    return c.json(await comparisonJson(ctx, deps.blobs, loaded.row.id, sides, outcome, mode));
  });

  app.get(`${P}/merge-proposals/:id/content`, async (c) => {
    const ctx = read();
    const which = c.req.query("which") ?? "head";
    if (which !== "head" && which !== "merged") {
      throw new AwikiError("invalid_argument", "`which` must be head or merged.", {
        details: { field: "which", reason: "invalid" },
      });
    }
    const loaded = await serving(ctx, c.get("auth").actor, c.req.param("id"));
    const sides = await mergeSides(ctx, loaded);
    const outcome = await mergeNow(deps.blobs, sides, loaded.row.id);
    const text = which === "head" ? outcome.texts.head : outcome.text;
    const md = sides.head.kind === "md";
    const headers: Record<string, string> = {
      "Content-Type": `${md ? "text/markdown" : "text/html"}; charset=utf-8`,
      // Named after the proposal, never the fork.
      "Content-Disposition": `attachment; filename="${loaded.row.id}${which === "merged" ? ".merged" : ""}.${md ? "md" : "html"}"`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "no-store",
      "X-Awiki-Version": sides.head.id,
      "X-Awiki-Version-Number": String(sides.head.number),
      "X-Request-Id": c.get("requestId"),
    };
    if (which === "merged") headers["X-Awiki-Live-Version"] = sides.live.id;
    return new Response(text, { status: 200, headers });
  });

  app.get(`${P}/merge-proposals/:id/assets/:asset_id`, async (c) => {
    const ctx = read();
    const loaded = await viewProposal(ctx, c.get("auth").actor, c.req.param("id"));
    const shown = await shownAssets(ctx, loaded.row);
    if (shown === null) throw await stateConflict(ctx, loaded.row, { serving: true });
    const assetId = c.req.param("asset_id");
    const a = shown.includes(assetId) ? await getAsset(ctx, assetId) : undefined;
    const bytes = a && a.deleted_at === null ? await deps.blobs.get(a.sha256) : undefined;
    if (!a || !bytes) {
      throw new AwikiError("not_found", `No asset ${assetId} that you can read.`, {
        hint: "A proposal serves only the assets its head shows (`head.assets`).",
      });
    }
    const inline = isRaster(a.mime);
    return new Response(Buffer.from(bytes), {
      headers: {
        "Content-Type": inline ? a.mime : "application/octet-stream",
        "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${a.id}"`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "private, no-store",
        ETag: `"${a.sha256}"`,
        "X-Request-Id": c.get("requestId"),
      },
    });
  });
}
