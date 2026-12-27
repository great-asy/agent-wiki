import { createHmac } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { passKey } from "../../src/config.js";
import { WebhookWorker } from "../../src/webhooks/worker.js";
import { makeTeam } from "../store/fixtures.js";
import { ENGINES } from "../store/harness.js";
import { CONFIG, ORIGIN, useApp } from "./app.js";

const destination = "https://hooks.example.org/confidential-path?key=receiver-secret";
const hour = 3_600_000;
type Post = (
  url: string,
  body: string,
  headers: Record<string, string>,
  signal: AbortSignal,
) => Promise<number>;

async function receiver() {
  const requests: { headers: IncomingHttpHeaders; body: Buffer }[] = [];
  let status = 503;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ headers: req.headers, body: Buffer.concat(chunks) });
    res.writeHead(status).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post: Post = async (url, body, headers, signal) => {
    expect(url).toBe(destination);
    return (await fetch(local, { method: "POST", headers, body, signal })).status;
  };
  return {
    requests,
    post,
    local,
    respond(code: number) {
      status = code;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

for (const engine of ENGINES) {
  describe(`webhook delivery on ${engine.name}`, () => {
    const a = useApp(engine);
    const workers: WebhookWorker[] = [];
    const receivers: Awaited<ReturnType<typeof receiver>>[] = [];
    const logs: string[] = [];
    afterEach(async () => {
      await Promise.all(workers.splice(0).map((w) => w.close()));
      await Promise.all(receivers.splice(0).map((r) => r.close()));
      await a.ctx().q.deleteFrom("webhooks").execute();
      logs.length = 0;
    });

    async function listen() {
      const r = await receiver();
      receivers.push(r);
      return r;
    }
    function worker(post?: Post) {
      const w = new WebhookWorker({
        db: a.db(),
        passKey: passKey(CONFIG),
        clock: a.clock,
        ...(post ? { post } : {}),
        log: (message) => logs.push(message),
      });
      workers.push(w);
      return w;
    }
    async function actor() {
      const user = await a.user();
      const cookie = await a.signIn(user.handle);
      const token = await a.token(cookie, { name: "delivery", scopes: ["read", "write"] });
      return { ...user, token: token.secret, tokenId: token.token.id };
    }
    type Person = Awaited<ReturnType<typeof actor>>;
    async function hook(p: Person, space = p.handle) {
      const res = await a.call("POST", "/api/v1/webhooks", {
        token: p.token,
        body: { url: destination, space, types: ["page.created"] },
      });
      expect(res.status, res.text).toBe(201);
      return { id: String(res.json.webhook.id), secret: String(res.json.secret) };
    }
    async function page(p: Person, space = p.handle) {
      const res = await a.call("POST", "/api/v1/pages", {
        token: p.token,
        body: {
          space,
          kind: "md",
          visibility: "private",
          title: "Confidential heading",
          content: "Private prose.",
        },
      });
      expect(res.status, res.text).toBe(201);
      return String(res.json.page.id);
    }
    function state(id: string) {
      return a
        .ctx()
        .q.selectFrom("webhooks")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    }
    async function event(p: Person, id: string) {
      const res = await a.call("GET", `/api/v1/pages/${id}/events?types=page.created`, {
        token: p.token,
        headers: { Accept: "application/json" },
      });
      expect(res.status, res.text).toBe(200);
      expect(res.json.items).toHaveLength(1);
      return res.json.items[0];
    }

    it("replays exact signed bytes after a one-hour outage and restart, then delivers the next event in order", async () => {
      const p = await actor();
      const { id, secret } = await hook(p);
      const first = await event(p, await page(p)),
        second = await event(p, await page(p));
      const r = await listen(),
        w = worker(r.post);
      expect(await w.tick()).toBe(true);
      const pending = await state(id);
      expect(Number(pending.cursor_seq)).toBeLessThan(first.seq);
      expect(Number(pending.pending_seq)).toBe(first.seq);
      expect(Number(pending.next_attempt_at)).toBe(a.clock.now() + 1000);
      expect(await w.tick()).toBe(false);
      expect(r.requests).toHaveLength(1);
      await w.close();
      a.clock.advance(hour);
      r.respond(204);
      const restarted = worker(r.post),
        competing = worker(r.post);
      await Promise.all([restarted.tick(), competing.tick()]);
      for (let i = 0; i < 3; i++) {
        a.clock.advance(1000);
        await restarted.tick();
      }
      expect(r.requests.map((req) => JSON.parse(req.body.toString()))).toEqual([
        first,
        first,
        second,
      ]);
      expect(r.requests[1]?.body).toEqual(r.requests[0]?.body);
      for (const { body, headers } of r.requests) {
        const ev = JSON.parse(body.toString());
        expect(headers["x-awiki-event"]).toBe(ev.type);
        expect(headers["x-awiki-delivery"]).toBe(`${id}.${ev.id}`);
        expect(headers["content-type"]).toMatch(/^application\/json\b/i);
        expect(headers["x-awiki-signature"]).toBe(
          `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
        );
        expect(body.toString()).not.toMatch(/Confidential heading|Private prose/);
      }
      expect(Number((await state(id)).cursor_seq)).toBe(second.seq);
    });

    it("keeps a live lease exclusive and prevents a stale HTTP result from committing progress", async () => {
      const p = await actor(),
        { id } = await hook(p);
      const ev = await event(p, await page(p));
      let release!: (status: number) => void, entered!: () => void;
      const blocked = new Promise<number>((resolve) => {
        release = resolve;
      });
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const slow = worker(async () => {
        entered();
        return blocked;
      });
      let posts = 0;
      const contender = worker(async () => {
        posts++;
        return 503;
      });
      const inflight = slow.tick();
      try {
        await started;
        expect(await contender.tick()).toBe(false);
        expect(posts).toBe(0);
        const lease = await state(id);
        expect(Number(lease.lease_until)).toBeGreaterThan(a.clock.now());
        a.clock.advance(Number(lease.lease_until) - a.clock.now() + 1);
        expect(await contender.tick()).toBe(true);
        expect(posts).toBe(1);
      } finally {
        release(204);
        await inflight;
      }
      const pending = await state(id);
      expect(Number(pending.cursor_seq)).toBeLessThan(ev.seq);
      expect(Number(pending.pending_seq)).toBe(ev.seq);
      a.clock.advance(hour);
      await worker(async () => 200).tick();
      expect(Number((await state(id)).cursor_seq)).toBe(ev.seq);
    });

    it("backs off to one hour and logs expiry by id at 24 hours without blocking the next event", async () => {
      const p = await actor(),
        { id, secret } = await hook(p);
      const first = await event(p, await page(p)),
        second = await event(p, await page(p));
      const r = await listen(),
        w = worker(r.post),
        start = a.clock.now();
      let delay = 1000;
      while (a.clock.now() < start + 24 * hour) {
        expect(await w.tick()).toBe(true);
        const row = await state(id);
        expect(Number(row.pending_seq)).toBe(first.seq);
        expect(Number(row.first_attempt_at)).toBe(start);
        const remaining = start + 24 * hour - a.clock.now();
        const due = Number(row.next_attempt_at) - a.clock.now();
        expect([delay, Math.min(delay, remaining)]).toContain(due);
        a.clock.advance(Math.min(delay, remaining));
        delay = Math.min(2 * delay, hour);
      }
      const attempts = r.requests.length;
      r.respond(200);
      await w.tick();
      expect(
        r.requests.filter((req) => JSON.parse(req.body.toString()).id === first.id),
      ).toHaveLength(attempts);
      expect(logs.join(" ")).toContain(first.id);
      expect(logs.join(" ")).not.toMatch(/confidential-path|receiver-secret/);
      expect(logs.join(" ")).not.toContain(secret);
      a.clock.advance(hour);
      await w.tick();
      expect(r.requests.map((req) => JSON.parse(req.body.toString())).at(-1)).toEqual(second);
    });

    it.each([
      "creator disabled",
      "token revoked",
      "token expired",
      "scope removed",
      "space restriction changed",
      "admin demoted",
      "registration removed",
    ] as const)("rechecks before retry after %s", async (change) => {
      const owner = await actor(),
        p = await actor();
      const team = await makeTeam(a.db(), a.clock, owner.user.id);
      const member = `/api/v1/spaces/${team.name}/members/${p.handle}`;
      expect(
        (await a.call("PUT", member, { token: owner.token, body: { role: "admin" } })).status,
      ).toBe(200);
      const { id } = await hook(p, team.name);
      const ev = await event(owner, await page(owner, team.name));
      let posts = 0;
      const w = worker(async () => {
        posts++;
        return 503;
      });
      expect(await w.tick()).toBe(true);
      expect(posts).toBe(1);
      const db = a.ctx().q,
        token = db.updateTable("tokens").where("id", "=", p.tokenId);
      switch (change) {
        case "creator disabled":
          await db
            .updateTable("users")
            .set({ disabled_at: a.clock.now() })
            .where("id", "=", p.user.id)
            .execute();
          break;
        case "token revoked":
          await token.set({ revoked_at: a.clock.now() }).execute();
          break;
        case "token expired":
          await token.set({ expires_at: a.clock.now() }).execute();
          break;
        case "scope removed":
          await token.set({ scopes: JSON.stringify(["read"]) }).execute();
          break;
        case "space restriction changed":
          await token.set({ space_id: p.space.id }).execute();
          break;
        case "admin demoted":
          expect(
            (await a.call("PUT", member, { token: owner.token, body: { role: "viewer" } })).status,
          ).toBe(200);
          break;
        case "registration removed":
          expect(
            (await a.call("DELETE", `/api/v1/webhooks/${id}`, { token: p.token })).status,
          ).toBe(204);
          break;
      }
      a.clock.advance(hour);
      await w.tick();
      expect(posts).toBe(1);
      if (change !== "registration removed")
        expect(Number((await state(id)).cursor_seq)).toBeGreaterThanOrEqual(ev.seq);
    });

    it("skips out-of-space and newly inaccessible pages permanently, delivering the next matching page", async () => {
      const owner = await actor(),
        admin = await actor();
      const team = await makeTeam(a.db(), a.clock, owner.user.id);
      expect(
        (
          await a.call("PUT", `/api/v1/spaces/${team.name}/members/${admin.handle}`, {
            token: owner.token,
            body: { role: "admin" },
          })
        ).status,
      ).toBe(200);
      const { id } = await hook(admin, team.name);
      const moved = await page(owner, team.name);
      const r = await listen(),
        w = worker(r.post);
      await w.tick();
      expect(r.requests).toHaveLength(1);
      expect(
        (
          await a.call("PATCH", `/api/v1/pages/${moved}`, {
            token: owner.token,
            body: { space: owner.handle },
          })
        ).status,
      ).toBe(200);
      expect((await a.call("GET", `/api/v1/pages/${moved}`, { token: admin.token })).status).toBe(
        404,
      );
      await page(owner);
      const visible = await event(owner, await page(owner, team.name));
      r.respond(204);
      for (let i = 0; i < 6; i++) {
        a.clock.advance(1000);
        await w.tick();
      }
      expect(r.requests.map((req) => JSON.parse(req.body.toString()).page)).toEqual([
        moved,
        visible.page,
      ]);
      expect(Number((await state(id)).cursor_seq)).toBeGreaterThanOrEqual(visible.seq);
    });

    it("delivers a manager's deleted-page event after session logout, redirect and transport failure", async () => {
      const p = await actor(),
        cookie = await a.signIn(p.handle);
      const registered = await a.call("POST", "/api/v1/webhooks", {
        cookie,
        origin: ORIGIN,
        body: {
          url: destination,
          space: p.handle,
          types: ["page.deleted"],
        },
      });
      expect(registered.status, registered.text).toBe(201);
      expect((await a.call("POST", "/api/v1/auth/logout", { cookie, origin: ORIGIN })).status).toBe(
        204,
      );
      const id = await page(p);
      expect((await a.call("DELETE", `/api/v1/pages/${id}`, { token: p.token })).status).toBe(200);
      const seen: string[] = [];
      const w = worker(async (_url, body) => {
        seen.push(body);
        if (seen.length === 1) return 302;
        if (seen.length === 2) throw new Error(destination);
        return 202;
      });
      for (const wait of [0, 1000, 2000]) {
        a.clock.advance(wait);
        expect(await w.tick()).toBe(true);
      }
      expect(seen).toHaveLength(3);
      expect(new Set(seen).size).toBe(1);
      expect(JSON.parse(seen[0] ?? "")).toMatchObject({ page: id, type: "page.deleted" });
      expect(logs.join(" ")).not.toMatch(/confidential-path|receiver-secret/);
      expect(await w.tick()).toBe(false);
    });

    it("refuses to connect to a stored loopback destination using the production transport", async () => {
      const p = await actor(),
        { id } = await hook(p);
      await page(p);
      const r = await listen();
      await a
        .ctx()
        .q.updateTable("webhooks")
        .set({ url: `${r.local}/confidential-path` })
        .where("id", "=", id)
        .execute();
      await worker().tick();
      expect(r.requests).toHaveLength(0);
      expect(logs.join(" ")).not.toContain("confidential-path");
    });
  });
}
