import { type KbChanges, type KbUpsert, renderPage } from "@awiki/core";
import { describe, expect, it } from "vitest";
import { runCleanup } from "../../src/jobs/cleanup.js";
import { renderVersion } from "../../src/jobs/render.js";
import { CHECKPOINT_TTL, MAX_CHECKPOINTS } from "../../src/store/kb-checkpoints.js";
import { makePage, makeTeam } from "../store/fixtures.js";
import { ENGINES } from "../store/harness.js";
import { useApp } from "./app.js";

for (const engine of ENGINES) {
  describe(`KB change feed on ${engine.name}`, () => {
    const a = useApp(engine);
    async function person() {
      const user = await a.user();
      const cookie = await a.signIn(user.handle);
      return { ...user, cookie, token: (await a.token(cookie)).secret };
    }
    async function write(
      token: string,
      method: string,
      path: string,
      status: number,
      body?: unknown,
    ) {
      const res = await a.call(method, `/api/v1${path}`, { token, body });
      expect(res.status, res.text).toBe(status);
      return res.json;
    }
    async function publish(token: string, title: string, extra = {}) {
      const res = await write(token, "POST", "/pages", 201, {
        content: `<h1>${title}</h1>`,
        title,
        ...extra,
      });
      return res.page.id as string;
    }
    function raw(token: string, scope: string, query: Record<string, string> = {}) {
      return a.call("GET", `/api/v1/changes?${new URLSearchParams({ scope, ...query })}`, {
        token,
      });
    }
    async function scan(token: string, scope: string, query: Record<string, string> = {}) {
      const res = await raw(token, scope, query);
      expect(res.status, res.text).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      return res.json as KbChanges;
    }
    async function invalid(
      token: string,
      scope: string,
      field: string,
      query: Record<string, string>,
    ) {
      const res = await raw(token, scope, query);
      expect(res.status, res.text).toBe(400);
      expect(res.json.error).toMatchObject({ code: "invalid_argument", details: { field } });
    }

    it("replays sorted pages and reports net publishes, metadata, trash and restore", async () => {
      const { handle, token } = await person();
      const before = (await scan(token, handle)).checkpoint as string;
      const ids = [await publish(token, "First"), await publish(token, "Second")].sort();
      const page = ids[0] as string;
      const first = await scan(token, handle, { since: before, limit: "1" });
      expect(first.checkpoint).toBeNull();
      expect(first.items.map((i) => i.page)).toEqual([page]);
      const q = { since: before, cursor: first.next_cursor as string };
      const second = await scan(token, handle, q);
      expect(second.items.map((i) => i.page)).toEqual([ids[1]]);
      expect(await scan(token, handle, q)).toEqual(second);
      const since = second.checkpoint as string;
      expect(await scan(token, handle, { since })).toEqual({
        items: [],
        next_cursor: null,
        checkpoint: since,
      });
      const old = first.items[0] as KbUpsert;
      expect(old).toEqual({
        type: "upsert",
        page,
        title: expect.any(String),
        address: expect.stringContaining(`awiki://${handle}/`),
        url: `http://localhost:7420/p/${page}`,
        updated_at: expect.any(Number),
        version: { id: expect.any(String), number: 1 },
        rendition_revision: expect.any(String),
      });
      await write(token, "POST", `/pages/${page}/versions`, 201, {
        content: "<h1>New title</h1>",
        base_version: old.version.id,
      });
      await write(token, "PATCH", `/pages/${page}`, 200, { slug: "new-address" });
      const newer = await scan(token, handle, { since });
      expect(newer.items).toMatchObject([
        { page, type: "upsert", version: { number: 2 }, address: `awiki://${handle}/new-address` },
      ]);
      await write(token, "DELETE", `/pages/${page}`, 200);
      const trash = await scan(token, handle, { since: newer.checkpoint as string });
      expect(trash.items).toEqual([{ type: "remove", page }]);
      await write(token, "POST", `/pages/${page}/restore`, 200);
      expect(
        (await scan(token, handle, { since: trash.checkpoint as string })).items,
      ).toMatchObject([{ type: "upsert", page }]);
    });

    it("rechecks access and metadata across the whole scan, binds credentials, and hides unseen ids", async () => {
      const alice = await person();
      const bob = await person();
      const scope = alice.handle;
      const since = (await scan(bob.token, scope)).checkpoint as string;
      const ids = [await publish(alice.token, "A"), await publish(alice.token, "B")].sort();
      const hidden = await publish(alice.token, "Private");
      for (const id of ids)
        await write(alice.token, "PUT", `/pages/${id}/grants/${bob.handle}`, 200, {
          scope: "read",
        });
      const full = await scan(bob.token, scope);
      const part = await scan(bob.token, scope, { since, limit: "1" });
      const cursor = part.next_cursor as string;
      const other = (await a.token(bob.cookie)).secret;
      await invalid(other, scope, "since", { since });
      await invalid(bob.token, bob.handle, "since", { since });
      await invalid(bob.token, scope, "cursor", { cursor });
      const initial = (await scan(bob.token, scope, { limit: "1" })).next_cursor as string;
      await invalid(other, scope, "cursor", { cursor: initial });
      await invalid(alice.token, scope, "cursor", { cursor: initial });
      await invalid(bob.token, scope, "cursor", { cursor: `!${initial}` });
      const fromSession = await a.call("GET", `/api/v1/changes?scope=${scope}&since=${since}`, {
        cookie: bob.cookie,
      });
      expect(fromSession.json.error.details.field).toBe("since");
      await write(alice.token, "PATCH", `/pages/${hidden}`, 200, { slug: "secret" });
      expect((await scan(bob.token, scope, { since, cursor })).items.map((i) => i.page)).toEqual([
        ids[1],
      ]);
      await write(alice.token, "PATCH", `/pages/${ids[0]}`, 200, { slug: "renamed" });
      await invalid(bob.token, scope, "cursor", { since, cursor });
      await write(alice.token, "DELETE", `/pages/${ids[1]}/grants/${bob.handle}`, 204);
      await invalid(bob.token, scope, "cursor", { cursor: initial });
      const retry = await scan(bob.token, scope, { since });
      expect(retry.items.map((i) => i.page)).toEqual([ids[0]]);
      const diff = await scan(bob.token, scope, { since: full.checkpoint as string });
      expect(diff.items).toMatchObject([
        { type: "upsert", page: ids[0] },
        { type: "remove", page: ids[1] },
      ]);
      expect(diff.items[1]).toEqual({ type: "remove", page: ids[1] });
      expect(JSON.stringify(diff)).not.toContain(hidden);
      const manifest = await a
        .ctx()
        .q.selectFrom("kb_checkpoints")
        .selectAll()
        .where("user_id", "=", bob.user.id)
        .execute();
      expect(
        manifest.some(
          (r) =>
            r.manifest.includes("renamed") ||
            r.manifest.includes(hidden) ||
            r.checkpoint_hash === since,
        ),
      ).toBe(false);
    });

    it("deduplicates folder descendants, honors cross-space reads, and reconciles subtree moves", async () => {
      const alice = await person();
      const bob = await person();
      const folder = async (name: string, parent_id: string | null) =>
        (
          await write(alice.token, "POST", `/spaces/${alice.handle}/folders`, 201, {
            name,
            parent_id,
          })
        ).id as string;
      const root = await folder("Root", null);
      const child = await folder("Child", root);
      const leaf = await folder("Leaf", child);
      const page = await publish(bob.token, "Public", { visibility: "public" });
      for (const id of [child, leaf])
        await write(alice.token, "PUT", `/folders/${id}/pages/${page}`, 204);
      const first = await scan(alice.token, root);
      expect(first.items.map((i) => i.page)).toEqual([page]);
      expect((await scan(bob.token, root)).items).toEqual([]);
      const restricted = (
        await a.token(alice.cookie, { name: "restricted", scopes: ["read"], space: alice.handle })
      ).secret;
      expect((await scan(restricted, root)).items).toEqual([]);
      await write(alice.token, "PATCH", `/folders/${child}`, 200, { parent_id: null });
      const moved = await scan(alice.token, root, { since: first.checkpoint as string });
      expect(moved.items).toEqual([{ type: "remove", page }]);
      await write(alice.token, "PATCH", `/folders/${child}`, 200, { parent_id: root });
      expect(
        (await scan(alice.token, root, { since: moved.checkpoint as string })).items,
      ).toMatchObject([{ type: "upsert", page }]);
    });

    it("expires cursors and checkpoints, bounds retained scans and cleans expired state", async () => {
      const u = await person();
      const scope = u.handle;
      const token = u.token;
      const since = (await scan(token, scope)).checkpoint as string;
      await publish(token, "Alpha");
      await publish(token, "Beta");
      const cursor = (await scan(token, scope, { limit: "1" })).next_cursor as string;
      a.clock.advance(16 * 60 * 1000);
      await invalid(token, scope, "cursor", { cursor });
      a.clock.advance(CHECKPOINT_TTL);
      await invalid(token, scope, "since", { since });
      expect((await runCleanup({ db: a.db(), clock: a.clock })).kb_checkpoints).toBeGreaterThan(0);
      const previous = (await scan(token, scope)).checkpoint as string;
      for (let i = 0; i < MAX_CHECKPOINTS; i++) {
        a.clock.advance(1);
        expect((await scan(token, `empty-${i}`)).items).toEqual([]);
      }
      await invalid(token, scope, "since", { since: previous });
      expect((await scan(token, scope)).items).toHaveLength(2);
      expect(
        (
          await a
            .ctx()
            .q.selectFrom("kb_checkpoints")
            .select("checkpoint_hash")
            .where("user_id", "=", u.user.id)
            .execute()
        ).length,
      ).toBe(MAX_CHECKPOINTS);
    });

    it("keeps ordinary cache fills stable and reports browser-rendered app text at the same version", async () => {
      const u = await person();
      await publish(u.token, "Document");
      const app = await makePage(a.db(), a.clock, {
        ownerId: u.user.id,
        spaceId: u.space.id,
        kind: "app",
      });
      const initial = await scan(u.token, u.handle);
      const first = await scan(u.token, u.handle, { limit: "1" });
      const deps = { db: a.db(), clock: a.clock, blobs: a.blobs };
      const doc = initial.items.find((i) => i.page !== app.page.id) as KbUpsert;
      const signal = new AbortController().signal;
      expect(await renderVersion(deps, doc.version.id, signal)).toBe("stored");
      expect(
        (await scan(u.token, u.handle, { cursor: first.next_cursor as string })).checkpoint,
      ).toBe(initial.checkpoint);
      expect(
        await renderVersion(
          { ...deps, app: async () => renderPage("md", "Rendered browser text") },
          app.version.id,
          signal,
        ),
      ).toBe("stored");
      const diff = await scan(u.token, u.handle, { since: initial.checkpoint as string });
      expect(diff.items).toMatchObject([
        { type: "upsert", page: app.page.id, version: { id: app.version.id, number: 1 } },
      ]);
      const prior = initial.items.find((i) => i.page === app.page.id) as KbUpsert;
      expect((diff.items[0] as KbUpsert).rendition_revision).not.toBe(prior.rendition_revision);
    });

    it("reconciles moves across spaces and membership loss without revealing the page title", async () => {
      const owner = await person();
      const member = await person();
      const team = await makeTeam(a.db(), a.clock, owner.user.id);
      const page = await publish(owner.token, "Movable");
      const old = await scan(owner.token, owner.handle);
      await write(owner.token, "PUT", `/spaces/${team.name}/members/${member.handle}`, 200, {
        role: "viewer",
      });
      const empty = await scan(member.token, team.name);
      await write(owner.token, "PATCH", `/pages/${page}`, 200, { space: team.name });
      expect(
        (await scan(owner.token, owner.handle, { since: old.checkpoint as string })).items,
      ).toEqual([{ type: "remove", page }]);
      const joined = await scan(member.token, team.name, { since: empty.checkpoint as string });
      expect(joined.items).toMatchObject([{ type: "upsert", page }]);
      await write(owner.token, "DELETE", `/spaces/${team.name}/members/${member.handle}`, 204);
      expect(
        (await scan(member.token, team.name, { since: joined.checkpoint as string })).items,
      ).toEqual([{ type: "remove", page }]);
    });

    it("requires authentication and read scope and rejects invalid query fields", async () => {
      const u = await person();
      expect((await a.call("GET", `/api/v1/changes?scope=${u.handle}`)).status).toBe(401);
      const token = (await a.token(u.cookie, { name: "write", scopes: ["write"] })).secret;
      expect((await raw(token, u.handle)).status).toBe(403);
      await invalid(u.token, "fd_broken", "scope", {});
      await invalid(u.token, u.handle, "limit", { limit: "201" });
      await invalid(u.token, u.handle, "cursor", { cursor: "" });
      await invalid(u.token, u.handle, "since", { since: "" });
    });
  });
}
