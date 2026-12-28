import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { FORKED, SOURCE, useProposals } from "./proposals-helpers.js";
import type { SharingPerson } from "./sharing-helpers.js";

// Who is told about a proposal (D55 › Events, Notifications, amending D37 and
// D40), and a withdrawal by deleting the fork, which looks like one by hand
// except in the audit trail.

for (const engine of ENGINES) {
  describe(`merge proposal events and notifications on ${engine.name}`, () => {
    const fx = useProposals(engine);
    const { a, ok, person, publish, publishAgain, grant, fork, propose, show, reject, withdraw } =
      fx;
    const { poll, team, eventsSince, proposalRow, expectNoFork, head: seqNow } = fx;

    const types = async (p: SharingPerson, path: string) =>
      (await poll(p, path)).items
        .filter((e) => e.type.startsWith("merge_proposal."))
        .map((e) => e.type);

    it("delivers merge_proposal.* only to those who may see the proposal, and to the fork's managers", async () => {
      const after = await seqNow();
      const p = await fx.proposed();
      const reader = await person();
      const editor = await person();
      await grant(p.alice, p.target, reader);
      await grant(p.alice, p.target, editor, "edit");
      for (const who of [reader, editor])
        ok(await who.as("PUT", `/api/v1/pages/${p.target}/subscription`));
      ok(await reject(p.alice, p.mp, { head: p.head.id }));
      const stream = `/api/v1/pages/${p.target}/events?after=${after}`;
      expect(await types(p.alice, stream)).toEqual([
        "merge_proposal.created",
        "merge_proposal.updated",
      ]);
      expect(await types(editor, stream)).toEqual([
        "merge_proposal.created",
        "merge_proposal.updated",
      ]);
      expect(await types(reader, stream)).toEqual([]);
      // `GET /events`: the target's owner and followers who may see it, and the fork's
      // managers (D55 amends D37), never what they caused themselves.
      const mine = `/api/v1/events?after=${after}`;
      expect(await types(p.alice, mine)).toEqual(["merge_proposal.created"]);
      expect(await types(editor, mine)).toEqual([
        "merge_proposal.created",
        "merge_proposal.updated",
      ]);
      expect(await types(reader, mine)).toEqual([]);
      expect(await types(p.bob, mine)).toEqual(["merge_proposal.updated"]);
      const all = (await poll(p.bob, mine)).items.filter((e) =>
        e.type.startsWith("merge_proposal."),
      );
      expect(all[0]?.data).toEqual({
        page: p.target,
        proposal: p.mp,
        state: "rejected",
        head: { id: p.head.id, number: 2 },
      });
      expectNoFork((await poll(p.alice, stream)).items, p.fork);
      // `?types=merge_proposal.*` picks the group.
      const only = await poll(p.alice, `${stream}&types=merge_proposal.*`);
      expect(only.items.map((e) => e.type)).toEqual([
        "merge_proposal.created",
        "merge_proposal.updated",
      ]);
      // A fork manager who lost the target stops getting them.
      ok(await p.alice.as("DELETE", `/api/v1/pages/${p.target}/grants/${p.bob.handle}`), 204);
      expect(await types(p.bob, mine)).toEqual([]);
    });

    it("notifies the target's reviewers of a proposal and the proposer of the decision", async () => {
      const p = await fx.proposed();
      const reader = await person();
      const editor = await person();
      await grant(p.alice, p.target, reader);
      await grant(p.alice, p.target, editor, "edit");
      a.clock.advance(1000);
      for (const who of [reader, editor])
        ok(await who.as("PUT", `/api/v1/pages/${p.target}/subscription`));
      a.clock.advance(1000);
      // Followers who joined after it was made aren't told about it; a new one is.
      ok(await reject(p.alice, p.mp, { head: p.head.id, note: "Not this quarter" }));
      const mp2 = ok(await propose(p.bob, p.fork, { note: "Second try" }), 201);
      const kinds = async (who: SharingPerson) =>
        ok(await who.as("GET", "/api/v1/notifications")).items.filter((n: { kind: string }) =>
          n.kind.startsWith("merge_proposal"),
        );
      const forAlice = await kinds(p.alice);
      expect(
        forAlice.map((n: { kind: string; proposal: unknown }) => [n.kind, n.proposal]),
      ).toEqual([
        ["merge_proposal", { id: mp2.id, state: "open" }],
        ["merge_proposal", { id: p.mp, state: "rejected" }],
      ]);
      expect(forAlice[0]).toMatchObject({
        page: { id: p.target },
        excerpt: "Second try",
        actor: { handle: p.bob.handle },
      });
      expectNoFork(forAlice, p.fork);
      expect((await kinds(editor)).map((n: { kind: string }) => n.kind)).toEqual([
        "merge_proposal",
      ]);
      expect(await kinds(reader)).toEqual([]);
      const forBob = await kinds(p.bob);
      expect(forBob).toHaveLength(1);
      expect(forBob[0]).toMatchObject({
        kind: "merge_proposal_result",
        excerpt: "Not this quarter",
        proposal: { id: p.mp, state: "rejected" },
        actor: { handle: p.alice.handle },
      });
      // Losing the target hides them.
      ok(await p.alice.as("DELETE", `/api/v1/pages/${p.target}/grants/${p.bob.handle}`), 204);
      expect(await kinds(p.bob)).toEqual([]);
    });

    it("withdraws on the fork's deletion as its owner, keeping the real deleter only in the outbox", async () => {
      const alice = await person();
      const bob = await person();
      const sam = await person();
      const src = await publish(alice, SOURCE);
      await grant(alice, src.page.id, bob);
      const space = await team(sam, [[bob, "editor"]]);
      const f = ok(await fork(bob, src.page.id, { space }), 201);
      await publishAgain(bob, f.page.id, FORKED);
      const mp = ok(await propose(bob, f.page.id), 201);
      // A space admin, not the fork's owner, deletes it.
      const before = await seqNow();
      await fx.deletePage(sam, f.page.id);
      const row = await proposalRow(mp.id);
      expect(row).toMatchObject({ state: "withdrawn", closed_by: bob.id, closed_note: null });
      const events = await eventsSince(before);
      expect(events.map((e) => [e.type, e.page_id, e.actor_id])).toEqual([
        ["page.deleted", f.page.id, sam.id],
        ["merge_proposal.updated", src.page.id, bob.id],
      ]);
      expect(JSON.parse(events[1]?.payload as string)).toMatchObject({ audit_actor: sam.id });
      // Never serialized: not on the page stream, `GET /events`, or the proposal.
      const stream = await poll(alice, `/api/v1/pages/${src.page.id}/events?after=${before}`);
      expect(stream.items.map((e) => e.type)).toEqual(["merge_proposal.updated"]);
      expect(stream.items[0]?.actor).toBe(bob.id);
      expect(stream.items[0]?.data).toEqual({
        page: src.page.id,
        proposal: mp.id,
        state: "withdrawn",
        head: mp.head ? { id: mp.head.id, number: mp.head.number } : null,
      });
      const mine = await poll(alice, `/api/v1/events?after=${before}`);
      expect(JSON.stringify(mine)).not.toContain(sam.id);
      expect(JSON.stringify(stream)).not.toContain(sam.id);
      const seen = ok(await show(alice, mp.id));
      expect(JSON.stringify(seen)).not.toContain(sam.id);
      expect(seen).toMatchObject({
        state: "withdrawn",
        closed_by: { handle: bob.handle },
        closed_note: null,
      });

      // It reads exactly like a withdrawal by the owner with no note.
      const q = await fx.proposed();
      ok(await withdraw(q.bob, q.mp));
      const byHand = ok(await show(q.alice, q.mp));
      const keys = (o: Record<string, unknown>) => Object.keys(o).sort();
      expect(keys(byHand)).toEqual(keys(seen));
      expect([byHand.closed_note, byHand.fork, byHand.head.title]).toEqual([
        seen.closed_note,
        seen.fork,
        seen.head.title,
      ]);
      // Restoring the fork doesn't reopen it.
      ok(await bob.as("POST", `/api/v1/pages/${f.page.id}/restore`));
      expect((await proposalRow(mp.id))?.state).toBe("withdrawn");
      void a;
    });
  });
}
