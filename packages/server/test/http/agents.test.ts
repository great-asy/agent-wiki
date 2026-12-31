import { AGENT_TIMING } from "@awiki/core";
import { describe, expect, it } from "vitest";
import { ENGINES, uniq } from "../store/harness.js";
import { CONFIG, ORIGIN, useApp } from "./app.js";

/** Named agents: the registry and a page's eligible recipients (#226, §11.8, D58). */
const FAST = { ...CONFIG, events: { pollMs: 5, recheckMs: 60_000, keepAliveMs: 25_000 } };
const WATCHER = ["read", "write", "comment"];
const REF_KEYS = ["availability", "id", "label", "name", "owner"];

for (const engine of ENGINES) {
  describe(`named agents on ${engine.name}`, () => {
    const a = useApp(engine, FAST);
    const db = () => a.db().kysely;

    async function person() {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);
      const as = (method: string, path: string, body?: unknown) =>
        a.call(method, path, { cookie, origin: ORIGIN, ...(body === undefined ? {} : { body }) });
      /** An API token with these scopes (and optional space or expiry), and a caller using it. */
      const token = async (scopes = WATCHER, extra: Record<string, unknown> = {}) => {
        const t = await a.token(cookie, { name: uniq("tok"), scopes, ...extra });
        const call = (method: string, path: string, body?: unknown) =>
          a.call(method, path, { token: t.secret, ...(body === undefined ? {} : { body }) });
        return { id: t.token.id, secret: t.secret, call };
      };
      return { ...u, id: u.user.id, cookie, as, token };
    }
    type Person = Awaited<ReturnType<typeof person>>;
    type Caller = (method: string, path: string, body?: unknown) => ReturnType<typeof a.call>;

    async function register(call: Caller, name: string, discoverable?: string) {
      const res = await call("POST", "/api/v1/agents", {
        name,
        ...(discoverable ? { discoverable } : {}),
      });
      expect(res.status, res.text).toBe(201);
      return res.json as { id: string; name: string; label: string; binding: unknown };
    }

    async function page(owner: Person, o: { visibility?: string; space?: string } = {}) {
      const res = await owner.as("POST", "/api/v1/pages", {
        content: "<h1>Plan</h1><p>Ship it.</p>",
        title: "Secret plan",
        visibility: o.visibility ?? "private",
        ...(o.space ? { space: o.space } : {}),
      });
      expect(res.status, res.text).toBe(201);
      return res.json.page.id as string;
    }

    async function grant(owner: Person, pageId: string, who: Person, scope: "read" | "edit") {
      const res = await owner.as("PUT", `/api/v1/pages/${pageId}/grants/${who.handle}`, { scope });
      expect(res.status, res.text).toBeLessThan(300);
    }

    async function listed(call: Caller, pageId: string, q = "") {
      const res = await call("GET", `/api/v1/pages/${pageId}/agents${q}`);
      expect(res.status, res.text).toBe(200);
      return res.json as {
        items: {
          id: string;
          name: string;
          label: string;
          owner: { id: string; handle: string };
          availability: string;
        }[];
        next_cursor: string | null;
      };
    }
    const ids = async (call: Caller, pageId: string, q = "") =>
      (await listed(call, pageId, q)).items.map((i) => i.id);

    // Registry. --------------------------------------------------------------------

    it("registers with a token as the bound watcher, and from a browser unbound", async () => {
      const alice = await person();
      const watcher = await alice.token();
      const res = await watcher.call("POST", "/api/v1/agents", { name: "reviewer" });
      expect(res.status, res.text).toBe(201);
      expect(res.json).toEqual({
        id: expect.stringMatching(/^ag_[0-9a-z]{12}$/),
        name: "reviewer",
        label: `${alice.handle}/reviewer`,
        owner: expect.objectContaining({ id: alice.id, handle: alice.handle }),
        state: "active",
        discoverable: "members",
        availability: "offline",
        binding: {
          token: watcher.id,
          token_name: expect.any(String),
          since: a.clock.t,
          last_seen_at: null,
        },
        created_at: a.clock.t,
        updated_at: a.clock.t,
        disabled_at: null,
      });
      // Never the secret or its hash.
      expect(res.text).not.toContain(watcher.secret);
      expect(res.text).not.toContain("secret");

      const browser = await alice.as("POST", "/api/v1/agents", {
        name: "docs",
        discoverable: "owner",
      });
      expect(browser.status, browser.text).toBe(201);
      expect(browser.json).toMatchObject({
        discoverable: "owner",
        availability: "unbound",
        binding: null,
      });

      // A display name, session id or anything else the client says is not accepted.
      const smuggled = await watcher.call("POST", "/api/v1/agents", {
        name: "other",
        session: "sess-1",
      });
      expect(smuggled.status).toBe(400);
      expect(smuggled.json.error.details).toEqual({ field: "session", reason: "unknown" });
    });

    it("validates names, keeps them unique per owner and lets two owners share one", async () => {
      const alice = await person();
      const bob = await person();
      for (const name of ["", "Reviewer", "-x", "x-", "a".repeat(33), "re viewer", 7]) {
        const res = await alice.as("POST", "/api/v1/agents", { name });
        expect(res.status, String(name)).toBe(400);
        expect(res.json.error.code).toBe("invalid_argument");
      }
      const bad = await alice.as("POST", "/api/v1/agents", { name: "x", discoverable: "all" });
      expect(bad.status).toBe(400);

      const mine = await register(alice.as, "reviewer");
      const again = await alice.as("POST", "/api/v1/agents", { name: "reviewer" });
      expect(again.status).toBe(409);
      expect(again.json.error.details).toEqual({ reason: "agent_name_taken", field: "name" });

      const theirs = await register(bob.as, "reviewer");
      expect(theirs.id).not.toBe(mine.id);
      expect(theirs.label).toBe(`${bob.handle}/reviewer`);
      expect(mine.label).toBe(`${alice.handle}/reviewer`);
    });

    it("binds one token to at most one agent", async () => {
      const alice = await person();
      const watcher = await alice.token();
      const first = await register(watcher.call, "one");
      const second = await watcher.call("POST", "/api/v1/agents", { name: "two" });
      expect(second.status).toBe(409);
      expect(second.json.error.details).toEqual({ reason: "agent_bound", agent: first.id });

      const unbound = await register(alice.as, "three");
      const bind = await watcher.call("PUT", `/api/v1/agents/${unbound.id}/binding`);
      expect(bind.status).toBe(409);
      expect(bind.json.error.details).toEqual({ reason: "agent_bound", agent: first.id });
    });

    it("needs the comment scope and a signed-in user", async () => {
      const alice = await person();
      const reader = await alice.token(["read", "write"]);
      for (const [method, path] of [
        ["GET", "/api/v1/agents"],
        ["POST", "/api/v1/agents"],
      ] as const) {
        const res = await reader.call(method, path, method === "POST" ? { name: "x" } : undefined);
        expect(res.status, path).toBe(403);
        expect(res.json.error.details).toEqual({ need: "comment", reason: "scope" });
      }
      const mine = await register(alice.as, "scoped");
      const show = await reader.call("GET", `/api/v1/agents/${mine.id}`);
      expect(show.status).toBe(403);
      expect(show.json.error.details).toEqual({ need: "comment", reason: "scope" });

      const anon = await a.call("GET", "/api/v1/agents");
      expect(anon.status).toBe(401);
    });

    it("lists only the caller's own agents, newest first, with cursors", async () => {
      const alice = await person();
      const bob = await person();
      const made: string[] = [];
      for (const name of ["a1", "a2", "a3"]) {
        made.push((await register(alice.as, name)).id);
        a.clock.advance(1000);
      }
      await register(bob.as, "b1");
      const first = await alice.as("GET", "/api/v1/agents?limit=2");
      expect(first.status, first.text).toBe(200);
      expect(first.json.items.map((i: { id: string }) => i.id)).toEqual([made[2], made[1]]);
      expect(first.json.next_cursor).toEqual(expect.any(String));
      const rest = await alice.as("GET", `/api/v1/agents?limit=2&cursor=${first.json.next_cursor}`);
      expect(rest.json.items.map((i: { id: string }) => i.id)).toEqual([made[0]]);
      expect(rest.json.next_cursor).toBeNull();
    });

    it("shows, renames, changes and manages an agent for its owner only", async () => {
      const alice = await person();
      const bob = await person();
      const bobToken = await bob.token();
      const mine = await register(alice.as, "reviewer");
      await register(alice.as, "taken");

      for (const caller of [bob.as, bobToken.call]) {
        for (const [method, path, body] of [
          ["GET", `/api/v1/agents/${mine.id}`, undefined],
          ["PATCH", `/api/v1/agents/${mine.id}`, { name: "mine-now" }],
          ["PUT", `/api/v1/agents/${mine.id}/binding`, undefined],
          ["DELETE", `/api/v1/agents/${mine.id}/binding`, undefined],
        ] as const) {
          const res = await caller(method, path, body);
          expect(res.status, `${method} ${path}`).toBe(404);
          expect(res.json.error.code).toBe("not_found");
        }
      }
      const unknown = await alice.as("GET", "/api/v1/agents/ag_000000000000");
      expect(unknown.status).toBe(404);

      a.clock.advance(5000);
      const renamed = await alice.as("PATCH", `/api/v1/agents/${mine.id}`, {
        name: "critic",
        discoverable: "owner",
      });
      expect(renamed.status, renamed.text).toBe(200);
      expect(renamed.json).toMatchObject({
        id: mine.id,
        name: "critic",
        label: `${alice.handle}/critic`,
        discoverable: "owner",
        updated_at: a.clock.t,
      });
      const clash = await alice.as("PATCH", `/api/v1/agents/${mine.id}`, { name: "taken" });
      expect(clash.status).toBe(409);
      expect(clash.json.error.details.reason).toBe("agent_name_taken");
      const empty = await alice.as("PATCH", `/api/v1/agents/${mine.id}`, {});
      expect(empty.status).toBe(400);
      const badState = await alice.as("PATCH", `/api/v1/agents/${mine.id}`, { state: "gone" });
      expect(badState.status).toBe(400);
      const shown = await alice.as("GET", `/api/v1/agents/${mine.id}`);
      expect(shown.json.name).toBe("critic");
    });

    it("binds only through an authenticated token, rebinding and unbinding from anywhere", async () => {
      const alice = await person();
      const agent = await register(alice.as, "watcher");
      const fromBrowser = await alice.as("PUT", `/api/v1/agents/${agent.id}/binding`);
      expect(fromBrowser.status).toBe(400);
      expect(fromBrowser.json.error.details).toEqual({ reason: "token_required" });

      const t1 = await alice.token();
      const b1 = await t1.call("PUT", `/api/v1/agents/${agent.id}/binding`);
      expect(b1.status, b1.text).toBe(200);
      expect(b1.json.binding).toMatchObject({ token: t1.id, since: a.clock.t });
      expect(b1.json.availability).toBe("offline");
      const same = await t1.call("PUT", `/api/v1/agents/${agent.id}/binding`);
      expect(same.json.binding.token).toBe(t1.id);

      a.clock.advance(1000);
      const t2 = await alice.token();
      const b2 = await t2.call("PUT", `/api/v1/agents/${agent.id}/binding`);
      expect(b2.json.binding).toMatchObject({ token: t2.id, since: a.clock.t });
      const row = await db()
        .selectFrom("agents")
        .select("token_id")
        .where("id", "=", agent.id)
        .executeTakeFirstOrThrow();
      expect(row.token_id).toBe(t2.id);

      // The old token is free again; any of the owner's sessions can cut the watcher off.
      await register(t1.call, "spare");
      const cut = await alice.as("DELETE", `/api/v1/agents/${agent.id}/binding`);
      expect(cut.status).toBe(204);
      const after = await alice.as("GET", `/api/v1/agents/${agent.id}`);
      expect(after.json).toMatchObject({ binding: null, availability: "unbound" });
      const twice = await alice.as("DELETE", `/api/v1/agents/${agent.id}/binding`);
      expect(twice.status).toBe(204);
    });

    it("reads a revoked or expired bound token as unbound", async () => {
      const alice = await person();
      const revoked = await alice.token();
      const r = await register(revoked.call, "revoked");
      const del = await alice.as("DELETE", `/api/v1/tokens/${revoked.id}`);
      expect(del.status, del.text).toBeLessThan(300);
      const shown = await alice.as("GET", `/api/v1/agents/${r.id}`);
      expect(shown.json).toMatchObject({ binding: null, availability: "unbound" });

      const expiring = await alice.token(WATCHER, { expires_at: a.clock.t + 60_000 });
      const e = await register(expiring.call, "expiring");
      expect((await alice.as("GET", `/api/v1/agents/${e.id}`)).json.binding).not.toBeNull();
      a.clock.advance(61_000);
      const later = await alice.as("GET", `/api/v1/agents/${e.id}`);
      expect(later.json).toMatchObject({ binding: null, availability: "unbound" });
    });

    it("disabling cancels unfinished requests, unbinds and hides the agent; enabling starts afresh", async () => {
      const alice = await person();
      const bob = await person();
      const pg = await page(alice);
      await grant(alice, pg, bob, "edit");
      const watcher = await bob.token();
      const agent = await register(watcher.call, "helper");
      expect(await ids(alice.as, pg)).toContain(agent.id);

      // A thread with an open and a finished request for the agent (#228 makes these).
      const thread = await alice.as("POST", `/api/v1/pages/${pg}/comments`, { body: "Check?" });
      expect(thread.status, thread.text).toBe(201);
      const older = await alice.as("POST", `/api/v1/pages/${pg}/comments`, { body: "Old one" });
      expect(older.status, older.text).toBe(201);
      const live = await db()
        .selectFrom("pages")
        .select("live_version_id")
        .where("id", "=", pg)
        .executeTakeFirstOrThrow();
      const base = {
        group_id: "rg_000000000001",
        page_id: pg,
        thread_id: thread.json.id as string,
        version_id: live.live_version_id as string,
        kind: "review" as const,
        agent_id: agent.id,
        target_user_id: bob.id,
        requested_by: alice.id,
        note: null,
        agent_note: null,
        lease_until: null,
        attempt: 1,
        retry_of: null,
        reply_comment_id: null,
        result_version_id: null,
        created_at: a.clock.t,
        updated_at: a.clock.t,
        expires_at: a.clock.t + 7 * 24 * 3600_000,
      };
      await db()
        .insertInto("agent_requests")
        .values([
          {
            ...base,
            id: "rq_000000000001",
            state: "claimed",
            claimed_by_token: watcher.id,
            lease_until: a.clock.t + 600_000,
            cancel_reason: null,
          },
          {
            ...base,
            id: "rq_000000000002",
            kind: "fix",
            state: "failed",
            claimed_by_token: null,
            cancel_reason: null,
          },
          {
            // Never claimed and past its lifetime: reads as expired, so it isn't cancelled.
            ...base,
            id: "rq_000000000003",
            kind: "question",
            group_id: "rg_000000000002",
            thread_id: older.json.id as string,
            state: "pending",
            claimed_by_token: null,
            cancel_reason: null,
            created_at: a.clock.t - 8 * 24 * 3600_000,
            updated_at: a.clock.t - 8 * 24 * 3600_000,
            expires_at: a.clock.t - 24 * 3600_000,
          },
        ])
        .execute();
      const seq =
        (
          await db()
            .selectFrom("events")
            .select((eb) => eb.fn.max("seq").as("m"))
            .executeTakeFirst()
        )?.m ?? 0;

      a.clock.advance(1000);
      const off = await bob.as("PATCH", `/api/v1/agents/${agent.id}`, { state: "disabled" });
      expect(off.status, off.text).toBe(200);
      expect(off.json).toMatchObject({
        state: "disabled",
        availability: "disabled",
        binding: null,
        disabled_at: a.clock.t,
      });
      const rows = await db()
        .selectFrom("agent_requests")
        .select(["id", "state", "cancel_reason", "claimed_by_token", "lease_until"])
        .where("agent_id", "=", agent.id)
        .orderBy("id")
        .execute();
      expect(rows).toEqual([
        {
          id: "rq_000000000001",
          state: "cancelled",
          cancel_reason: "agent_disabled",
          claimed_by_token: null,
          lease_until: null,
        },
        {
          id: "rq_000000000002",
          state: "failed",
          cancel_reason: null,
          claimed_by_token: null,
          lease_until: null,
        },
        {
          id: "rq_000000000003",
          state: "pending",
          cancel_reason: null,
          claimed_by_token: null,
          lease_until: null,
        },
      ]);
      const events = await db()
        .selectFrom("events")
        .selectAll()
        .where("seq", ">", Number(seq))
        .where("type", "like", "agent_request.%")
        .execute();
      expect(events).toHaveLength(1);
      expect(JSON.parse(events[0]?.payload ?? "{}")).toEqual({
        page: pg,
        thread: thread.json.id,
        request: "rq_000000000001",
        group: "rg_000000000001",
        kind: "review",
        agent: agent.id,
        target: bob.id,
        state: "cancelled",
        reply: null,
      });
      expect(await ids(alice.as, pg)).not.toContain(agent.id);
      expect(await ids(bob.as, pg)).not.toContain(agent.id);
      // Its token is free again, and no longer counts as an agent's.
      expect((await listed(watcher.call, pg)).items).toBeDefined();

      const on = await bob.as("PATCH", `/api/v1/agents/${agent.id}`, { state: "active" });
      expect(on.json).toMatchObject({
        state: "active",
        availability: "unbound",
        disabled_at: null,
      });
      const still = await db()
        .selectFrom("agent_requests")
        .select("state")
        .where("id", "=", "rq_000000000001")
        .executeTakeFirstOrThrow();
      expect(still.state).toBe("cancelled");
      expect(await ids(alice.as, pg)).toContain(agent.id);
    });

    // A page's eligible recipients. -----------------------------------------------

    it("lists the caller's own and members' agents with a place on the page, told apart by owner", async () => {
      const alice = await person();
      const bob = await person();
      const stranger = await person();
      const pg = await page(alice, { visibility: "internal" });
      await grant(alice, pg, bob, "edit");

      const aliceWatch = await alice.token();
      const aliceReviewer = await register(aliceWatch.call, "reviewer");
      const aliceQuiet = await register(alice.as, "quiet", "owner");
      const bobReviewer = await register(bob.as, "reviewer");
      const bobPrivate = await register(bob.as, "hidden", "owner");
      // Can read the internal page, but has no place on it: never listed (no global directory).
      const strangers = await register(stranger.as, "reviewer");

      const res = await listed(alice.as, pg);
      expect(res.items.map((i) => i.id)).toEqual([aliceQuiet.id, aliceReviewer.id, bobReviewer.id]);
      for (const item of res.items) expect(Object.keys(item).sort()).toEqual(REF_KEYS);
      const [_, mine, theirs] = res.items;
      expect(mine?.label).toBe(`${alice.handle}/reviewer`);
      expect(theirs?.label).toBe(`${bob.handle}/reviewer`);
      expect(theirs?.owner).toMatchObject({ id: bob.id, handle: bob.handle });
      expect(JSON.stringify(res)).not.toMatch(/tk_|token|last_seen|session/);

      const bobs = await ids(bob.as, pg);
      expect(bobs).toEqual([bobPrivate.id, bobReviewer.id, aliceReviewer.id]);
      expect(bobs).not.toContain(strangers.id);
      expect(res.items.map((i) => i.id)).not.toContain(bobPrivate.id);

      // The stranger can read the page but may not ask: the list is for editors only.
      const denied = await stranger.as("GET", `/api/v1/pages/${pg}/agents`);
      expect(denied.status).toBe(403);
      expect(denied.json.error.details).toEqual({ need: "edit" });
    });

    it("hides a private page and its agents from those who can't read it", async () => {
      const alice = await person();
      const outsider = await person();
      const pg = await page(alice);
      await register(alice.as, "reviewer");
      const out = await outsider.as("GET", `/api/v1/pages/${pg}/agents`);
      expect(out.status).toBe(404);
      expect(out.text).not.toContain("reviewer");
      const anon = await a.call("GET", `/api/v1/pages/${pg}/agents`);
      expect(anon.status).toBe(401);
    });

    it("drops an agent whose owner lost access, and doesn't count link editing as a place", async () => {
      const alice = await person();
      const bob = await person();
      const carol = await person();
      const pg = await page(alice, { visibility: "internal" });
      await grant(alice, pg, bob, "edit");
      const bobs = await register(bob.as, "helper");
      expect(await ids(alice.as, pg)).toContain(bobs.id);

      const off = await alice.as("DELETE", `/api/v1/pages/${pg}/grants/${bob.handle}`);
      expect(off.status, off.text).toBeLessThan(300);
      expect(await ids(alice.as, pg)).not.toContain(bobs.id);

      const link = await alice.as("PATCH", `/api/v1/pages/${pg}`, { link_edit: true });
      expect(link.status, link.text).toBe(200);
      const carols = await register(carol.as, "helper");
      expect(await ids(alice.as, pg)).not.toContain(carols.id);
      // Carol may edit through link editing, so she may ask her own agent.
      expect(await ids(carol.as, pg)).toEqual([carols.id]);
    });

    it("lists a team space's members' agents, and checks the owner can carry the kind out", async () => {
      const alice = await person();
      const viewer = await person();
      const name = uniq("t");
      expect((await alice.as("POST", "/api/v1/spaces", { name })).status).toBe(201);
      const add = await alice.as("PUT", `/api/v1/spaces/${name}/members/${viewer.handle}`, {
        role: "viewer",
      });
      expect(add.status, add.text).toBe(200);
      const pg = await page(alice, { space: name });
      const viewers = await register(viewer.as, "reader");

      // A viewer can read and comment: a review or a question, never a fix.
      expect(await ids(alice.as, pg)).toContain(viewers.id);
      expect(await ids(alice.as, pg, "?kind=question")).toContain(viewers.id);
      expect(await ids(alice.as, pg, "?kind=fix")).not.toContain(viewers.id);
      const bad = await alice.as("GET", `/api/v1/pages/${pg}/agents?kind=poem`);
      expect(bad.status).toBe(400);
      expect(bad.json.error.details).toEqual({ field: "kind", reason: "invalid" });

      // The bound token's scopes and space count: without `write` it can't publish a fix.
      const alices = await register((await alice.token(["read", "comment"])).call, "fixer");
      expect(await ids(alice.as, pg, "?kind=review")).toContain(alices.id);
      expect(await ids(alice.as, pg, "?kind=fix")).not.toContain(alices.id);
      const elsewhere = await alice.token(WATCHER, { space: alice.handle });
      const pinned = await register(elsewhere.call, "pinned");
      expect(await ids(alice.as, pg)).not.toContain(pinned.id);

      // Comments off: no questions or reviews to ask, fixes still.
      const offRes = await alice.as("PATCH", `/api/v1/pages/${pg}`, {
        display: { comments: "off" },
      });
      expect(offRes.status, offRes.text).toBe(200);
      const review = await alice.as("GET", `/api/v1/pages/${pg}/agents?kind=review`);
      expect(review.status).toBe(403);
      expect(review.json.error.details).toEqual({ need: "comment", reason: "comments_off" });
      expect(await ids(alice.as, pg, "?kind=fix")).not.toContain(viewers.id);
    });

    it("shows availability without exposing the watcher", async () => {
      const alice = await person();
      const pg = await page(alice);
      const watcher = await alice.token();
      const bound = await register(watcher.call, "bound");
      const loose = await register(alice.as, "loose");
      const avail = async () =>
        Object.fromEntries((await listed(alice.as, pg)).items.map((i) => [i.id, i.availability]));
      expect(await avail()).toEqual({ [bound.id]: "offline", [loose.id]: "offline" });

      await db()
        .updateTable("agents")
        .set({ last_seen_at: a.clock.t })
        .where("id", "=", bound.id)
        .execute();
      expect(await avail()).toEqual({ [bound.id]: "online", [loose.id]: "offline" });
      expect((await alice.as("GET", `/api/v1/agents/${bound.id}`)).json.availability).toBe(
        "online",
      );
      // A disconnected watcher: not seen for 2 minutes.
      a.clock.advance(AGENT_TIMING.onlineMs);
      expect(await avail()).toEqual({ [bound.id]: "offline", [loose.id]: "offline" });
    });

    it("refuses a token bound to an agent: agents don't ask agents", async () => {
      const alice = await person();
      const pg = await page(alice);
      const watcher = await alice.token();
      await register(watcher.call, "self");
      const res = await watcher.call("GET", `/api/v1/pages/${pg}/agents`);
      expect(res.status).toBe(403);
      expect(res.json.error.details).toEqual({ need: "person", reason: "agent_token" });
      const plain = await alice.token();
      expect((await plain.call("GET", `/api/v1/pages/${pg}/agents`)).status).toBe(200);
    });

    it("filters the whole candidate set before paginating", async () => {
      const alice = await person();
      const pg = await page(alice, { visibility: "internal" });
      const helpers: Person[] = [];
      for (let i = 0; i < 4; i++) helpers.push(await person());
      const eligible: string[] = [];
      for (const [i, h] of helpers.entries()) {
        await grant(alice, pg, h, i % 2 === 0 ? "edit" : "read");
        // Owner-only and disabled ones are candidates too, but never listed.
        await register(h.as, "aaa-owner-only", "owner");
        const off = await register(h.as, "bbb-off");
        await h.as("PATCH", `/api/v1/agents/${off.id}`, { state: "disabled" });
        eligible.push((await register(h.as, "zzz")).id);
      }
      const fixers = await ids(alice.as, pg, "?kind=fix");
      expect(fixers).toEqual(expect.arrayContaining([eligible[0], eligible[2]]));
      expect(fixers).toHaveLength(2);

      const seen: string[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 10; i++) {
        const q: string = `?limit=1${cursor ? `&cursor=${cursor}` : ""}`;
        const res = await listed(alice.as, pg, q);
        expect(res.items).toHaveLength(1);
        seen.push(...res.items.map((x) => x.id));
        cursor = res.next_cursor;
        if (!cursor) break;
      }
      expect(seen.sort()).toEqual([...eligible].sort());
      const bad = await alice.as("GET", `/api/v1/pages/${pg}/agents?cursor=${btoa("{}")}`);
      expect(bad.status).toBe(400);
    });

    it("keeps author handoffs working, with and without a registered agent", async () => {
      const alice = await person();
      const bob = await person();
      const pg = await page(alice, { visibility: "internal" });
      const plain = await alice.token();
      const registered = await alice.token();
      await register(registered.call, "named");
      for (const watcher of [plain, registered]) {
        const c = await bob.as("POST", `/api/v1/pages/${pg}/comments`, { body: "Typo?" });
        expect(c.status, c.text).toBe(201);
        const ho = await alice.as("POST", `/api/v1/comments/${c.json.id}/handoffs`, {});
        expect(ho.status, ho.text).toBe(201);
        const got = await watcher.call("POST", "/api/v1/handoffs/watch", { timeout: 0 });
        expect(got.status, got.text).toBe(200);
        expect(got.json).toMatchObject({ id: ho.json.id, state: "claimed" });
        const done = await watcher.call("POST", `/api/v1/handoffs/${ho.json.id}/done`, {
          keep_open: true,
        });
        expect(done.status, done.text).toBe(200);
      }
    });
  });
}
