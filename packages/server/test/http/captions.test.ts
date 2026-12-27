import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { CaptionProvider } from "../../src/captions/provider.js";
import { Captions } from "../../src/captions/service.js";
import {
  createApp,
  JobWorker,
  jobHandlers,
  renderVersion,
  SearchIndexer,
} from "../../src/index.js";
import { loadStartConfig } from "../../src/start/config.js";
import { ENGINES } from "../store/harness.js";
import { CONFIG, useApp } from "./app.js";

const png = (n: number) => Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, n]);
const caption = "A red circle.";
function success(res: ServerResponse) {
  res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: caption } }] }));
}

for (const engine of ENGINES) {
  describe(`opt-in vision captions on ${engine.name}`, () => {
    const a = useApp(engine);
    const cleanups: (() => Promise<unknown>)[] = [];
    afterEach(async () => {
      for (const close of cleanups.splice(0).reverse()) await close();
    });

    async function setup(handle: (res: ServerResponse) => void = success) {
      const calls: {
        body: string;
        headers: IncomingHttpHeaders;
        path?: string;
      }[] = [];
      const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        calls.push({ body: Buffer.concat(chunks).toString(), headers: req.headers, path: req.url });
        handle(res);
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      cleanups.push(async () => {
        server.closeAllConnections();
        await new Promise<void>((ok) => server.close(() => ok()));
      });
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      const config = { url, model: "local-vision", key: "fixture-provider-key" };
      const captions = new Captions(a.db(), a.blobs, new CaptionProvider(config));
      const deps = { db: a.db(), blobs: a.blobs, config: CONFIG, clock: a.clock, captions };
      const indexer = new SearchIndexer(deps);
      cleanups.push(() => indexer.close());
      const enabled = createApp({ ...deps, indexer });
      const user = await a.user();
      const token = (await a.token(await a.signIn(user.handle))).secret;
      const get = async (path: string, app = enabled) => {
        const res = await app.request(`/api/v1${path}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(res.status).toBe(200);
        return res.json();
      };
      const upload = async (bytes: Uint8Array, alt = "") => {
        const res = await a.call(
          "POST",
          `/api/v1/assets?filename=private-filename.png&alt=${alt}`,
          { body: bytes, token },
        );
        expect(res.status).toBe(201);
        return res.json.id as string;
      };
      const publish = async (content: string, visibility = "public") => {
        const res = await a.call("POST", "/api/v1/pages", {
          token,
          body: {
            kind: "md",
            title: "confidential context",
            content,
            visibility,
            ...(visibility === "password" && { password: "password" }),
          },
        });
        expect(res.status, res.text).toBe(201);
        await renderVersion(deps, res.json.version.id, new AbortController().signal);
        return { page: res.json.page.id as string, version: res.json.version.id as string };
      };
      const revoke = async (id: string) =>
        expect(
          (await a.call("PATCH", `/api/v1/pages/${id}`, { token, body: { visibility: "private" } }))
            .status,
        ).toBe(200);
      const handler = jobHandlers(deps).caption;
      if (!handler) throw new Error("missing caption handler");
      const worker = new JobWorker({ db: a.db(), handlers: { caption: handler } });
      const scan = (since?: string, app = enabled) =>
        get(`/changes?scope=${user.handle}${since ? `&since=${since}` : ""}`, app);
      return {
        deps,
        enabled,
        captions,
        calls,
        config,
        get,
        upload,
        publish,
        revoke,
        worker,
        scan,
        token,
      };
    }

    it("adds only eligible public images, caches them, and reports the same-version KB transitions", async () => {
      const t = await setup();
      const image = await t.upload(png(1));
      const authored = await t.upload(png(2));
      const described = await t.upload(png(3), "caption-from-author");
      const code = await t.upload(png(4));
      const md = `# Private context\n\n![](/assets/${image}) ![](/assets/${image}) ![author](/assets/${authored}) ![](/assets/${authored}) ![](/assets/${described})\n\n\`![](/assets/${code})\` ![](https://remote.example/image.png)`;
      const { page, version } = await t.publish(md);
      const path = `/pages/${page}/rendition`;
      const before = await t.scan();
      expect((await t.get(path)).data).toEqual([]);
      expect(t.calls).toHaveLength(0);
      await Promise.all([t.captions.schedule(), t.captions.schedule()]);
      await t.worker.drain();
      const entry = { kind: "image_caption", id: image, caption };
      expect((await t.get(path)).data).toEqual([entry]);
      expect((await t.get(path)).markdown.trim()).toBe(md);
      expect((await t.get(`${path}?format=data`)).data).toEqual([entry]);
      expect((await t.get(`${path}?format=checks`)).data).toEqual([]);
      expect(t.calls).toHaveLength(1);
      const call = t.calls[0];
      expect(call?.path).toBe("/v1/chat/completions");
      expect(call?.headers.authorization).toBe("Bearer fixture-provider-key");
      expect(call?.body).not.toMatch(
        /Private context|confidential context|private-filename|remote\.example|ast_/,
      );
      expect(JSON.parse(call?.body ?? "").messages[0].content[1].image_url.url).toBe(
        `data:image/png;base64,${Buffer.from(png(1)).toString("base64")}`,
      );
      const next = await t.scan(before.checkpoint);
      expect(next.items).toMatchObject([{ page, version: { id: version } }]);
      expect(next.items[0].rendition_revision).not.toBe(before.items[0].rendition_revision);
      await t.captions.schedule();
      await t.worker.drain();
      expect(t.calls).toHaveLength(1);
      expect((await t.scan(next.checkpoint)).items).toEqual([]);
      expect((await t.get(path, a.app())).data).toEqual([]);
      expect((await t.scan(next.checkpoint, a.app())).items[0].rendition_revision).toBe(
        before.items[0].rendition_revision,
      );
      const other = new Captions(
        a.db(),
        a.blobs,
        new CaptionProvider({ ...t.config, model: "replacement" }),
      );
      expect(await other.read(a.ctx(), version)).toEqual([]);
      await other.schedule();
      await new JobWorker({ db: a.db(), handlers: { caption: other.handler() } }).drain();
      expect(await other.read(a.ctx(), version)).toEqual([entry]);
      expect(await t.captions.read(a.ctx(), version)).toEqual([]);
      // Switching back must requeue the completed job for the original provider.
      await t.captions.schedule();
      await t.worker.drain();
      expect(await t.captions.read(a.ctx(), version)).toEqual([entry]);
      expect(t.calls.map((call) => JSON.parse(call.body).model)).toEqual([
        "local-vision",
        "replacement",
        "local-vision",
      ]);
      await t.revoke(page);
      expect((await t.get(path)).data).toEqual([]);
      expect((await t.scan(next.checkpoint)).items[0].rendition_revision).toBe(
        before.items[0].rendition_revision,
      );
    });

    it("skips hidden and revoked pages, including revocation while the provider is running", async () => {
      let received!: (res: ServerResponse) => void;
      const pending = new Promise<ServerResponse>((ok) => {
        received = ok;
      });
      const t = await setup(received);
      for (const [i, visibility] of ["private", "internal", "password"].entries()) {
        const asset = await t.upload(png(10 + i));
        const { version } = await t.publish(`![](/assets/${asset})`, visibility);
        await t.captions.generate(version, new AbortController().signal);
      }
      const asset = await t.upload(png(16));
      const hidden = await t.publish(`![](/assets/${asset})`);
      await t.captions.schedule();
      await t.revoke(hidden.page);
      await t.worker.drain();
      expect(t.calls).toHaveLength(0);
      const live = await t.publish(`![](/assets/${await t.upload(png(17))})`);
      await t.captions.schedule();
      const draining = t.worker.drain();
      const res = await pending;
      expect((await t.get(`/pages/${live.page}/rendition`)).data).toEqual([]);
      await t.revoke(live.page);
      success(res);
      await draining;
      expect(t.calls).toHaveLength(1);
      expect(
        await a
          .db()
          .kysely.selectFrom("rendition_captions")
          .selectAll()
          .where("version_id", "=", live.version)
          .execute(),
      ).toEqual([]);
    });

    it("skips unsupported, oversized, unlinked and deleted assets", async () => {
      const t = await setup();
      const large = new Uint8Array(5 * 1024 * 1024 + 1);
      large.set(png(30));
      const ids = await Promise.all([
        t.upload(large),
        t.upload(new TextEncoder().encode("GIF89a")),
        t.upload(png(31)),
        t.upload(png(32)),
      ]);
      const { page, version } = await t.publish(ids.map((id) => `![](/assets/${id})`).join(" "));
      // Exercise the worker's checks independently of the upload route's safeguards.
      await a
        .db()
        .kysely.deleteFrom("version_assets")
        .where("version_id", "=", version)
        .where("asset_id", "=", ids[2] as string)
        .execute();
      await a
        .db()
        .kysely.updateTable("assets")
        .set({ deleted_at: a.clock.t })
        .where("id", "=", ids[3] as string)
        .execute();
      await t.captions.generate(version, new AbortController().signal);
      expect(t.calls).toHaveLength(0);
      expect((await t.get(`/pages/${page}/rendition`)).data).toEqual([]);
      await t.revoke(page);
    });

    it("bounds retries, suppresses provider response text and preserves ordinary reads", async () => {
      let attempt = 0;
      const t = await setup((res) => {
        attempt++;
        if (attempt === 1) res.end("provider-secret-message");
        else if (attempt === 2)
          res.end(
            JSON.stringify({ choices: [{ message: { refusal: "declined", content: caption } }] }),
          );
        else res.writeHead(302, { location: "/redirected" }).end();
      });
      const asset = await t.upload(png(20));
      const { version, page } = await t.publish(`![](/assets/${asset})`);
      await t.captions.schedule();
      const key = `caption:${t.captions.fingerprint}:${version}`;
      for (let i = 0; i < 3; i++) {
        await a
          .db()
          .kysely.updateTable("jobs")
          .set({ run_after: 0 })
          .where("key", "=", key)
          .execute();
        await t.worker.drain();
      }
      expect(
        await a
          .db()
          .kysely.selectFrom("jobs")
          .selectAll()
          .where("key", "=", key)
          .executeTakeFirst(),
      ).toMatchObject({
        state: "failed",
        attempts: 3,
        last_error: "Image caption generation failed.",
      });
      await t.captions.schedule();
      expect(await t.worker.drain()).toBe(0);
      expect((await t.get(`/pages/${page}/rendition`)).data).toEqual([]);
      expect(t.calls.map((c) => c.path)).toEqual(Array(3).fill("/v1/chat/completions"));
    });
  });
}

it("defaults off, accepts loopback or HTTPS, and rejects insecure remote endpoints", () => {
  const parse = (raw?: string) =>
    loadStartConfig({ cwd: "/", flags: {}, env: { AWIKI_CAPTIONS: raw } }).config.captions;
  expect(parse()).toBeNull();
  expect(parse("none")).toBeNull();
  expect(parse("openai-compatible:https://vision.example/v1:model")?.url).toBe(
    "https://vision.example/v1",
  );
  expect(parse("openai-compatible:http://127.0.0.1:3000/v1:model")?.model).toBe("model");
  for (const endpoint of [
    "http://vision.example",
    "https://secret@vision.example",
    "https://vision.example/v1?key=value",
  ])
    expect(() => parse(`openai-compatible:${endpoint}:m`)).toThrow();
});
