import { newId } from "@awiki/core";
import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { useProposals } from "./proposals-helpers.js";

// A proposal carries exactly the assets its head shows, and nothing else of
// the fork (D55, "Assets in a proposal").

const img = (id: string) => `<img src="/assets/${id}">`;

for (const engine of ENGINES) {
  describe(`what a proposal's assets reach on ${engine.name}`, () => {
    const fx = useProposals(engine);
    const { ok, person, publish, publishAgain, grant, fork, propose, show, acceptNow, reject } = fx;
    const { upload, live } = fx;

    const assetVia = (p: Parameters<typeof show>[0], mp: string, asset: string) =>
      p.as("GET", `/api/v1/merge-proposals/${mp}/assets/${asset}`);

    /** Alice's source shows A; Bob's fork has versions showing B, D and E; the head (v3) shows A, B and E. */
    async function illustrated() {
      const alice = await person();
      const bob = await person();
      const A = await upload(alice);
      const src = await publish(alice, `<h1>Plan</h1>\n${img(A)}\n<p>one</p>\n`);
      await grant(alice, src.page.id, bob);
      const f = ok(await fork(bob, src.page.id), 201);
      const [B, D, E, C] = [
        await upload(bob),
        await upload(bob),
        await upload(bob),
        await upload(bob),
      ];
      await publishAgain(bob, f.page.id, `<h1>Plan</h1>\n${img(A)}\n<p>one</p>\n${img(D)}\n`);
      const v3 = await publishAgain(
        bob,
        f.page.id,
        `<h1>Plan</h1>\n${img(A)}\n<p>one</p>\n${img(B)}\n${img(E)}\n`,
      );
      // The live version drops E, so E may be deleted; v3 stays the head.
      await publishAgain(
        bob,
        f.page.id,
        `<h1>Plan</h1>\n${img(A)}\n<p>one</p>\n${img(B)}\n<p>more</p>\n`,
      );
      const mp = ok(await propose(bob, f.page.id, { head: "3" }), 201);
      return {
        alice,
        bob,
        src: src.page.id,
        fork: f.page.id,
        mp: mp.id as string,
        mpJson: mp,
        A,
        B,
        C,
        D,
        E,
        v3,
      };
    }

    it("lists and serves the head's assets only, to those who see the proposal", async () => {
      const s = await illustrated();
      expect(s.mpJson.head.assets).toEqual([s.A, s.B, s.E].sort());
      expect((await s.alice.as("GET", `/api/v1/assets/${s.B}`)).status).toBe(404);
      const b = await assetVia(s.alice, s.mp, s.B);
      expect(b.status).toBe(200);
      expect(b.headers.get("Content-Type")).toBe("image/png");
      expect(b.headers.get("Content-Disposition")).not.toContain(s.fork);
      // Another version's asset, one the fork never showed, and an unknown id: all 404.
      for (const other of [s.D, s.C, newId("asset")]) {
        const r = await assetVia(s.alice, s.mp, other);
        expect(r.status, other).toBe(404);
      }
      // Deleted since (no live version shows it): no longer listed or served.
      expect((await s.bob.as("DELETE", `/api/v1/assets/${s.E}`)).status).toBe(204);
      expect(ok(await show(s.alice, s.mp)).head.assets).toEqual([s.A, s.B].sort());
      expect((await assetVia(s.alice, s.mp, s.E)).status).toBe(404);
      // Nobody else gets them through the proposal; the asset routes still follow D44.
      const outsider = await person();
      expect((await assetVia(outsider, s.mp, s.B)).status).toBe(404);
      expect((await s.alice.as("GET", `/api/v1/assets/${s.B}/content`)).status).toBe(404);
    });

    it("lets an accepted version show the head's assets its body names, and then serves only those", async () => {
      const s = await illustrated();
      const carol = await person();
      await grant(s.alice, s.src, carol);
      // The target drops A's line: the merge keeps B and E but not A.
      await publishAgain(s.alice, s.src, "<h1>Plan</h1>\n<p>one</p>\n");
      expect((await s.bob.as("DELETE", `/api/v1/assets/${s.E}`)).status).toBe(204);
      const out = ok(await acceptNow(s.alice, s.mp), 201);
      expect(out.missing_assets).toEqual([s.E]);
      const shown = await fx
        .db()
        .selectFrom("version_assets")
        .select("asset_id")
        .where("version_id", "=", out.version.id)
        .orderBy("asset_id")
        .execute();
      expect(shown.map((r) => r.asset_id)).toEqual([s.B]);
      // The target's readers see B through the target's version, as any reused asset.
      for (const who of [s.alice, carol]) {
        const r = await who.as("GET", `/api/v1/assets/${s.B}/content`);
        expect(r.status, r.text).toBe(200);
        expect(JSON.stringify((await who.as("GET", `/api/v1/assets/${s.B}`)).json)).not.toContain(
          s.fork,
        );
      }
      // Accepted: head.assets and the route keep only what the result shows.
      const after = ok(await show(s.alice, s.mp));
      expect(after.head.assets).toEqual([s.B]);
      expect((await assetVia(s.alice, s.mp, s.B)).status).toBe(200);
      expect((await assetVia(s.alice, s.mp, s.A)).status).toBe(404);
      // Nothing was copied or moved: B is still Bob's, on the fork.
      const row = await fx
        .db()
        .selectFrom("assets")
        .selectAll()
        .where("id", "=", s.B)
        .executeTakeFirst();
      expect(row).toMatchObject({ owner_id: s.bob.id, page_id: s.fork });
      expect((await live(s.alice, s.src)).id).toBe(out.version.id);
    });

    it("carries the new head's assets once the head moves, and no longer the old head's", async () => {
      const s = await illustrated();
      expect((await assetVia(s.alice, s.mp, s.E)).status).toBe(200);
      // v4 shows A and B; E was only on the old head (v3).
      const moved = ok(await s.bob.as("PATCH", `/api/v1/merge-proposals/${s.mp}`, { head: "4" }));
      expect(moved.head).toMatchObject({ number: 4, assets: [s.A, s.B].sort() });
      const gone = await assetVia(s.alice, s.mp, s.E);
      expect(gone.status).toBe(404);
      expect(gone.json.error.code).toBe("not_found");
      for (const kept of [s.A, s.B]) expect((await assetVia(s.alice, s.mp, kept)).status).toBe(200);
      expect((await assetVia(s.alice, s.mp, s.D)).status).toBe(404);
    });

    it("serves no asset once rejected or withdrawn", async () => {
      const s = await illustrated();
      ok(await reject(s.alice, s.mp, { head: s.v3.version.id }));
      const r = await assetVia(s.alice, s.mp, s.B);
      expect(r.status).toBe(409);
      expect(r.json.error.details).toEqual({
        reason: "proposal_state",
        proposal: { id: s.mp, state: "rejected" },
      });
      expect(ok(await show(s.alice, s.mp)).head.assets).toBeNull();
      const t = await illustrated();
      ok(await fx.withdraw(t.bob, t.mp));
      expect((await assetVia(t.alice, t.mp, t.B)).status).toBe(409);
    });
  });
}
