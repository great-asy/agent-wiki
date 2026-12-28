import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { useProposals } from "./proposals-helpers.js";
import { useResolve } from "./proposals-resolve-helpers.js";
import type { SharingPerson } from "./sharing-helpers.js";

// More of resolving a conflicting proposal (#234, §7.10, D55) against the real
// server: a resolution that changes nothing, access lost while resolving, the
// fork left as it was, the reader's and the CLI's ways giving the same
// version, and how that version links back to the proposal and its versions.

const SOURCE = "<h1>Plan</h1>\n<p>one</p>\n<p>two</p>\n<p>three</p>\n<p>four</p>\n";
const FORKED = "<h1>Plan</h1>\n<p>one, fork</p>\n<p>two</p>\n<p>three, fork</p>\n<p>four</p>\n";
const TARGET = "<h1>Plan</h1>\n<p>one, target</p>\n<p>two</p>\n<p>three, target</p>\n<p>four</p>\n";

for (const engine of ENGINES) {
  describe(`resolving a conflicting proposal, more, on ${engine.name}`, () => {
    const fx = useProposals(engine);
    const { ok, proposed, accept, live, publishAgain, person, grant } = fx;
    const { resolve, editPulled } = useResolve(fx);

    async function conflicting(o: { source?: string; forked?: string; target?: string } = {}) {
      const p = await proposed({ source: o.source ?? SOURCE, forked: o.forked ?? FORKED });
      await publishAgain(p.alice, p.target, o.target ?? TARGET);
      return p;
    }
    const versions = async (p: SharingPerson, page: string) =>
      ok(await p.as("GET", `/api/v1/pages/${page}/versions`)).items as {
        id: string;
        number: number;
      }[];
    const body = async (p: SharingPerson, page: string) =>
      (await p.as("GET", `/api/v1/pages/${page}/content`)).text;
    const maxSeq = async () =>
      Number(
        (
          await fx.a
            .db()
            .kysely.selectFrom("events")
            .select((e) => e.fn.max("seq").as("seq"))
            .executeTakeFirst()
        )?.seq ?? 0,
      );

    it("puts a missing final line break back: all this page's sides and title are unchanged", async () => {
      // Neither the base nor the target ends with a line break; the conflict is at the end.
      const target = "<h1>Plan</h1>\n<p>end, target</p>";
      const p = await conflicting({
        source: "<h1>Plan</h1>\n<p>end</p>",
        forked: "<h1>Plan</h1>\n<p>end, fork</p>\n",
        target,
      });
      const { cmp, body: resolved } = await resolve(p.alice, p.mp, p.target, ["ours"]);
      expect(cmp.status).toBe("conflict");
      expect(resolved).toBe(target);
      const before = await versions(p.alice, p.target);
      const out = await accept(p.alice, p.mp, {
        head: cmp.head.id,
        base_version: cmp.live.id,
        content: resolved,
      });
      expect(out.status).toBe(200);
      expect(out.json).toMatchObject({ unchanged: true, version: { id: cmp.live.id } });
      expect(out.json.proposal).toMatchObject({ state: "accepted", result: { id: cmp.live.id } });
      expect(await versions(p.alice, p.target)).toEqual(before);
      expect(await body(p.alice, p.target)).toBe(target);
    });

    it("refuses a reviewer who lost edit access while resolving, writing nothing", async () => {
      const p = await conflicting();
      const [dave, erin] = [await person(), await person()];
      await grant(p.alice, p.target, dave, "edit");
      await grant(p.alice, p.target, erin, "edit");
      const d = await resolve(dave, p.mp, p.target, ["theirs", "ours"]);
      const e = await resolve(erin, p.mp, p.target, ["ours", "theirs"]);
      const seq = await maxSeq();
      const before = await versions(p.alice, p.target);

      // Dave can still read the target, no longer edit it; Erin loses it altogether.
      await grant(p.alice, p.target, dave, "read");
      ok(await p.alice.as("DELETE", `/api/v1/pages/${p.target}/grants/${erin.handle}`), 204);
      const afterGrants = await maxSeq();
      const asDave = await accept(dave, p.mp, {
        head: d.cmp.head.id,
        base_version: d.cmp.live.id,
        content: d.body,
      });
      // A reader of the target may not see proposals to it at all (D55): 404, as for Erin.
      expect(asDave.status).toBe(404);
      const asErin = await accept(erin, p.mp, {
        head: e.cmp.head.id,
        base_version: e.cmp.live.id,
        content: e.body,
      });
      expect(asErin.status).toBe(404);
      fx.expectNoFork([asDave.json, asErin.json], p.fork);
      expect(JSON.stringify([asDave.json, asErin.json])).not.toContain("one, fork");

      // Nothing written: no version, the proposal open, no event past the grants'.
      expect(await versions(p.alice, p.target)).toEqual(before);
      expect(ok(await fx.show(p.alice, p.mp))).toMatchObject({ state: "open", result: null });
      expect(await maxSeq()).toBe(afterGrants);
      expect(afterGrants).toBeGreaterThanOrEqual(seq);

      // Control: the very request Dave sent, by Alice, who can still edit, is accepted.
      // So the 404s came from checking access again, not from the head, base or body.
      const asAlice = ok(
        await accept(p.alice, p.mp, {
          head: d.cmp.head.id,
          base_version: d.cmp.live.id,
          content: d.body,
        }),
        201,
      );
      expect(asAlice).toMatchObject({ unchanged: false, proposal: { state: "accepted" } });
      expect(await body(p.alice, p.target)).toBe(d.body);
    });

    it("leaves the fork as it was: its versions and body", async () => {
      const p = await conflicting();
      const forkBefore = await versions(p.bob, p.fork);
      const forkLive = await live(p.bob, p.fork);
      const { cmp, body: resolved } = await resolve(p.alice, p.mp, p.target, ["theirs", "ours"]);
      ok(
        await accept(p.alice, p.mp, {
          head: cmp.head.id,
          base_version: cmp.live.id,
          content: resolved,
        }),
        201,
      );
      expect(await versions(p.bob, p.fork)).toEqual(forkBefore);
      expect(await live(p.bob, p.fork)).toEqual(forkLive);
      expect(await body(p.bob, p.fork)).toBe(FORKED);
      // The target's old versions are as they were too.
      const all = await versions(p.alice, p.target);
      expect(all.map((v) => v.number).sort()).toEqual([1, 2, 3]);
    });

    it("gives the same version by the reader's picks and by editing the pulled file", async () => {
      const [x, y] = [await conflicting(), await conflicting()];
      // The reader: one pick per region.
      const reader = await resolve(x.alice, x.mp, x.target, ["theirs", "ours"]);
      const viaReader = ok(
        await accept(x.alice, x.mp, {
          head: reader.cmp.head.id,
          base_version: reader.cmp.live.id,
          content: reader.body,
        }),
        201,
      );
      // The CLI: the merged file with its marker blocks edited by hand, accepted as it is.
      const cli = await editPulled(y.alice, y.mp, ["proposal", "target"]);
      const viaFile = ok(
        await accept(y.alice, y.mp, {
          head: cli.cmp.head.id,
          base_version: cli.cmp.live.id,
          content: cli.text,
          provenance: { client: "awiki-cli/test", host: "test-host" },
        }),
        201,
      );
      expect(cli.text).toBe(reader.body);
      expect(await body(y.alice, y.target)).toBe(await body(x.alice, x.target));
      const shape = (r: typeof viaReader, mp: string, liveId: string) => {
        expect(r.version.base).toMatchObject({ id: liveId });
        expect(r.version.provenance.merge_proposal).toBe(mp);
        const { merge_proposal: _m, client: _c, host: _h, ...rest } = r.version.provenance;
        return {
          number: r.version.number,
          kind: r.version.kind,
          title: r.version.title,
          forced: r.version.forced,
          author: r.version.author.id ?? null,
          sha256: r.version.sha256,
          provenance: Object.keys(rest).sort(),
          unchanged: r.unchanged,
          state: r.proposal.state,
        };
      };
      const a = shape(viaReader, x.mp, reader.cmp.live.id);
      const b = shape(viaFile, y.mp, cli.cmp.live.id);
      expect({ ...a, author: null }).toEqual({ ...b, author: null });
      expect(a.sha256).toBe(b.sha256);
    });

    it("links the version to the proposal, and the proposal to the versions merged", async () => {
      const p = await conflicting();
      const { cmp, body: resolved } = await resolve(p.alice, p.mp, p.target, ["ours", "theirs"]);
      const out = ok(
        await accept(p.alice, p.mp, {
          head: cmp.head.id,
          base_version: cmp.live.id,
          content: resolved,
        }),
        201,
      );
      // provenance.merge_proposal → the proposal (D55): its pinned head, its merge base,
      // and the result; the version's own base is the live version merged onto.
      expect(out.version.base).toMatchObject({ id: cmp.live.id });
      const mp = ok(await fx.show(p.alice, out.version.provenance.merge_proposal));
      expect(mp).toMatchObject({
        id: p.mp,
        state: "accepted",
        head: { id: cmp.head.id },
        base: { id: cmp.base.id, on: "target" },
        result: { id: out.version.id },
      });
      // Retrying the same accept (a lost answer) doesn't publish again.
      const again = await accept(p.alice, p.mp, {
        head: cmp.head.id,
        base_version: cmp.live.id,
        content: resolved,
      });
      expect(again.status).toBe(409);
      expect(again.json.error.details.reason).toBe("proposal_state");
      expect((await live(p.alice, p.target)).id).toBe(out.version.id);
    });
  });
}
