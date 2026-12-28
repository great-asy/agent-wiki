import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { FORKED, SOURCE, useProposals } from "./proposals-helpers.js";

// Proposing a fork's version back to its source, comparing it, accepting and
// rejecting it (#233, §7.10, D55). Permissions are proposals-access.test.ts,
// assets proposals-assets.test.ts, events and notifications
// proposals-events.test.ts and proposals-delivery.test.ts, accepting with
// `content` proposals-accept.test.ts, the withdraw's statements
// proposals-withdraw.test.ts.

for (const engine of ENGINES) {
  describe(`merge proposals on ${engine.name}`, () => {
    const fx = useProposals(engine);
    const { ok, person, publishAgain, fork, scene, proposed, propose, show, compare, content } = fx;
    const { accept, acceptNow, reject, live, proposalRow, eventsSince, expectNoFork } = fx;
    const { head: seqNow } = fx;

    it("proposes a pinned head and shows the target's editors one version and nothing else of the fork", async () => {
      const s = await scene();
      const before = await seqNow();
      const res = await propose(s.bob, s.fork, { note: "Better wording" });
      const mp = ok(res, 201);
      expect(mp).toMatchObject({
        state: "open",
        target: { id: s.target },
        fork: { id: s.fork },
        base: { id: s.targetV1, number: 1, on: "target" },
        head: { id: s.head.id, number: 2, kind: "html", title: "Plan", assets: [] },
        proposed_by: { handle: s.bob.handle },
        note: "Better wording",
        closed_by: null,
        closed_note: null,
        closed_at: null,
        result: null,
      });
      expect(mp.id).toMatch(/^mp_/);
      // Alice reviews: she sees the head, never the fork's id or address.
      const seen = ok(await show(s.alice, mp.id));
      expect(seen.fork).toBeNull();
      expect(seen.head.sha256).toBe(mp.head.sha256);
      expectNoFork(seen, s.fork);
      // One event, on the target, with ids and version refs only.
      const events = await eventsSince(before);
      expect(events.map((e) => [e.type, e.page_id, e.actor_id])).toEqual([
        ["merge_proposal.created", s.target, s.bob.id],
      ]);
      expect(JSON.parse(events[0]?.payload as string)).toEqual({
        page: s.target,
        proposal: mp.id,
        state: "open",
        head: { id: s.head.id, number: 2 },
      });
      expectNoFork(events, s.fork);
      // Nothing about access changed on either page.
      expect((await s.alice.as("GET", `/api/v1/pages/${s.fork}`)).status).toBe(404);
      expect(
        (
          await s.bob.as("POST", `/api/v1/pages/${s.target}/versions`, {
            content: "x",
            base_version: s.targetV1,
          })
        ).status,
      ).toBe(403);
    });

    it("refuses a head that adds nothing, a second open proposal, and a page with no readable source alike", async () => {
      const s = await scene();
      const none = await propose(s.bob, s.fork, { head: "1" });
      expect(none.status).toBe(400);
      expect(none.json.error.details).toMatchObject({ field: "head", reason: "no_changes" });
      const mp = ok(await propose(s.bob, s.fork), 201);
      const again = await propose(s.bob, s.fork);
      expect(again.status).toBe(409);
      expect(again.json.error.details).toEqual({
        reason: "proposal_open",
        proposal: { id: mp.id, state: "open" },
      });

      const unavailable = async (forkId: string, who = s.bob) => {
        const r = await propose(who, forkId);
        expect(r.status, r.text).toBe(409);
        return fx.errorOf(r);
      };
      // Not a fork at all.
      const plain = await fx.publish(s.bob, "<p>mine</p>");
      const notFork = await unavailable(plain.page.id);
      // A second fork whose source Bob can no longer read.
      const other = await scene();
      ok(
        await other.alice.as("DELETE", `/api/v1/pages/${other.target}/grants/${other.bob.handle}`),
        204,
      );
      const lost = await unavailable(other.fork, other.bob);
      // A third whose source was deleted.
      const third = await scene();
      await fx.deletePage(third.alice, third.target);
      const deleted = await unavailable(third.fork, third.bob);
      const norm = (e: Record<string, unknown>) => ({ ...e, message: "", next: [] });
      expect(norm(lost)).toEqual(norm(notFork));
      expect(norm(deleted)).toEqual(norm(notFork));
      expect(notFork.details).toEqual({ reason: "fork_source_unavailable" });
    });

    it("moves the head only forward, and makes the reviewer's earlier head stale", async () => {
      const p = await proposed();
      const back = await p.bob.as("PATCH", `/api/v1/merge-proposals/${p.mp}`, { head: "1" });
      expect(back.status).toBe(400);
      expect(back.json.error.details).toMatchObject({ field: "head", reason: "head_not_newer" });
      const reviewed = ok(await compare(p.alice, p.mp));
      const v3 = await publishAgain(p.bob, p.fork, `${FORKED}<p>five</p>\n`);
      const moved = ok(
        await p.bob.as("PATCH", `/api/v1/merge-proposals/${p.mp}`, { head: "3", note: "and five" }),
      );
      expect(moved.head).toMatchObject({ id: v3.version.id, number: 3 });
      expect(moved.note).toBe("and five");
      const stale = await accept(p.alice, p.mp, {
        head: reviewed.head.id,
        base_version: reviewed.live.id,
      });
      expect(stale.status).toBe(409);
      expect(stale.json.error.details).toEqual({
        reason: "stale_head",
        proposal: { id: p.mp, state: "open" },
        head: { id: v3.version.id, number: 3 },
      });
      const staleReject = await reject(p.alice, p.mp, { head: reviewed.head.id });
      expect(staleReject.json.error.details.reason).toBe("stale_head");
      // The reviewer may not move it.
      const byReviewer = await p.alice.as("PATCH", `/api/v1/merge-proposals/${p.mp}`, {
        note: "x",
      });
      expect(byReviewer.status).toBe(403);
      expect(byReviewer.json.error.details).toEqual({ need: "manage" });
    });

    it("compares: fast forward, clean, conflict and unchanged, without naming the fork", async () => {
      const p = await proposed();
      const ff = ok(await compare(p.alice, p.mp));
      expect(ff).toMatchObject({
        proposal: p.mp,
        mode: "text",
        status: "fast_forward",
        base: { id: p.targetV1, number: 1, on: "target" },
        live: { id: p.targetV1, number: 1 },
        head: { id: p.head.id, number: 2 },
        conflicts: [],
        title: { merged: "Plan", conflict: false },
      });
      expect(ff.changes).toContain("-<p>two</p>");
      expect(ff.changes).toContain("+<p>two, better</p>");
      expectNoFork(ff, p.fork);

      // The target changes elsewhere: a clean merge.
      await publishAgain(p.alice, p.target, SOURCE.replace("four", "four!"));
      const clean = ok(await compare(p.alice, p.mp));
      expect(clean.status).toBe("clean");
      expect(clean.live.number).toBe(2);
      const merged = await content(p.alice, p.mp, "?which=merged");
      expect(merged.status).toBe(200);
      expect(merged.text).toBe(FORKED.replace("four", "four!"));
      expect(merged.headers.get("X-Awiki-Live-Version")).toBe(clean.live.id);
      expect(merged.headers.get("Content-Disposition")).not.toContain(p.fork);

      // The same line on both sides: a conflict, with the three sides' lines.
      await publishAgain(
        p.alice,
        p.target,
        SOURCE.replace("two", "two, worse").replace("four", "four!"),
      );
      const conflict = ok(await compare(p.alice, p.mp));
      expect(conflict.status).toBe("conflict");
      expect(conflict.conflicts).toEqual([
        {
          base: { start: 3, lines: ["<p>two</p>"] },
          live: { start: 3, lines: ["<p>two, worse</p>"] },
          head: { start: 3, lines: ["<p>two, better</p>"] },
        },
      ]);
      const marked = await content(p.alice, p.mp, "?which=merged");
      expect(marked.text).toContain("<<<<<<< target v3");
      expect(marked.text).toContain(`>>>>>>> proposal ${p.mp} v2`);
      expect(marked.text).not.toContain(p.fork);
      const head = await content(p.alice, p.mp);
      expect(head.text).toBe(FORKED);

      // The target takes the change itself: nothing left to take.
      await publishAgain(p.alice, p.target, FORKED);
      expect(ok(await compare(p.alice, p.mp)).status).toBe("unchanged");
      const md = ok(await compare(p.alice, p.mp, "?mode=markdown"));
      expect(md.mode).toBe("markdown");
    });

    it("accepts as a publish on the target by the accepter, naming neither the fork nor the proposer", async () => {
      const p = await proposed();
      const before = await seqNow();
      const res = await acceptNow(p.alice, p.mp, { closed_note: "Thanks", note: "merged" });
      const out = ok(res, 201);
      expect(out.unchanged).toBe(false);
      expect(out.version).toMatchObject({
        number: 2,
        author: { handle: p.alice.handle },
        base: { id: p.targetV1, number: 1 },
        forced: false,
        note: "merged",
      });
      expect(out.version.sha256).toBe(p.proposal.head.sha256);
      expect(out.version.provenance).toMatchObject({
        actor_id: p.alice.id,
        via: "web",
        forced: false,
        merge_proposal: p.mp,
      });
      expectNoFork(out.version, p.fork);
      expect(JSON.stringify(out.version.provenance)).not.toContain(p.bob.id);
      expect(out.proposal).toMatchObject({
        state: "accepted",
        closed_by: { handle: p.alice.handle },
        closed_note: "Thanks",
        result: { id: out.version.id, number: 2 },
        head: { title: "Plan", sha256: p.proposal.head.sha256 },
      });
      // The target's live version is the head's body; nobody gained access.
      expect((await live(p.alice, p.target)).id).toBe(out.version.id);
      expect((await p.alice.as("GET", `/api/v1/pages/${p.fork}`)).status).toBe(404);
      // page.published without any proposal or fork id, then the proposal's update.
      const events = await eventsSince(before);
      expect(events.map((e) => [e.type, e.page_id, e.actor_id])).toEqual([
        ["page.published", p.target, p.alice.id],
        ["merge_proposal.updated", p.target, p.alice.id],
      ]);
      expect(events[0]?.payload).not.toContain(p.mp);
      expectNoFork(events, p.fork);
      expect(JSON.parse(events[1]?.payload as string)).toEqual({
        page: p.target,
        proposal: p.mp,
        state: "accepted",
        head: { id: p.head.id, number: 2 },
        result: { id: out.version.id, number: 2 },
      });
      // Closed: the head's body is served no more, to anyone.
      for (const who of [p.alice, p.bob]) {
        for (const r of [await compare(who, p.mp), await content(who, p.mp)]) {
          expect(r.status).toBe(409);
          expect(r.json.error.details).toEqual({
            reason: "proposal_state",
            proposal: { id: p.mp, state: "accepted", result: { id: out.version.id, number: 2 } },
          });
        }
      }
      // A retry without a key finds it accepted, never a second version.
      const retry = await accept(p.alice, p.mp, { head: p.head.id, base_version: p.targetV1 });
      expect(retry.status).toBe(409);
      expect(retry.json.error.details.proposal).toMatchObject({ state: "accepted" });
      expect((await live(p.alice, p.target)).number).toBe(2);
    });

    it("replays an accept with the same Idempotency-Key", async () => {
      const p = await proposed();
      const body = { head: p.head.id, base_version: p.targetV1 };
      const key = { "Idempotency-Key": "accept-1" };
      const first = await accept(p.alice, p.mp, body, key);
      expect(first.status, first.text).toBe(201);
      const again = await accept(p.alice, p.mp, body, key);
      expect(again.status).toBe(201);
      expect(again.headers.get("Idempotent-Replayed")).toBe("true");
      expect(again.json).toEqual(first.json);
      expect((await live(p.alice, p.target)).number).toBe(2);
      // The other writes replay too.
      const q = await proposed();
      const k = { "Idempotency-Key": "reject-1" };
      const r1 = await reject(q.alice, q.mp, { head: q.head.id }, k);
      const r2 = await reject(q.alice, q.mp, { head: q.head.id }, k);
      expect([r1.status, r2.status]).toEqual([200, 200]);
      expect(r2.headers.get("Idempotent-Replayed")).toBe("true");
      const s = await scene();
      const c1 = await propose(s.bob, s.fork, {}, { "Idempotency-Key": "create-1" });
      const c2 = await propose(s.bob, s.fork, {}, { "Idempotency-Key": "create-1" });
      expect([c1.status, c2.status]).toEqual([201, 201]);
      expect(c2.headers.get("Idempotent-Replayed")).toBe("true");
      expect(c2.json.id).toBe(c1.json.id);
      const p1 = await s.bob.as(
        "PATCH",
        `/api/v1/merge-proposals/${c1.json.id}`,
        { note: "n" },
        {
          "Idempotency-Key": "patch-1",
        },
      );
      const p2 = await s.bob.as(
        "PATCH",
        `/api/v1/merge-proposals/${c1.json.id}`,
        { note: "n" },
        {
          "Idempotency-Key": "patch-1",
        },
      );
      expect([p1.status, p2.status]).toEqual([200, 200]);
      expect(p2.headers.get("Idempotent-Replayed")).toBe("true");
    });

    it("refuses a stale base, a conflict and a merge it can't publish, writing nothing", async () => {
      const p = await proposed();
      const reviewed = ok(await compare(p.alice, p.mp));
      await publishAgain(p.alice, p.target, SOURCE.replace("four", "four!"));
      const stale = await accept(p.alice, p.mp, {
        head: reviewed.head.id,
        base_version: reviewed.live.id,
      });
      expect(stale.status).toBe(409);
      expect(stale.json.error.details).toMatchObject({
        reason: "stale_base",
        base: { id: p.targetV1, number: 1 },
        live: { number: 2 },
      });
      // Clean against the new live version.
      const clean = ok(await acceptNow(p.alice, p.mp), 201);
      expect(clean.version.number).toBe(3);
      const merged = await p.alice.as("GET", `/api/v1/pages/${p.target}/content`);
      expect(merged.text).toBe(FORKED.replace("four", "four!"));

      const q = await proposed();
      const before = ok(await compare(q.alice, q.mp));
      await publishAgain(q.alice, q.target, SOURCE.replace("two", "two, worse"));
      // A stale base is answered before merging: the reviewer compares again, not resolves.
      const staleFirst = await accept(q.alice, q.mp, {
        head: before.head.id,
        base_version: before.live.id,
      });
      expect(staleFirst.json.error.details.reason).toBe("stale_base");
      const conflict = await acceptNow(q.alice, q.mp);
      expect(conflict.status).toBe(409);
      expect(conflict.json.error.details).toMatchObject({
        reason: "merge_conflict",
        proposal: { id: q.mp, state: "open" },
        conflicts: 1,
        live: { number: 2 },
        field: "body",
      });
      expect(conflict.text).not.toContain("worse");
      const liveNow = await live(q.alice, q.target);
      expect(liveNow.number).toBe(2);
      // As in the spec's example: pull the merge, then accept the resolved file.
      expect(conflict.json.error.next).toEqual([
        `awiki proposal pull ${q.mp} --merged --out merged.html`,
        `awiki proposal accept ${q.mp} --head ${q.head.id} --base ${liveNow.id} --file merged.html`,
      ]);
      expect((await proposalRow(q.mp))?.state).toBe("open");
    });

    it("merges the title as a one-line field", async () => {
      const p = await proposed({ forked: FORKED });
      await p.bob.as("POST", `/api/v1/pages/${p.fork}/versions`, {
        content: FORKED,
        title: "Plan B",
        base_version: p.head.id,
      });
      ok(await p.bob.as("PATCH", `/api/v1/merge-proposals/${p.mp}`, { head: "3" }));
      await publishAgain(p.alice, p.target, SOURCE, { title: "Plan A" });
      const cmp = ok(await compare(p.alice, p.mp));
      expect(cmp.title).toEqual({ merged: null, conflict: true });
      expect(cmp.status).toBe("conflict");
      const refused = await acceptNow(p.alice, p.mp);
      expect(refused.json.error.details).toMatchObject({
        reason: "merge_conflict",
        field: "title",
      });
      const out = ok(await acceptNow(p.alice, p.mp, { title: "Plan AB" }), 201);
      expect(out.version.title).toBe("Plan AB");
    });

    it("accepts an unchanged head without a version, with the live one as result", async () => {
      const p = await proposed();
      const target = await publishAgain(p.alice, p.target, FORKED);
      const res = await acceptNow(p.alice, p.mp);
      const out = ok(res, 200);
      expect(out.unchanged).toBe(true);
      expect(out.version.id).toBe(target.version.id);
      expect(out.proposal.result).toEqual({ id: target.version.id, number: 2 });
      expect((await live(p.alice, p.target)).number).toBe(2);
    });

    it("rejects: final, with only the metadata left", async () => {
      const p = await proposed();
      const out = ok(await reject(p.alice, p.mp, { head: p.head.id, note: "Not now" }));
      expect(out).toMatchObject({
        state: "rejected",
        closed_by: { handle: p.alice.handle },
        closed_note: "Not now",
        note: "Better wording",
        result: null,
        head: {
          id: p.head.id,
          number: 2,
          kind: "html",
          title: null,
          sha256: null,
          size: null,
          assets: null,
        },
      });
      for (const r of [await compare(p.alice, p.mp), await content(p.bob, p.mp)]) {
        expect(r.status).toBe(409);
        expect(r.json.error.details.proposal).toEqual({ id: p.mp, state: "rejected" });
      }
      const again = await reject(p.alice, p.mp, { head: p.head.id });
      expect(again.json.error.details.reason).toBe("proposal_state");
      // The fork's managers may propose again.
      ok(await propose(p.bob, p.fork), 201);
    });

    it("bases the fork's next proposal on the head it last had accepted", async () => {
      const p = await proposed();
      ok(await acceptNow(p.alice, p.mp), 201);
      const next = await publishAgain(p.bob, p.fork, `${FORKED}<p>five</p>\n`);
      const mp2 = ok(await propose(p.bob, p.fork), 201);
      expect(mp2.base).toEqual({ id: p.head.id, number: 2, on: "fork" });
      const cmp = ok(await compare(p.alice, mp2.id));
      expect(cmp.status).toBe("fast_forward");
      expect(cmp.head.id).toBe(next.version.id);
      expect(cmp.changes).toContain("+<p>five</p>");
      expect(cmp.changes).not.toContain("-<p>two</p>");
    });

    it("lists proposals to a page for its editors and from a fork for its managers", async () => {
      const p = await proposed();
      const carol = await person();
      await fx.grant(p.alice, p.target, carol);
      const asTarget = ok(await p.alice.as("GET", `/api/v1/pages/${p.target}/merge-proposals`));
      expect(asTarget.items.map((i: { id: string }) => i.id)).toEqual([p.mp]);
      expect(asTarget.next_cursor).toBeNull();
      expectNoFork(asTarget, p.fork);
      const asFork = ok(await p.bob.as("GET", `/api/v1/pages/${p.fork}/merge-proposals?as=fork`));
      expect(asFork.items.map((i: { id: string }) => i.id)).toEqual([p.mp]);
      // A reader of the target who can't edit it: 403 need edit.
      const reader = await carol.as("GET", `/api/v1/pages/${p.target}/merge-proposals`);
      expect(reader.status).toBe(403);
      expect(reader.json.error.details).toEqual({ need: "edit" });
      const outsider = await person();
      expect((await outsider.as("GET", `/api/v1/pages/${p.target}/merge-proposals`)).status).toBe(
        404,
      );
      // State filter and paging.
      ok(await reject(p.alice, p.mp, { head: p.head.id }));
      const mp2 = ok(await propose(p.bob, p.fork), 201);
      const open = ok(
        await p.alice.as("GET", `/api/v1/pages/${p.target}/merge-proposals?state=open`),
      );
      expect(open.items.map((i: { id: string }) => i.id)).toEqual([mp2.id]);
      const page1 = ok(
        await p.alice.as("GET", `/api/v1/pages/${p.target}/merge-proposals?limit=1`),
      );
      expect(page1.items).toHaveLength(1);
      const page2 = ok(
        await p.alice.as(
          "GET",
          `/api/v1/pages/${p.target}/merge-proposals?limit=1&cursor=${page1.next_cursor}`,
        ),
      );
      expect([...page1.items, ...page2.items].map((i: { id: string }) => i.id).sort()).toEqual(
        [p.mp, mp2.id].sort(),
      );
      // Losing the source: the fork's list is empty, as for a page that isn't a fork.
      ok(await p.alice.as("DELETE", `/api/v1/pages/${p.target}/grants/${p.bob.handle}`), 204);
      const lost = ok(await p.bob.as("GET", `/api/v1/pages/${p.fork}/merge-proposals?as=fork`));
      expect(lost.items).toEqual([]);
      void fork;
    });
  });
}
