import { describe, expect, it } from "vitest";
import { passKey } from "../../src/config.js";
import { webhookDestination, webhookSecret } from "../../src/webhooks/registration.js";
import { makeTeam } from "../store/fixtures.js";
import { ENGINES } from "../store/harness.js";
import { CONFIG, ORIGIN, useApp } from "./app.js";

const P = "/api/v1/webhooks",
  destination = "https://hooks.example.org:8443/private-receiver?key=receiver-test";
const types = ["page.published", "comment.created"];
for (const engine of ENGINES) {
  describe(`webhook administration on ${engine.name}`, () => {
    const a = useApp(engine);
    async function actor(role: "member" | "admin" = "member") {
      const user = await a.user({ role }),
        cookie = await a.signIn(user.handle),
        issued = await a.token(cookie, { name: "admin", scopes: ["read", "write", "admin"] });
      return { ...user, cookie, token: issued.secret, tokenId: issued.token.id };
    }
    function create(token: string, space?: string) {
      return a.call("POST", P, { token, body: { url: destination, types, space } });
    }
    it("starts at the current outbox head, stores the original credential, and exposes a secret only on creation", async () => {
      const admin = await actor();
      expect(
        (
          await a.call("POST", "/api/v1/pages", {
            token: admin.token,
            body: { content: "# News", kind: "md" },
          })
        ).status,
      ).toBe(201);
      const db = a.ctx().q;
      const latest = await db
        .selectFrom("events")
        .select("seq")
        .orderBy("seq", "desc")
        .executeTakeFirstOrThrow();
      const res = await a.call("POST", P, {
        token: admin.token,
        headers: { "Idempotency-Key": "opaque-webhook-test" },
        body: { url: destination, types, space: admin.handle },
      });
      expect(res.status, res.text).toBe(201);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const { webhook, secret } = res.json;
      expect(webhook).toEqual({
        id: expect.stringMatching(/^wh_/),
        origin: "https://hooks.example.org:8443",
        space: { id: admin.space.id, name: admin.handle },
        creator: admin.user.id,
        created_at: a.clock.t,
        types,
      });
      expect(secret).toBe(webhookSecret(passKey(CONFIG), webhook.id));
      expect(res.text).not.toContain("private-receiver");
      const row = await db
        .selectFrom("webhooks")
        .selectAll()
        .where("id", "=", webhook.id)
        .executeTakeFirstOrThrow();
      expect(row).toMatchObject({
        url: destination,
        creator_id: admin.user.id,
        token_id: admin.tokenId,
        cursor_seq: latest.seq,
        pending_seq: null,
        attempts: 0,
        lease_id: null,
      });
      expect(JSON.stringify(row)).not.toContain(secret);
      expect(
        await db
          .selectFrom("idempotency_keys")
          .select("key")
          .where("key", "=", "opaque-webhook-test")
          .execute(),
      ).toEqual([]);
      const other = await a.call("POST", P, {
        cookie: admin.cookie,
        origin: ORIGIN,
        body: { url: destination, types, space: admin.handle },
      });
      expect(other.status, other.text).toBe(201);
      expect(other.json.secret).not.toBe(secret);
      expect(
        (
          await db
            .selectFrom("webhooks")
            .select("token_id")
            .where("id", "=", other.json.webhook.id)
            .executeTakeFirstOrThrow()
        ).token_id,
      ).toBeNull();
      const first = await a.call("GET", `${P}?space=${admin.handle}&limit=1`, {
        token: admin.token,
      });
      const second = await a.call(
        "GET",
        `${P}?space=${admin.handle}&limit=1&cursor=${first.json.next_cursor}`,
        { token: admin.token },
      );
      expect([...first.json.items, ...second.json.items].map((x) => x.id).sort()).toEqual(
        [webhook.id, other.json.webhook.id].sort(),
      );
      expect(second.json.next_cursor).toBeNull();
      for (const hidden of [secret, other.json.secret, "private-receiver", "receiver-test"]) {
        expect(first.text + second.text).not.toContain(hidden);
      }
      expect(
        (await a.call("GET", `${P}?space=${admin.handle}&cursor=bad`, { token: admin.token }))
          .status,
      ).toBe(400);
    });

    it("checks role, both token scopes and token space on every operation; hides inaccessible ids", async () => {
      const owner = await actor(),
        other = await actor(),
        root = await actor("admin");
      const team = await makeTeam(a.db(), a.clock, owner.user.id);
      const item = await create(owner.token, team.name);
      expect(item.status, item.text).toBe(201);
      const id = item.json.webhook.id;
      expect((await a.call("GET", P)).status).toBe(401);
      expect((await create(owner.token)).status).toBe(403);
      const global = await create(root.token);
      expect(global.json.webhook.space).toBeNull();
      expect(
        (await a.call("GET", P, { token: root.token })).json.items.map((v: { id: string }) => v.id),
      ).toContain(global.json.webhook.id);
      expect((await a.call("GET", P, { token: root.token })).text).not.toContain(id);
      const restricted = (
        await a.token(root.cookie, {
          name: "one",
          space: owner.handle,
          scopes: ["read", "write", "admin"],
        })
      ).secret;
      expect((await create(restricted)).status).toBe(403);
      expect((await create(restricted, team.name)).status).toBe(404);
      expect((await create(restricted, owner.handle)).status).toBe(201);
      const plain = (await a.token(root.cookie, { name: "plain", scopes: ["read", "write"] }))
        .secret;
      expect((await create(plain)).status).toBe(403);
      for (const scopes of [["read"], ["write"]]) {
        const limited = (await a.token(owner.cookie, { name: "limited", scopes })).secret;
        expect((await a.call("GET", `${P}?space=${team.name}`, { token: limited })).status).toBe(
          403,
        );
        expect((await create(limited, team.name)).status).toBe(403);
        expect((await a.call("DELETE", `${P}/${id}`, { token: limited })).status).toBe(403);
      }
      expect((await a.call("DELETE", `${P}/${id}`, { token: other.token })).status).toBe(404);
      const membership = `/api/v1/spaces/${team.name}/members/${other.handle}`;
      expect(
        (await a.call("PUT", membership, { token: owner.token, body: { role: "admin" } })).status,
      ).toBe(200);
      expect(
        (await a.call("GET", `${P}?space=${team.name}`, { token: other.token })).json.items,
      ).toHaveLength(1);
      expect(
        (await a.call("PUT", membership, { token: owner.token, body: { role: "editor" } })).status,
      ).toBe(200);
      expect((await a.call("GET", `${P}?space=${team.name}`, { token: other.token })).status).toBe(
        403,
      );
      expect((await a.call("DELETE", `${P}/${id}`, { token: other.token })).status).toBe(404);
      expect((await a.call("DELETE", `${P}/${id}`, { token: root.token })).status).toBe(204);
      expect((await a.call("DELETE", `${P}/${id}`, { token: root.token })).status).toBe(404);
    });

    it("rejects invalid URL and event fields without disclosing destination details", async () => {
      const admin = await actor();
      for (const url of [
        "http://public.example.org",
        "https://localhost.",
        "https://service",
        "https://foo.local",
        "https://127.0.0.1",
        "https://[::1]",
        "https://[3fff::1]",
        "https://user@hooks.example.org",
        "https://hooks.example.org/#",
      ]) {
        const res = await a.call("POST", P, {
          token: admin.token,
          body: { space: admin.handle, url: `${url}/sensitive-path`, types },
        });
        expect(res.status, res.text).toBe(400);
        expect(res.json.error.details.field).toBe("url");
        expect(res.text).not.toContain("sensitive-path");
        expect(res.json.error.hint).toBeTruthy();
      }
      for (const invalid of [
        null,
        [],
        ["page.*"],
        ["page.created", "page.created"],
        ["unknown"],
        "page.created",
      ]) {
        const res = await a.call("POST", P, {
          token: admin.token,
          body: { space: admin.handle, url: destination, types: invalid },
        });
        expect(res.status, res.text).toBe(400);
        expect(res.json.error.details.field).toBe("types");
        expect(res.text).not.toContain("receiver-test");
      }
      expect(
        (await a.call("GET", `${P}?space=${admin.handle}`, { token: admin.token })).json.items,
      ).toEqual([]);
      expect(webhookDestination("https://8.8.8.8/").hostname).toBe("8.8.8.8");
      expect(webhookDestination("https://[2606:4700:4700::1111]/").protocol).toBe("https:");
    });
  });
}
