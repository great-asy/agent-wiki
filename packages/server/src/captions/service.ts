import { type Actor, isId, type RenditionData, readableWhere } from "@awiki/core";
import { sql } from "kysely";
import type { BlobStore } from "../blobs/index.js";
import type { Db } from "../db/connect.js";
import { sniffMime } from "../http/sniff.js";
import type { JobHandler } from "../jobs/worker.js";
import { readRendition } from "../rendition.js";
import { scopeIds } from "../search/query.js";
import type { Ctx } from "../store/context.js";
import { enqueueJob } from "../store/jobs.js";
import { hashSecret } from "../store/secrets.js";
import { readCtx, transaction } from "../store/tx.js";
import { getVersion } from "../store/versions.js";
import { missingAltImages } from "./images.js";
import type { CaptionProvider } from "./provider.js";

type Entry = Extract<RenditionData, { kind: "image_caption" }>;
const anonymous: Actor = { kind: "anonymous", unlocked: [] };
const MAX_BYTES = 5 * 1024 * 1024;

export function publicPages(ctx: Ctx) {
  return scopeIds(ctx, anonymous, {});
}

function livePublic(ctx: Ctx, version: string) {
  return ctx.q
    .selectFrom("pages")
    .select("pages.id")
    .where("pages.live_version_id", "=", version)
    .where((eb) => readableWhere(eb as never, anonymous));
}

export class Captions {
  constructor(
    private readonly db: Db,
    private readonly blobs: BlobStore,
    private readonly provider: CaptionProvider,
  ) {}

  get fingerprint() {
    return this.provider.fingerprint;
  }

  /** Keyed jobs share the work across replicas and survive restart. Also backfills older versions on enable. */
  async schedule() {
    const ctx = readCtx(this.db);
    const prefix = `caption:${this.fingerprint}:`;
    const rows = await ctx.q
      .selectFrom("pages")
      .innerJoin("renditions", "renditions.version_id", "pages.live_version_id")
      .leftJoin("rendition_captions as c", "c.version_id", "renditions.version_id")
      .leftJoin("jobs", (j) =>
        j.on("jobs.key", "=", sql<string>`${prefix} || ${sql.ref("renditions.version_id")}`),
      )
      .where("pages.id", "in", publicPages(ctx))
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("version_assets")
            .select("asset_id")
            .whereRef("version_id", "=", "renditions.version_id"),
        ),
      )
      .where((eb) =>
        eb.or([eb("c.provider", "is", null), eb("c.provider", "!=", this.fingerprint)]),
      )
      .where((eb) => eb.or([eb("jobs.state", "is", null), eb("jobs.state", "=", "done")]))
      .select("renditions.version_id")
      .limit(100)
      .execute();
    for (const { version_id } of rows) {
      const key = prefix + version_id;
      const job = await enqueueJob(ctx, {
        type: "caption",
        key,
        payload: { version_id, provider: this.fingerprint },
      });
      // It may have become private during an earlier attempt, or the operator switched back to this provider.
      if (job.state === "done")
        await ctx.q
          .updateTable("jobs")
          .set({ state: "queued", attempts: 0, run_after: ctx.now(), updated_at: ctx.now() })
          .where("id", "=", job.id)
          .where("state", "=", "done")
          .execute();
    }
  }

  handler(): JobHandler {
    return {
      maxAttempts: 3,
      run: async (payload, job) => {
        const p = payload as { version_id?: string; provider?: string } | null;
        if (!p || p.provider !== this.fingerprint || !isId("version", p.version_id ?? "")) return;
        try {
          await this.generate(p.version_id as string, job.signal);
        } catch {
          throw new Error("Image caption generation failed.");
        }
      },
    };
  }

  async generate(versionId: string, signal: AbortSignal) {
    const ctx = readCtx(this.db);
    if (!(await livePublic(ctx, versionId).executeTakeFirst())) return;
    const existing = await ctx.q
      .selectFrom("rendition_captions")
      .select("provider")
      .where("version_id", "=", versionId)
      .executeTakeFirst();
    if (existing?.provider === this.fingerprint) return;
    const version = await getVersion(ctx, versionId);
    if (!version) return;
    const rendition = await readRendition(ctx, this.blobs, version);
    const ids = missingAltImages(rendition.markdown);
    const assets = await ctx.q
      .selectFrom("version_assets")
      .innerJoin("assets", "assets.id", "version_assets.asset_id")
      .where("version_assets.version_id", "=", versionId)
      .where("assets.deleted_at", "is", null)
      .where("assets.alt", "is", null)
      .where("assets.size", "<=", MAX_BYTES)
      .where("assets.mime", "in", ["image/png", "image/jpeg", "image/webp"])
      .select(["assets.id", "assets.sha256", "assets.mime"])
      .execute();
    const linked = new Map(assets.map((a) => [a.id, a]));
    const seen = new Map<string, string>();
    const entries: Entry[] = [];
    for (const id of ids) {
      signal.throwIfAborted();
      const asset = linked.get(id);
      if (!asset) continue;
      let caption = seen.get(asset.sha256);
      if (!caption) {
        const bytes = await this.blobs.get(asset.sha256);
        if (!bytes) throw new Error("caption image missing");
        if (bytes.length > MAX_BYTES || sniffMime(bytes) !== asset.mime) continue;
        if (!(await livePublic(ctx, versionId).executeTakeFirst())) return;
        caption = await this.provider.describe(asset.mime, bytes, signal);
        seen.set(asset.sha256, caption);
      }
      entries.push({ kind: "image_caption", id, caption });
    }
    await transaction(this.db, async (tx) => {
      const page = livePublic(tx, versionId);
      if (!(await (tx.dialect === "pg" ? page.forUpdate() : page).executeTakeFirst())) return;
      signal.throwIfAborted();
      const serialized = JSON.stringify(entries);
      const values = {
        provider: this.fingerprint,
        revision: entries.length ? hashSecret(serialized) : "",
        entries: serialized,
        created_at: tx.now(),
      };
      await tx.q
        .insertInto("rendition_captions")
        .values({ version_id: versionId, ...values })
        .onConflict((oc) => oc.column("version_id").doUpdateSet(values))
        .execute();
    });
  }

  async read(ctx: Ctx, version: string): Promise<Entry[]> {
    const row = await ctx.q
      .selectFrom("rendition_captions as c")
      .innerJoin("versions", "versions.id", "c.version_id")
      .innerJoin("pages", "pages.id", "versions.page_id")
      .where("pages.id", "in", publicPages(ctx))
      .where("c.version_id", "=", version)
      .where("c.provider", "=", this.fingerprint)
      .select(["c.entries", "pages.live_version_id"])
      .executeTakeFirst();
    if (!row) return [];
    const entries: Entry[] = JSON.parse(row.entries);
    // An asset used only by historical versions may have been deleted.
    if (!entries.length || row.live_version_id === version) return entries;
    const assets = await ctx.q
      .selectFrom("version_assets")
      .innerJoin("assets", "assets.id", "version_assets.asset_id")
      .where("version_id", "=", version)
      .where("assets.deleted_at", "is", null)
      .select("assets.id")
      .execute();
    const available = new Set(assets.map((asset) => asset.id));
    return entries.filter((entry) => available.has(entry.id));
  }
}
