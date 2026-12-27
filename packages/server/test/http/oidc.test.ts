import { afterEach, describe, expect, it } from "vitest";
import { oidcSettings } from "../../src/auth/oidc/settings.js";
import { createApp, runCleanup } from "../../src/index.js";
import { loadStartConfig } from "../../src/start/config.js";
import { startOidcProvider } from "../helpers/oidc-provider.js";
import { ENGINES } from "../store/harness.js";
import { CONFIG, ORIGIN, useApp } from "./app.js";

function cookie(response: Response, name: string) {
  return (
    response.headers
      .getSetCookie()
      .find((s) => s.startsWith(`${name}=`))
      ?.split(";")[0] ?? ""
  );
}

for (const engine of ENGINES) {
  describe(`OIDC browser sign-in on ${engine.name}`, () => {
    const a = useApp(engine);
    const providers: Awaited<ReturnType<typeof startOidcProvider>>[] = [];
    afterEach(async () => {
      for (const p of providers.splice(0)) await p.close();
    });
    async function fixture() {
      const p = await startOidcProvider();
      p.claims.email = `alice-${new URL(p.issuer).port}@example.org`;
      providers.push(p);
      const settings = oidcSettings(p.env);
      const config = { ...CONFIG, oidc: settings };
      const deps = { config, db: a.db(), blobs: a.blobs, clock: a.clock };
      const first = createApp(deps);
      const second = createApp(deps);
      async function begin(next = "/account") {
        const start = await first.request(`/login/oidc?next=${encodeURIComponent(next)}`);
        expect(start.status, await start.clone().text()).toBe(303);
        expect(start.headers.get("cache-control")).toBe("no-store");
        expect(start.headers.get("referrer-policy")).toBe("no-referrer");
        expect(start.headers.get("set-cookie")).toMatch(/HttpOnly/i);
        expect(start.headers.get("set-cookie")).toMatch(/SameSite=Lax/i);
        const authorize = new URL(start.headers.get("location") as string);
        expect(authorize.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/login/oidc/callback`);
        const auth = await fetch(authorize, { redirect: "manual" });
        expect(auth.status).toBe(302);
        return {
          url: new URL(auth.headers.get("location") as string),
          browser: cookie(start, "awiki_oidc"),
          state: authorize.searchParams.get("state") as string,
        };
      }
      const finish = (url: URL, browser: string) =>
        second.request(url.pathname + url.search, { headers: { Cookie: browser } });
      const login = async (next?: string, local = "") => {
        const f = await begin(next);
        return finish(f.url, local ? `${f.browser}; ${local}` : f.browser);
      };
      const me = async (session: string) =>
        (await first.request("/api/v1/me", { headers: { Cookie: session } })).json();
      return { p, first, second, settings, config, deps, begin, finish, login, me };
    }

    it("consumes a browser-bound flow across replicas, rotates the session and resumes CLI approval", async () => {
      const t = await fixture();
      const local = await a.user();
      const old = await a.signIn(local.handle);
      const page = await t.first.request("/login?next=%2Flogin%2Fcli%3Fcode%3DTEST");
      expect(await page.text()).toContain("Continue with OpenID Connect");
      const cli = await a.call("POST", "/api/v1/auth/cli/start", { body: {} });
      const next = `/login/cli?code=${cli.json.code}`;
      const f = await t.begin(next);
      const flow = await a
        .db()
        .kysely.selectFrom("oidc_logins")
        .selectAll()
        .where("issuer", "=", t.p.issuer)
        .executeTakeFirstOrThrow();
      expect(flow.state_hash).not.toBe(f.state);
      expect(flow.browser_hash).not.toBe(f.browser.split("=")[1]);
      expect(flow.expires_at - flow.created_at).toBe(600_000);
      const [r1, r2] = await Promise.all([
        t.finish(f.url, `${f.browser}; ${old}`),
        t.finish(f.url, `${f.browser}; ${old}`),
      ]);
      expect([r1.status, r2.status].sort()).toEqual([303, 400]);
      const r = r1.status === 303 ? r1 : r2;
      const session = cookie(r, "awiki_session");
      expect(session).not.toBe(old);
      expect(await t.me(old)).toEqual({ kind: "anonymous" });
      const me = await t.me(session);
      expect(me).toMatchObject({ role: "member", user: { handle: expect.any(String) } });
      expect(r.headers.get("location")).toBe(next);
      const approval = await t.first.request(next, { headers: { Cookie: session } });
      expect(await approval.text()).toContain("Approve a CLI login");
      expect(t.p.exchanges).toBe(1);
      expect(
        (
          await a.call("POST", "/api/v1/auth/cli/poll", {
            body: { poll_token: cli.json.poll_token },
          })
        ).json.state,
      ).toBe("pending");
      expect(
        (
          await t.second.request("/api/v1/auth/logout", {
            method: "POST",
            headers: { Cookie: session, Origin: ORIGIN },
          })
        ).status,
      ).toBe(204);
      expect(await t.me(session)).toEqual({ kind: "anonymous" });
    });

    it("rejects missing and wrong browser/state, expires rows and confines the saved next path", async () => {
      const t = await fixture();
      const f = await t.begin("//outside.example");
      expect((await t.finish(f.url, "")).status).toBe(400);
      expect((await t.finish(f.url, "awiki_oidc=other")).status).toBe(400);
      const bad = new URL(f.url);
      bad.searchParams.set("state", "other");
      expect((await t.finish(bad, f.browser)).status).toBe(400);
      if (!t.settings) throw new Error("fixture OIDC settings missing");
      const other = createApp({
        ...t.deps,
        config: { ...t.config, oidc: { ...t.settings, clientId: "other-client" } },
      });
      expect(
        (await other.request(f.url.pathname + f.url.search, { headers: { Cookie: f.browser } }))
          .status,
      ).toBe(400);
      expect(t.p.exchanges).toBe(0);
      f.url.searchParams.set("next", "//outside.example");
      expect((await t.finish(f.url, f.browser)).headers.get("location")).toBe("/");
      const expired = await t.begin();
      a.clock.advance(600_001);
      expect((await t.finish(expired.url, expired.browser)).status).toBe(400);
      expect((await runCleanup({ db: a.db(), clock: a.clock })).oidc_logins).toBeGreaterThan(0);
    });

    it("validates issuer, audience, nonce, signature, expiry, verified email and an exact mapped domain", async () => {
      const t = await fixture();
      const initial = { ...t.p.claims };
      for (const [overrides, status] of [
        [{ iss: "https://another.example" }, 401],
        [{ aud: "another-client" }, 401],
        [{ nonce: "wrong-nonce" }, 401],
        [{ exp: Math.floor(Date.now() / 1000) - 3600 }, 401],
        [{ email_verified: false }, 401],
        [{ email: "not-an-address" }, 401],
        [{ email: "alice@notexample.org" }, 403],
        [{ email: "alice@sub.example.org" }, 403],
      ] as const) {
        t.p.claims = { ...initial, ...overrides };
        const f = await t.begin();
        const response = await t.finish(f.url, f.browser);
        expect(response.status).toBe(status);
        const text = await response.text();
        expect(text).not.toContain(f.url.searchParams.get("code"));
        expect(text).not.toContain("wrong-nonce");
        expect(response.headers.get("referrer-policy")).toBe("no-referrer");
        expect(cookie(response, "awiki_session")).toBe("");
      }
      t.p.claims = initial;
      t.p.alternateKey = true;
      expect((await t.login()).status).toBe(401);
      t.p.alternateKey = false;
      const f = await t.begin();
      t.p.unavailable = true;
      expect((await t.finish(f.url, f.browser)).status).toBe(503);
      expect(
        await a
          .db()
          .kysely.selectFrom("oidc_identities")
          .selectAll()
          .where("issuer", "=", t.p.issuer)
          .execute(),
      ).toEqual([]);
    });

    it("provisions once, handles handle collisions, updates verified roles, and never binds by email", async () => {
      const t = await fixture();
      const existing = await a.user();
      const handle = existing.handle;
      t.p.claims = { sub: "subject-1", email: `${handle}@EXAMPLE.ORG`, email_verified: true };
      const [one, two] = await Promise.all([t.login(), t.login()]);
      expect([one.status, two.status]).toEqual([303, 303]);
      const me = await t.me(cookie(one, "awiki_session"));
      const id = me.user.id;
      expect(id).not.toBe(existing.user.id);
      expect(me.user.handle).not.toBe(handle);
      expect((await t.me(cookie(two, "awiki_session"))).user.id).toBe(id);
      t.p.claims.email = `${handle}@staff.example.org`;
      expect(await t.me(cookie(await t.login(), "awiki_session"))).toMatchObject({
        role: "admin",
        user: { id, handle: me.user.handle },
      });
      t.p.claims.email = `${handle}@guests.example.org`;
      expect(await t.me(cookie(await t.login(), "awiki_session"))).toMatchObject({
        role: "visitor",
        user: { id },
      });
      t.p.claims.sub = "other";
      expect((await t.login()).status).toBe(409);
      await a
        .db()
        .kysely.updateTable("users")
        .set({ email: `local-${handle}@example.org` })
        .where("id", "=", existing.user.id)
        .execute();
      t.p.claims.email = `LOCAL-${handle}@example.org`;
      expect((await t.login()).status).toBe(409);
      t.p.claims.sub = "subject-1";
      expect((await t.login()).status).toBe(409);
      await a
        .db()
        .kysely.updateTable("users")
        .set({ disabled_at: a.clock.t })
        .where("id", "=", id)
        .execute();
      expect((await t.login()).status).toBe(403);
      const rows = await a
        .db()
        .kysely.selectFrom("oidc_identities")
        .selectAll()
        .where("issuer", "=", t.p.issuer)
        .execute();
      expect(rows).toHaveLength(1);
    });

    it("offers local sign-in when enabled, blocks password and invites in oidc-only, and hides disabled routes", async () => {
      const t = await fixture();
      for (const path of ["/login/oidc", "/login/oidc/callback"])
        expect((await a.app().request(path)).status).toBe(404);
      const only = createApp({ ...t.deps, config: { ...t.config, signup: "oidc-only" } });
      const html = await (await only.request("/login")).text();
      expect(html).toContain("Continue with OpenID Connect");
      expect(html).not.toContain('name="password"');
      for (const path of ["/login", "/api/v1/auth/login", "/api/v1/invites/accept"])
        expect((await only.request(path, { method: "POST" })).status).toBe(403);
      const u = await a.user();
      const session = await a.signIn(u.handle);
      expect(
        (await (await only.request("/api/v1/me", { headers: { Cookie: session } })).json()).user.id,
      ).toBe(u.user.id);
      expect(
        (
          await t.first.request("/login", {
            method: "POST",
            headers: { Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ handle: u.handle, password: u.password }),
          })
        ).status,
      ).toBe(303);
    });
  });
}

it("rejects incomplete settings and insecure HTTP except on loopback", () => {
  const env = {
    AWIKI_OIDC_ISSUER: "http://localhost:9000",
    AWIKI_OIDC_CLIENT_ID: "wiki",
    AWIKI_OIDC_CLIENT_SECRET: "fixture",
    AWIKI_OIDC_DOMAINS: "example.org=member",
  };
  const load = (overrides: Record<string, string | undefined>) =>
    loadStartConfig({ flags: {}, cwd: "/", env: { ...env, ...overrides } });
  expect(load({}).config.oidc?.domains.get("example.org")).toBe("member");
  for (const bad of [
    { AWIKI_OIDC_CLIENT_SECRET: "" },
    { AWIKI_OIDC_ISSUER: "http://external.example" },
    { AWIKI_OIDC_DOMAINS: "*.example.org=admin" },
    { AWIKI_OIDC_DOMAINS: "example.org=member,EXAMPLE.org=admin" },
    { AWIKI_OIDC_DOMAINS: "example.org=other" },
  ])
    expect(() => load(bad)).toThrow();
  expect(() =>
    loadStartConfig({ flags: {}, cwd: "/", env: { AWIKI_SIGNUP: "oidc-only" } }),
  ).toThrow();
});
