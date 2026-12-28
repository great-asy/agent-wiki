import { type ConflictPick, resolveMerge, splitMerge } from "@awiki/core";
import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { useProposals } from "./proposals-helpers.js";
import type { SharingPerson } from "./sharing-helpers.js";

// Resolving a three-way conflict region by region and publishing it (#234,
// §7.10, D55): the reader's path, run against the real server. `compare`'s
// conflict regions and `content?which=merged` must describe the same merge so
// a reviewer can resolve it without the bodies; the resolution is accepted
// with `content`, onto exactly the live version and head that were compared.

const SOURCE = "<h1>Plan</h1>\n<p>one</p>\n<p>two</p>\n<p>three</p>\n<p>four</p>\n";
const FORKED = "<h1>Plan</h1>\n<p>one, fork</p>\n<p>two</p>\n<p>three, fork</p>\n<p>four</p>\n";
const TARGET = "<h1>Plan</h1>\n<p>one, target</p>\n<p>two</p>\n<p>three, target</p>\n<p>four</p>\n";

for (const engine of ENGINES) {
  describe(`resolving a conflicting proposal on ${engine.name}`, () => {
    const fx = useProposals(engine);
    const { ok, proposed, propose, accept, compare, content, live, publishAgain, person, grant } =
      fx;

    /** Bob's proposal of FORKED, with Alice's target at TARGET: two conflict regions. */
    async function conflicting(o: { forkTitle?: string; targetTitle?: string } = {}) {
      const p = await proposed({ source: SOURCE, forked: FORKED });
      if (o.forkTitle) {
        await publishAgain(p.bob, p.fork, FORKED, { title: o.forkTitle });
        ok(await fx.show(p.bob, p.mp));
        const moved = await p.bob.as("PATCH", `/api/v1/merge-proposals/${p.mp}`, {
          head: (await live(p.bob, p.fork)).id,
        });
        ok(moved);
      }
      await publishAgain(p.alice, p.target, TARGET, o.targetTitle ? { title: o.targetTitle } : {});
      return p;
    }

    /** The reader's resolution: compare, the merge, split into regions, picks. */
    async function resolve(p: SharingPerson, mp: string, picks: ConflictPick[]) {
      const cmp = ok(await compare(p, mp));
      const merged = await content(p, mp, "?which=merged");
      expect(merged.status).toBe(200);
      expect(merged.headers.get("X-Awiki-Version")).toBe(cmp.head.id);
      expect(merged.headers.get("X-Awiki-Live-Version")).toBe(cmp.live.id);
      const parts = splitMerge(
        merged.text,
        cmp.conflicts.map((r: Record<string, { lines: string[] }>) => ({
          ours: r.live?.lines ?? [],
          base: r.base?.lines ?? [],
          theirs: r.head?.lines ?? [],
        })),
      );
      expect(parts).not.toBeNull();
      return { cmp, body: resolveMerge(parts ?? [], picks) as string };
    }

    it("finds compare's regions in the merge and publishes the picks, naming neither the fork nor the proposer", async () => {
      const p = await conflicting();
      const { cmp, body } = await resolve(p.alice, p.mp, ["theirs", "ours"]);
      expect(cmp.status).toBe("conflict");
      expect(cmp.conflicts).toHaveLength(2);
      expect(body).toBe(
        "<h1>Plan</h1>\n<p>one, fork</p>\n<p>two</p>\n<p>three, target</p>\n<p>four</p>\n",
      );
      const seq = Number(
        (
          await fx.a
            .db()
            .kysely.selectFrom("events")
            .select((e) => e.fn.max("seq").as("seq"))
            .executeTakeFirst()
        )?.seq ?? 0,
      );

      const out = ok(
        await accept(p.alice, p.mp, {
          head: cmp.head.id,
          base_version: cmp.live.id,
          content: body,
        }),
        201,
      );
      expect(out.version).toMatchObject({
        number: 3,
        author: { handle: p.alice.handle },
        base: { id: cmp.live.id },
        forced: false,
      });
      expect(out.version.provenance).toMatchObject({ merge_proposal: p.mp, forced: false });
      expect(JSON.stringify(out.version)).not.toContain(p.bob.handle);
      fx.expectNoFork(out.version, p.fork);
      expect((await p.alice.as("GET", `/api/v1/pages/${p.target}/content`)).text).toBe(body);

      // Events: the target's ordinary publish and the proposal's update, ids only.
      const events = await fx.eventsSince(seq);
      expect(events.map((e) => e.type)).toEqual(["page.published", "merge_proposal.updated"]);
      fx.expectNoFork(events, p.fork);
      expect(JSON.stringify(events[0])).not.toContain(p.mp);
      expect(JSON.stringify(events)).not.toContain("one, fork");

      // A reader of the target who can't see the proposal learns nothing of it.
      const carol = await person();
      await grant(p.alice, p.target, carol);
      expect((await fx.show(carol, p.mp)).status).toBe(404);
      fx.expectNoFork(ok(await carol.as("GET", `/api/v1/pages/${p.target}/versions`)), p.fork);
    });

    it("keeps the reviewer's resolution when the same fork proposes again", async () => {
      const p = await conflicting();
      const { cmp, body } = await resolve(p.alice, p.mp, ["ours", "theirs"]);
      ok(
        await accept(p.alice, p.mp, {
          head: cmp.head.id,
          base_version: cmp.live.id,
          content: body,
        }),
        201,
      );
      // The fork goes on from its accepted head and changes something else.
      await publishAgain(p.bob, p.fork, `${FORKED}<p>five</p>\n`);
      const mp2 = ok(await propose(p.bob, p.fork), 201);
      expect(mp2.base).toMatchObject({ id: cmp.head.id, on: "fork" });
      const next = ok(await compare(p.alice, mp2.id));
      // Merge base = the accepted head, not the resolved version: "one, target"
      // (the reviewer's pick) is not undone, and nothing conflicts.
      expect(next.status).toBe("clean");
      ok(await accept(p.alice, mp2.id, { head: next.head.id, base_version: next.live.id }), 201);
      expect((await p.alice.as("GET", `/api/v1/pages/${p.target}/content`)).text).toBe(
        `${body}<p>five</p>\n`,
      );
    });

    it("refuses a resolution made on a live version or head that moved since, writing nothing", async () => {
      const p = await conflicting();
      const { cmp, body } = await resolve(p.alice, p.mp, ["theirs", "theirs"]);
      // The target moves after the reviewer compared.
      const moved = await publishAgain(p.alice, p.target, `${TARGET}<p>later</p>\n`);
      const stale = await accept(p.alice, p.mp, {
        head: cmp.head.id,
        base_version: cmp.live.id,
        content: body,
      });
      expect(stale.status).toBe(409);
      expect(stale.json.error.details).toMatchObject({
        reason: "stale_base",
        live: { id: moved.version.id },
      });
      expect((await live(p.alice, p.target)).id).toBe(moved.version.id);
      expect(ok(await fx.show(p.alice, p.mp)).state).toBe("open");

      // The head moves after the reviewer compared again.
      const again = await resolve(p.alice, p.mp, ["theirs", "theirs"]);
      await publishAgain(p.bob, p.fork, `${FORKED}<p>more</p>\n`);
      ok(
        await p.bob.as("PATCH", `/api/v1/merge-proposals/${p.mp}`, {
          head: (await live(p.bob, p.fork)).id,
        }),
      );
      const staleHead = await accept(p.alice, p.mp, {
        head: again.cmp.head.id,
        base_version: again.cmp.live.id,
        content: again.body,
      });
      expect(staleHead.json.error.details.reason).toBe("stale_head");
      fx.expectNoFork(staleHead.json, p.fork);
      expect((await live(p.alice, p.target)).id).toBe(moved.version.id);
    });

    it("lets one of two concurrent resolutions win, and only one version is made", async () => {
      const p = await conflicting();
      const dave = await person();
      await grant(p.alice, p.target, dave, "edit");
      const [x, y] = await Promise.all([
        // Two different resolutions, neither the live body (that would be `unchanged`).
        resolve(p.alice, p.mp, ["ours", "theirs"]),
        resolve(dave, p.mp, ["theirs", "ours"]),
      ]);
      const before = (await live(p.alice, p.target)).number;
      const answers = await Promise.all([
        accept(p.alice, p.mp, {
          head: x.cmp.head.id,
          base_version: x.cmp.live.id,
          content: x.body,
        }),
        accept(dave, p.mp, { head: y.cmp.head.id, base_version: y.cmp.live.id, content: y.body }),
      ]);
      const statuses = answers.map((r) => r.status).sort();
      expect(statuses).toEqual([201, 409]);
      const lost = answers.find((r) => r.status === 409);
      expect(["proposal_state", "stale_base"]).toContain(lost?.json.error.details.reason);
      const won = answers.find((r) => r.status === 201);
      const now = await live(p.alice, p.target);
      expect(now.number).toBe(before + 1);
      expect(now.id).toBe(won?.json.version.id);
    });

    it("needs a title when both sides changed it, besides the resolved body", async () => {
      const p = await conflicting({ forkTitle: "Plan (fork)", targetTitle: "Plan (target)" });
      const { cmp, body } = await resolve(p.alice, p.mp, ["theirs", "theirs"]);
      expect(cmp.title).toEqual({ merged: null, conflict: true });
      const noTitle = await accept(p.alice, p.mp, {
        head: cmp.head.id,
        base_version: cmp.live.id,
        content: body,
      });
      expect(noTitle.json.error.details).toMatchObject({
        reason: "merge_conflict",
        field: "title",
      });
      // The head's title, and the fork's id, aren't in the error.
      expect(JSON.stringify(noTitle.json)).not.toContain("Plan (fork)");
      fx.expectNoFork(noTitle.json, p.fork);
      const out = ok(
        await accept(p.alice, p.mp, {
          head: cmp.head.id,
          base_version: cmp.live.id,
          content: body,
          title: "Plan, merged",
        }),
        201,
      );
      expect(out.version.title).toBe("Plan, merged");
    });
  });
}
