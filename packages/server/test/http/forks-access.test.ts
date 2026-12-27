import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { runCleanup } from "../../src/index.js";
import { ENGINES } from "../store/harness.js";
import { ORIGIN } from "./app.js";
import { shellInput, useForks } from "./forks-helpers.js";
import type { SharingPerson } from "./sharing-helpers.js";

// What a fork copies, whose access governs it, and who is shown where it came
// from (#231, §7.10, D55, hard rule 9).

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const png = () => new Uint8Array([...PNG, ...randomBytes(56)]);
const DAY = 24 * 60 * 60 * 1000;

for (const engine of ENGINES) {
  describe(`what forks copy and show on ${engine.name}`, () => {
    const fx = useForks(engine);
    const { a, person, db, ok, publish, publishAgain, grant, fork, getPage, count } = fx;

    it("copies no grants, share links, comments, handoffs, requests, follows, folders or links", async () => {
      const alice = await person();
      const bob = await person();
      const carol = await person();
      const src = await publish(alice, "<h1>Plan</h1>", {
        links: [{ rel: "issue", url: "https://tracker.example/1" }],
      });
      await grant(alice, src.page.id, bob, "edit");
      ok(await alice.as("POST", `/api/v1/pages/${src.page.id}/share-links`, {}), 201);
      const thread = ok(
        await bob.as("POST", `/api/v1/pages/${src.page.id}/comments`, { body: "hi" }),
        201,
      );
      ok(await alice.as("POST", `/api/v1/comments/${thread.id}/handoffs`, {}), 201);
      expect(
        (await carol.as("POST", `/api/v1/pages/${src.page.id}/access-requests`, {})).status,
      ).toBe(202);
      ok(await bob.as("PUT", `/api/v1/pages/${src.page.id}/subscription`));
      const fd = ok(
        await alice.as("POST", `/api/v1/spaces/${alice.handle}/folders`, { name: "plans" }),
        201,
      );
      ok(await alice.as("PUT", `/api/v1/folders/${fd.id}/pages/${src.page.id}`), 204);

      const f = ok(await fork(bob, src.page.id), 201);
      for (const table of [
        "grants",
        "share_links",
        "comments",
        "handoffs",
        "access_requests",
        "subscriptions",
        "folder_items",
        "page_links",
      ] as const) {
        const rows = await db()
          .selectFrom(table)
          .selectAll()
          .where("page_id", "=", f.page.id)
          .execute();
        expect(rows, table).toEqual([]);
      }
      expect(f.page.links).toEqual([]);
      // Alice, who can read nothing of Bob's private fork, gets 404.
      expect((await getPage(alice, f.page.id)).status).toBe(404);
      expect((await carol.as("GET", `/api/v1/pages/${f.page.id}`)).status).toBe(404);
    });

    it("shows the base's assets, private ones included, under the fork's own access", async () => {
      const alice = await person();
      const bob = await person();
      const carol = await person();
      const up = async () => ok(await alice.as("POST", "/api/v1/assets", png()), 201).id as string;
      const kept = await up();
      const gone = await up();
      const src = await publish(alice, `<img src="/assets/${kept}"><img src="/assets/${gone}">`);
      await publishAgain(alice, src.page.id, `<img src="/assets/${kept}">`);
      // No live version shows `gone` now, so it may be deleted.
      expect((await alice.as("DELETE", `/api/v1/assets/${gone}`)).status).toBe(204);
      await grant(alice, src.page.id, bob);

      const f = ok(await fork(bob, src.page.id, { version: "1" }), 201);
      expect(f.missing_assets).toEqual([gone]);
      const shown = await db()
        .selectFrom("version_assets")
        .select("asset_id")
        .where("version_id", "=", f.version.id)
        .execute();
      expect(shown).toEqual([{ asset_id: kept }]);
      // Nothing is copied or moved: the asset stays Alice's, on her page.
      const asset = await db()
        .selectFrom("assets")
        .selectAll()
        .where("id", "=", kept)
        .executeTakeFirstOrThrow();
      expect(asset).toMatchObject({ page_id: src.page.id, owner_id: alice.id });

      // Carol reads the fork, not the source: she sees the image through the fork.
      await grant(bob, f.page.id, carol);
      expect((await carol.as("GET", `/api/v1/pages/${src.page.id}`)).status).toBe(404);
      expect((await carol.as("GET", `/api/v1/assets/${kept}`)).status).toBe(200);
      // …and is never told the source's id through it (D55, hard rule 9).
      const carolsAsset = await carol.as("GET", `/api/v1/assets/${kept}`);
      expect(carolsAsset.json.page_id).toBeNull();
      expect(carolsAsset.text).not.toContain(src.page.id);
      const carolsList = await carol.as("GET", `/api/v1/pages/${f.page.id}/assets`);
      expect(carolsList.status).toBe(200);
      expect(carolsList.json.items.map((i: { id: string }) => i.id)).toEqual([kept]);
      expect(carolsList.json.items[0].page_id).toBeNull();
      expect(carolsList.text).not.toContain(src.page.id);
      // The uploader is still named (D55, to confirm).
      expect(carolsAsset.json.owner.handle).toBe(alice.handle);
      const dave = await person();
      expect((await dave.as("GET", `/api/v1/assets/${kept}`)).status).toBe(404);
      // Public, the same for anyone.
      ok(await bob.as("PATCH", `/api/v1/pages/${f.page.id}`, { visibility: "public" }));
      const anon = await a.call("GET", `/api/v1/pages/${f.page.id}/assets`);
      expect(anon.status).toBe(200);
      expect(anon.text).not.toContain(src.page.id);
      expect((await a.call("GET", `/api/v1/assets/${kept}`)).text).not.toContain(src.page.id);
      // Whoever can read the source still gets its id, in both routes.
      expect(ok(await bob.as("GET", `/api/v1/assets/${kept}`)).page_id).toBe(src.page.id);
      const bobsList = ok(await bob.as("GET", `/api/v1/pages/${f.page.id}/assets`));
      expect(bobsList.items[0].page_id).toBe(src.page.id);
      expect(ok(await alice.as("GET", "/api/v1/assets")).items[0].page_id).toBe(src.page.id);
      // The fork's live version uses it, so Alice can't delete it (D44, D55).
      const del = await alice.as("DELETE", `/api/v1/assets/${kept}`);
      expect(del.status).toBe(409);
      expect(del.json.error.details).toMatchObject({ reason: "referenced" });
    });

    it("forks a password page for whoever unlocked it, through the unlock", async () => {
      const alice = await person();
      const bob = await person();
      const src = await publish(alice, "<p>behind a password</p>");
      ok(
        await alice.as("PATCH", `/api/v1/pages/${src.page.id}`, {
          visibility: "password",
          password: "correct horse",
        }),
      );
      const locked = await fork(bob, src.page.id);
      expect(locked.status).toBe(403);
      expect(locked.json.error.details).toMatchObject({ reason: "password_required" });
      const open = ok(
        await bob.as("POST", `/api/v1/pages/${src.page.id}/unlock`, { password: "correct horse" }),
      );
      const unlocked = await a.call("POST", `/api/v1/pages/${src.page.id}/forks`, {
        cookie: `${bob.cookie}; awiki_unlock_${src.page.id}=${open.unlock_token}`,
        origin: ORIGIN,
      });
      expect(unlocked.status, unlocked.text).toBe(201);
    });

    it("shows forked_from only while the caller can read the source", async () => {
      const alice = await person();
      const bob = await person();
      const carol = await person();
      const src = await publish(alice, "<p>private source</p>");
      await grant(alice, src.page.id, bob);
      const f = ok(await fork(bob, src.page.id), 201);
      const seen = {
        page: { id: src.page.id, address: src.page.address },
        version: { id: src.version.id, number: 1 },
      };
      const from = async (p: SharingPerson | null) =>
        ok(await getPage(p, f.page.id)).page.forked_from;
      expect(await from(bob)).toEqual(seen);

      // Shared with Carol, the fork says nothing about its private source.
      await grant(bob, f.page.id, carol);
      expect(await from(carol)).toBeNull();
      const carolsView = await getPage(carol, f.page.id);
      expect(carolsView.text).not.toContain(src.page.id);
      // Public, the same for everyone who can't read the source, and in lists too.
      ok(await bob.as("PATCH", `/api/v1/pages/${f.page.id}`, { visibility: "public" }));
      expect(await from(null)).toBeNull();
      expect((await a.call("GET", `/api/v1/pages/${f.page.id}`)).text).not.toContain(src.page.id);
      const listed = ok(await carol.as("GET", `/api/v1/pages?owner=${bob.handle}`));
      expect(JSON.stringify(listed)).not.toContain(src.page.id);
      // In the reader too.
      const shell = await a.call("GET", `/p/${f.page.id}`, { cookie: carol.cookie });
      expect(shell.status).toBe(200);
      expect(shellInput(shell.text).page.forked_from).toBeNull();
      expect(shell.text).not.toContain(src.page.id);
      const own = await a.call("GET", `/p/${f.page.id}`, { cookie: bob.cookie });
      expect(shellInput(own.text).page.forked_from).toEqual(seen);

      // Bob loses the source: he keeps the fork, without its lineage.
      ok(await alice.as("DELETE", `/api/v1/pages/${src.page.id}/grants/${bob.handle}`), 204);
      expect(await from(bob)).toBeNull();
      await grant(alice, src.page.id, bob);
      expect(await from(bob)).toEqual(seen);
      // Sharing the fork changed nothing on the source.
      expect((await carol.as("GET", `/api/v1/pages/${src.page.id}`)).status).toBe(404);
      expect((await a.call("GET", `/api/v1/pages/${src.page.id}`)).status).toBe(404);

      // Deleted source: null, even for its owner, who can read only the trash.
      await fx.deletePage(alice, src.page.id);
      expect(await from(bob)).toBeNull();
      ok(await alice.as("POST", `/api/v1/pages/${src.page.id}/restore`));
      expect(await from(bob)).toEqual(seen);

      // Purged source: the fork stays, as a plain page.
      await fx.deletePage(alice, src.page.id);
      a.clock.advance(31 * DAY);
      await runCleanup({ db: a.db(), clock: a.clock });
      expect(await count("page_forks", "page_id", f.page.id)).toBe(0);
      expect(await from(bob)).toBeNull();
      expect(ok(await getPage(bob, f.page.id)).page.live.number).toBe(1);
    });
  });
}
