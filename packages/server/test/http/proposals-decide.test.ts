import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { FORKED, SOURCE, useProposals } from "./proposals-helpers.js";

// Deciding a merge proposal (#233, §7.10, D55): accepting it as a publish on
// the target, replays, stale bases and conflicts, the title as a one-line
// field, an unchanged head, rejecting, and the next proposal's base.
// Proposing and comparing are proposals.test.ts; accepting with `content` is
// proposals-accept.test.ts.

for (const engine of ENGINES) {
  describe(`deciding merge proposals on ${engine.name}`, () => {
    const fx = useProposals(engine);
    const { ok, publishAgain, scene, proposed, propose, compare, content } = fx;
    const { accept, acceptNow, reject, live, proposalRow, eventsSince, expectNoFork } = fx;
    const { head: seqNow } = fx;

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
  });
}
