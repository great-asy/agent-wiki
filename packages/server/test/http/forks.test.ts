import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ENGINES, uniq } from "../store/harness.js";
import { useForks } from "./forks-helpers.js";

// Forking a version into a new private page (#231, §7.10, D55): what is made,
// what is refused, and that a refusal or a retry leaves nothing extra behind.
// What the fork copies and who sees its lineage: forks-access.test.ts.

for (const engine of ENGINES) {
  describe(`forks on ${engine.name}`, () => {
    const fx = useForks(engine);
    const { a, person, team, db, ok, publish, publishAgain, fork, getPage, owned, forksOf } = fx;

    it("forks a pinned older version into a new private page, and leaves the source alone", async () => {
      const alice = await person();
      const bob = await person();
      const src = await publish(alice, "<h1>Plan</h1><p>one</p>", {
        title: "Plan v1",
        visibility: "internal",
      });
      ok(await alice.as("PATCH", `/api/v1/pages/${src.page.id}`, { display: { toc: "off" } }));
      ok(await alice.as("PATCH", `/api/v1/pages/${src.page.id}`, { link_edit: true }));
      await publishAgain(alice, src.page.id, "<h1>Plan</h1><p>two</p>", { title: "Plan v2" });
      const head = await fx.head();

      const agent = await bob.agent(["read", "write"]);
      const res = await agent("POST", `/api/v1/pages/${src.page.id}/forks`, { version: "1" });
      const out = ok(res, 201);
      expect(out.page.id).not.toBe(src.page.id);
      expect(out.page).toMatchObject({
        title: "Plan v1",
        kind: "html",
        visibility: "private",
        link_edit: false,
        owner: { handle: bob.handle },
        space: { name: bob.handle },
        display: { toc: "off" },
        live: { number: 1 },
        links: [],
      });
      expect(out.version).toMatchObject({
        number: 1,
        title: "Plan v1",
        sha256: src.version.sha256,
        base: null,
        forced: false,
        author: { handle: bob.handle },
      });
      const base = { id: src.version.id, number: 1 };
      expect(out.forked_from).toEqual({
        page: { id: src.page.id, address: src.page.address },
        version: base,
      });
      expect(out.missing_assets).toBeUndefined();
      // Version 1's provenance is the caller's and never names the source.
      expect(out.version.provenance).toMatchObject({ actor_id: bob.id, via: "api", forced: false });
      expect(JSON.stringify(out.version.provenance)).not.toContain(src.page.id);
      expect(JSON.stringify(out.version.provenance)).not.toContain(src.version.id);

      // GET says the same, and the body is the base's, byte for byte.
      expect(ok(await getPage(bob, out.page.id)).page.forked_from).toEqual(out.forked_from);
      const body = await a.app().request(`/api/v1/pages/${out.page.id}/content`, {
        headers: { Cookie: bob.cookie },
      });
      expect(await body.text()).toBe("<h1>Plan</h1><p>one</p>");

      // The source: same live version, same versions, and not told (no event names it).
      const after = ok(await getPage(alice, src.page.id)).page;
      expect(after.live.number).toBe(2);
      expect(after.forked_from).toBeNull();
      const events = await db()
        .selectFrom("events")
        .select(["type", "page_id", "payload"])
        .where("seq", ">", head)
        .execute();
      expect(events.map((e) => [e.type, e.page_id])).toEqual([["page.created", out.page.id]]);
      expect(JSON.stringify(events)).not.toContain(src.page.id);
    });

    it("forks the live version by default, and takes a title, slug and space", async () => {
      const alice = await person();
      const bob = await person();
      const src = await publish(alice, "# Notes\n\none\n", { kind: "md", visibility: "internal" });
      const v2 = await publishAgain(alice, src.page.id, "# Notes\n\ntwo\n");
      const name = await team(bob);
      const slug = uniq("f");
      const out = ok(await fork(bob, src.page.id, { title: "My notes", slug, space: name }), 201);
      expect(out.page).toMatchObject({
        kind: "md",
        title: "My notes",
        slug,
        address: `awiki://${name}/${slug}`,
        visibility: "private",
      });
      expect(out.forked_from.version).toEqual({ id: v2.version.id, number: 2 });
      // A fork of a fork records only its own source.
      const again = ok(await fork(bob, out.page.id), 201);
      expect(again.forked_from.page.id).toBe(out.page.id);
      expect(
        await db()
          .selectFrom("page_forks")
          .selectAll()
          .where("page_id", "=", again.page.id)
          .execute(),
      ).toMatchObject([{ source_page_id: out.page.id }]);
    });

    it("publishing on the fork never changes the source, and the base stays pinned", async () => {
      const alice = await person();
      const bob = await person();
      const src = await publish(alice, "<p>a</p>", { visibility: "internal" });
      const f = ok(await fork(bob, src.page.id), 201);
      await publishAgain(bob, f.page.id, "<p>bob's edit</p>");
      await publishAgain(alice, src.page.id, "<p>alice's edit</p>");
      const source = ok(await alice.as("GET", `/api/v1/pages/${src.page.id}/versions`));
      expect(source.items.map((v: { author: { handle: string } }) => v.author.handle)).toEqual([
        alice.handle,
        alice.handle,
      ]);
      const forked = ok(await getPage(bob, f.page.id)).page;
      expect(forked.live.number).toBe(2);
      expect(forked.forked_from.version).toEqual({ id: src.version.id, number: 1 });
      // Bob can't write the source through his fork.
      const live = ok(await getPage(alice, src.page.id)).page.live.id;
      expect(
        (
          await bob.as("POST", `/api/v1/pages/${src.page.id}/versions`, {
            content: "<p>x</p>",
            base_version: live,
          })
        ).status,
      ).toBe(403);
    });

    it("answers an unreadable source exactly as an unknown id, and writes nothing", async () => {
      const alice = await person();
      const carol = await person();
      const src = await publish(alice, "<p>secret</p>");
      const before = await owned(carol);
      const hidden = await fork(carol, src.page.id);
      const unknown = await fork(carol, "pg_000000000000");
      expect(hidden.status).toBe(404);
      expect(unknown.status).toBe(404);
      expect(hidden.json.error.code).toBe(unknown.json.error.code);
      expect(hidden.json.error.hint).toBe(unknown.json.error.hint);
      expect(await owned(carol)).toBe(before);
      expect(await forksOf(src.page.id)).toBe(0);
      expect((await a.call("POST", `/api/v1/pages/${src.page.id}/forks`)).status).toBe(401);
    });

    it("refuses a destination the caller can't create in, and writes nothing", async () => {
      const alice = await person();
      const bob = await person();
      const src = await publish(alice, "<p>open</p>", { visibility: "internal" });
      const name = await team(alice, [[bob, "viewer"]]);
      const before = await owned(bob);
      const viewer = await fork(bob, src.page.id, { space: name });
      expect(viewer.status, viewer.text).toBe(403);
      expect(viewer.json.error.details).toEqual({ need: "write" });
      expect((await fork(bob, src.page.id, { space: "no-such-space" })).status).toBe(404);
      const readOnly = await bob.agent(["read"]);
      const scoped = await readOnly("POST", `/api/v1/pages/${src.page.id}/forks`, {});
      expect(scoped.status).toBe(403);
      expect(scoped.json.error.details).toEqual({ need: "write", reason: "scope" });
      // A token limited to another space can't put the fork in the personal space.
      const elsewhere = await bob.agent(["read", "write"], name);
      expect((await elsewhere("POST", `/api/v1/pages/${src.page.id}/forks`, {})).status).not.toBe(
        201,
      );
      expect(await owned(bob)).toBe(before);
      expect(await forksOf(src.page.id)).toBe(0);
    });

    it("fails a slug that is taken or a folder elsewhere without leaving anything", async () => {
      const alice = await person();
      const bob = await person();
      const src = await publish(alice, "<p>x</p>", { visibility: "internal" });
      const mine = await publish(bob, "<p>mine</p>", { slug: "taken" });
      const name = await team(bob);
      const fd = ok(await bob.as("POST", `/api/v1/spaces/${name}/folders`, { name: "f" }), 201);
      const before = await owned(bob);
      const head = await fx.head();
      const taken = await fork(bob, src.page.id, { slug: "taken" });
      expect(taken.status).toBe(409);
      expect(taken.json.error.details).toMatchObject({
        reason: "slug_taken",
        page: { id: mine.page.id },
      });
      // The folder is checked after the page and version are written: they are rolled back.
      const elsewhere = await fork(bob, src.page.id, { folder: fd.id });
      expect(elsewhere.status, elsewhere.text).toBe(400);
      expect(elsewhere.json.error.details).toEqual({ field: "folder", reason: "invalid" });
      expect(await owned(bob)).toBe(before);
      expect(await forksOf(src.page.id)).toBe(0);
      expect(
        await db().selectFrom("events").select("seq").where("seq", ">", head).execute(),
      ).toEqual([]);
      // In its own space the folder takes it.
      const placed = ok(await fork(bob, src.page.id, { space: name, folder: fd.id }), 201);
      expect(
        await db()
          .selectFrom("folder_items")
          .select("page_id")
          .where("folder_id", "=", fd.id)
          .execute(),
      ).toEqual([{ page_id: placed.page.id }]);
    });

    it("refuses an app page with unsupported_kind, and writes nothing", async () => {
      const alice = await person();
      const html = "<!doctype html><title>Board</title><p>app</p>";
      const sha = createHash("sha256").update(html).digest("hex");
      expect(
        (await alice.as("PUT", `/api/v1/blobs/${sha}`, new TextEncoder().encode(html))).status,
      ).toBe(204);
      const app = ok(
        await alice.as("POST", "/api/v1/pages", {
          manifest: { entry: "index.html", files: { "index.html": { sha256: sha } } },
        }),
        201,
      );
      const before = await owned(alice);
      const res = await fork(alice, app.page.id);
      expect(res.status, res.text).toBe(400);
      expect(res.json.error.details).toEqual({
        field: "version",
        reason: "unsupported_kind",
        kind: "app",
      });
      expect(await owned(alice)).toBe(before);
      expect(await forksOf(app.page.id)).toBe(0);
    });

    it("validates the request", async () => {
      const alice = await person();
      const src = await publish(alice, "<p>x</p>");
      const bad = async (body: unknown) =>
        (await fork(alice, src.page.id, body)).json.error.details;
      expect(await bad({ version: "latest" })).toMatchObject({
        field: "version",
        reason: "pattern",
      });
      expect(await bad({ visibility: "public" })).toMatchObject({
        field: "visibility",
        reason: "unknown",
      });
      expect(await bad({ title: "" })).toMatchObject({ field: "title" });
      expect(await bad({ folder: "nope" })).toMatchObject({ field: "folder", reason: "pattern" });
      expect((await fork(alice, src.page.id, { version: "9" })).status).toBe(404);
    });

    it("replays a retry with the same Idempotency-Key, and forks again without one", async () => {
      const alice = await person();
      const bob = await person();
      const src = await publish(alice, "<p>x</p>", { visibility: "internal" });
      const key = { "Idempotency-Key": `fork-${randomBytes(4).toString("hex")}` };
      const first = await fork(bob, src.page.id, { version: "1" }, key);
      const retry = await fork(bob, src.page.id, { version: "1" }, key);
      expect(first.status).toBe(201);
      expect(retry.status).toBe(201);
      expect(retry.headers.get("Idempotent-Replayed")).toBe("true");
      expect(retry.json.page.id).toBe(first.json.page.id);
      expect(await forksOf(src.page.id)).toBe(1);
      // The same key with another body (another base, or a title) is refused, not a second fork.
      await publishAgain(alice, src.page.id, "<p>y</p>");
      for (const body of [{ version: "2" }, { version: "1", title: "x" }]) {
        const reused = await fork(bob, src.page.id, body, key);
        expect(reused.status, reused.text).toBe(422);
        expect(reused.json.error.code).toBe("idempotency_key_reused");
        expect(reused.headers.get("Idempotent-Replayed")).toBeNull();
      }
      expect(await forksOf(src.page.id)).toBe(1);
      ok(await fork(bob, src.page.id, { version: "1" }), 201);
      expect(await forksOf(src.page.id)).toBe(2);
    });
  });
}
