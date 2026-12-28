import { newId } from "@awiki/core";
import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { useProposals } from "./proposals-helpers.js";
import type { SharingPerson } from "./sharing-helpers.js";

// Who sees, changes and decides a merge proposal (§12.11, D55): the matrix of
// `proposalViewDenial`, `proposalUpdateDenial`, `proposalDecideDenial` and
// `withdrawOutcome`, through the real routes.

type Res = { status: number; text: string; headers: Headers };

/** A response as a caller could compare two of them: status, body and headers but the request id. */
const shape = (r: Res) => ({
  status: r.status,
  text: r.text,
  headers: [...r.headers.entries()].filter(([k]) => k !== "x-request-id").sort(),
});

for (const engine of ENGINES) {
  describe(`who sees and decides merge proposals on ${engine.name}`, () => {
    const fx = useProposals(engine);
    const { a, ok, person, grant, proposed, show, compare, content, reject, withdraw } = fx;
    const { acceptNow, proposalRow } = fx;

    const sees = async (p: SharingPerson, id: string) => (await show(p, id)).status;

    it("shows it to the target's editors and the fork's managers, not to the target's readers", async () => {
      const p = await proposed();
      const editor = await person();
      const reader = await person();
      const outsider = await person();
      const admin = await person("admin");
      await grant(p.alice, p.target, editor, "edit");
      await grant(p.alice, p.target, reader, "read");
      expect(await sees(p.alice, p.mp)).toBe(200);
      expect(await sees(editor, p.mp)).toBe(200);
      expect(await sees(p.bob, p.mp)).toBe(200);
      expect(await sees(admin, p.mp)).toBe(200);
      for (const who of [reader, outsider]) {
        for (const r of [
          await show(who, p.mp),
          await compare(who, p.mp),
          await content(who, p.mp),
          await who.as("GET", `/api/v1/merge-proposals/${p.mp}/assets/${newId("asset")}`),
          await reject(who, p.mp, { head: p.head.id }),
          await who.as("PATCH", `/api/v1/merge-proposals/${p.mp}`, { note: "x" }),
        ]) {
          expect(r.status, r.text).toBe(404);
          expect(r.json.error.code).toBe("not_found");
        }
      }
      // An id never used looks exactly the same.
      const unknown = await show(reader, newId("merge_proposal"));
      expect(fx.errorOf(unknown).code).toBe("not_found");
      expect((await a.call("GET", `/api/v1/merge-proposals/${p.mp}`)).status).toBe(404);
      // An editor may decide; the fork's manager who can't edit the target may not.
      const byBob = await reject(p.bob, p.mp, { head: p.head.id });
      expect(byBob.status).toBe(403);
      expect(byBob.json.error.details).toEqual({ need: "edit" });
      ok(await reject(editor, p.mp, { head: p.head.id }));
    });

    it("lets a deployment admin see and decide any proposal", async () => {
      const p = await proposed();
      const admin = await person("admin");
      const out = ok(await acceptNow(admin, p.mp), 201);
      expect(out.proposal.closed_by.handle).toBe(admin.handle);
      expect(out.version.author.handle).toBe(admin.handle);
      // An admin is shown no more of the fork than any reviewer.
      expect(out.proposal.fork).not.toBeNull(); // admins can read every page
    });

    it("on an internal link_edit target, shows it to every member who can read it", async () => {
      const p = await proposed();
      ok(
        await p.alice.as("PATCH", `/api/v1/pages/${p.target}`, {
          visibility: "internal",
          link_edit: true,
        }),
      );
      const member = await person();
      const visitor = await person("visitor");
      expect(await sees(member, p.mp)).toBe(200);
      ok(await reject(member, p.mp, { head: p.head.id }));
      expect(await sees(visitor, p.mp)).toBe(404);
      // Without link_edit, members only read it: no proposals.
      const q = await proposed();
      ok(await q.alice.as("PATCH", `/api/v1/pages/${q.target}`, { visibility: "internal" }));
      expect(await sees(member, q.mp)).toBe(404);
    });

    it("on a password target, makes an unlocked reader no reviewer, and an editor by grant one without it", async () => {
      const p = await proposed();
      ok(
        await p.alice.as("PATCH", `/api/v1/pages/${p.target}`, {
          visibility: "password",
          password: "correct horse",
        }),
      );
      const guest = await person();
      const opened = ok(
        await guest.as("POST", `/api/v1/pages/${p.target}/unlock`, { password: "correct horse" }),
      );
      const unlocked = fx.withUnlock(guest, p.target, opened.unlock_token);
      expect((await unlocked.as("GET", `/api/v1/pages/${p.target}`)).status).toBe(200);
      expect((await unlocked.as("GET", `/api/v1/merge-proposals/${p.mp}`)).status).toBe(404);
      const editor = await person();
      await grant(p.alice, p.target, editor, "edit");
      expect(await sees(editor, p.mp)).toBe(200);
      expect((await compare(editor, p.mp)).status).toBe(200);
    });

    it("hides it while the target is deleted, from everyone", async () => {
      const p = await proposed();
      await fx.deletePage(p.alice, p.target);
      expect(await sees(p.alice, p.mp)).toBe(404);
      expect(await sees(p.bob, p.mp)).toBe(404);
      ok(await p.alice.as("POST", `/api/v1/pages/${p.target}/restore`));
      expect(await sees(p.alice, p.mp)).toBe(200);
    });

    it("lets a fork manager who lost the target withdraw, but not see or move it", async () => {
      const p = await proposed();
      ok(await p.alice.as("DELETE", `/api/v1/pages/${p.target}/grants/${p.bob.handle}`), 204);
      expect(await sees(p.bob, p.mp)).toBe(404);
      const move = await p.bob.as("PATCH", `/api/v1/merge-proposals/${p.mp}`, { note: "x" });
      expect(move.status).toBe(404);
      expect(await sees(p.alice, p.mp)).toBe(200); // reviewers keep it
      const w = await withdraw(p.bob, p.mp, { note: "taking it back" });
      expect(w.status).toBe(204);
      expect(w.text).toBe("");
      const row = await proposalRow(p.mp);
      expect(row).toMatchObject({
        state: "withdrawn",
        closed_by: p.bob.id,
        closed_note: "taking it back",
      });
      const seen = ok(await show(p.alice, p.mp));
      expect(seen.head.title).toBeNull();
    });

    it("lets the fork's manager withdraw while the target is deleted: 204, and it is withdrawn", async () => {
      const p = await proposed();
      await fx.deletePage(p.alice, p.target);
      const outsider = await person();
      const byOutsider = await withdraw(outsider, p.mp);
      expect(byOutsider.status).toBe(204);
      expect((await proposalRow(p.mp))?.state).toBe("open");
      const w = await withdraw(p.bob, p.mp, { note: "never mind" });
      expect(shape(w)).toEqual(shape(byOutsider));
      expect(await proposalRow(p.mp)).toMatchObject({
        state: "withdrawn",
        closed_by: p.bob.id,
        closed_note: "never mind",
      });
      // Restored, its reviewers find it withdrawn.
      ok(await p.alice.as("POST", `/api/v1/pages/${p.target}/restore`));
      expect(ok(await show(p.alice, p.mp)).state).toBe("withdrawn");
    });

    it("answers 204 to everyone who can't see it, whatever the id names, and withdraws only an open one of a manager", async () => {
      const outsider = await person();
      // Proposals in every state, each by a Bob who then loses the target.
      const inState = async (state: "open" | "accepted" | "rejected" | "withdrawn") => {
        const p = await proposed();
        if (state === "accepted") ok(await acceptNow(p.alice, p.mp), 201);
        if (state === "rejected") ok(await reject(p.alice, p.mp, { head: p.head.id }));
        if (state === "withdrawn") ok(await withdraw(p.bob, p.mp));
        ok(await p.alice.as("DELETE", `/api/v1/pages/${p.target}/grants/${p.bob.handle}`), 204);
        return p;
      };
      const states = ["open", "accepted", "rejected", "withdrawn"] as const;
      const scenes = [];
      for (const s of states) scenes.push(await inState(s));
      const unknown = newId("merge_proposal");
      const answers: ReturnType<typeof shape>[] = [];
      // Someone with nothing to do with any of them.
      for (const id of [unknown, ...scenes.map((s) => s.mp)])
        answers.push(shape(await withdraw(outsider, id)));
      // The fork's managers, who no longer see their proposals.
      for (const s of scenes) answers.push(shape(await withdraw(s.bob, s.mp)));
      answers.push(shape(await withdraw(scenes[0]?.bob as SharingPerson, unknown)));
      // And a malformed id.
      answers.push(shape(await withdraw(outsider, "mp_nope")));
      for (const ans of answers) expect(ans).toEqual(answers[0]);
      expect(answers[0]?.status).toBe(204);
      expect(answers[0]?.text).toBe("");
      // Only the open one was withdrawn, by its fork's manager; nothing else changed.
      const after = await Promise.all(scenes.map((s) => proposalRow(s.mp)));
      expect(after.map((r) => r?.state)).toEqual([
        "withdrawn",
        "accepted",
        "rejected",
        "withdrawn",
      ]);
      expect(after[0]?.closed_by).toBe(scenes[0]?.bob.id);
      // Five scenes of fork, publish and propose: slow on Postgres under a full run.
    }, 30_000);

    it("answers those who see it: 200, 409 when closed, 403 to reviewers; 401 and scope first", async () => {
      const p = await proposed();
      const r = await withdraw(p.alice, p.mp);
      expect(r.status).toBe(403);
      expect(r.json.error.details).toEqual({ need: "manage" });
      const done = ok(await withdraw(p.bob, p.mp, { note: "later" }));
      expect(done).toMatchObject({
        state: "withdrawn",
        closed_note: "later",
        closed_by: { handle: p.bob.handle },
      });
      const again = await withdraw(p.bob, p.mp);
      expect(again.status).toBe(409);
      expect(again.json.error.details).toEqual({
        reason: "proposal_state",
        proposal: { id: p.mp, state: "withdrawn" },
      });
      const anon = await a.call("POST", `/api/v1/merge-proposals/${p.mp}/withdraw`);
      expect(anon.status).toBe(401);
      for (const scopes of [["read"], ["share"]]) {
        const agent = await p.bob.agent(scopes);
        for (const id of [p.mp, newId("merge_proposal")]) {
          const t = await agent("POST", `/api/v1/merge-proposals/${id}/withdraw`);
          expect(t.status, t.text).toBe(403);
          expect(t.json.error.details).toMatchObject({ reason: "scope" });
        }
      }
    });

    it("needs read to see, write to decide and share to propose or move, on tokens", async () => {
      const p = await proposed();
      const readOnly = await p.alice.agent(["read"]);
      expect((await readOnly("GET", `/api/v1/merge-proposals/${p.mp}`)).status).toBe(200);
      const decide = await readOnly("POST", `/api/v1/merge-proposals/${p.mp}/reject`, {
        head: p.head.id,
      });
      expect(decide.status).toBe(403);
      expect(decide.json.error.details).toMatchObject({ need: "write", reason: "scope" });
      const writer = await p.alice.agent(["read", "write"]);
      const noRead = await p.alice.agent(["write"]);
      expect(
        (await noRead("GET", `/api/v1/merge-proposals/${p.mp}`)).json.error.details,
      ).toMatchObject({
        reason: "scope",
      });
      const bobRead = await p.bob.agent(["read", "write"]);
      const move = await bobRead("PATCH", `/api/v1/merge-proposals/${p.mp}`, { note: "x" });
      expect(move.status).toBe(403);
      expect(move.json.error.details).toMatchObject({ need: "share", reason: "scope" });
      const bobShare = await p.bob.agent(["read", "share"]);
      expect(
        (await bobShare("PATCH", `/api/v1/merge-proposals/${p.mp}`, { note: "x" })).status,
      ).toBe(200);
      ok(await writer("POST", `/api/v1/merge-proposals/${p.mp}/reject`, { head: p.head.id }));
      // Proposing needs share on the fork.
      const q = await fx.scene();
      const qRead = await q.bob.agent(["read", "write"]);
      const create = await qRead("POST", `/api/v1/pages/${q.fork}/merge-proposals`, {});
      expect(create.status).toBe(403);
      expect(create.json.error.details).toMatchObject({ reason: "scope" });
      // Someone who can read the fork but not manage it can't propose it.
      const carol = await person();
      await grant(q.bob, q.fork, carol, "edit");
      const byCarol = await fx.propose(carol, q.fork);
      expect(byCarol.status).toBe(403);
    });
  });
}
