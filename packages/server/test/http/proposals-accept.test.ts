import { describe, expect, it } from "vitest";
import type { BlobStore } from "../../src/blobs/index.js";
import { sha256Hex } from "../../src/blobs/index.js";
import { acceptProposal, prepareAccept } from "../../src/proposals/accept.js";
import type { Writer } from "../../src/publish.js";
import { readCtx, transaction } from "../../src/store/tx.js";
import { ENGINES } from "../store/harness.js";
import { SOURCE, useProposals } from "./proposals-helpers.js";
import type { SharingPerson } from "./sharing-helpers.js";

// Accepting with `content`: the reviewer's resolution, published as it is
// (D55, api/openapi.yaml › acceptMergeProposal), and the body stored before
// the transaction, as for a publish.

const RESOLVED = "<h1>Plan</h1>\n<p>one</p>\n<p>two, settled</p>\n<p>three</p>\n<p>four</p>\n";

for (const engine of ENGINES) {
  describe(`accepting a merge proposal with content on ${engine.name}`, () => {
    const fx = useProposals(engine);
    const { a, ok, proposed, accept, acceptNow, compare, live, proposalRow, publishAgain } = fx;

    /** An open proposal whose head conflicts with the target's live version. */
    async function conflicting() {
      const p = await proposed();
      await publishAgain(p.alice, p.target, SOURCE.replace("two", "two, worse"));
      const cmp = ok(await compare(p.alice, p.mp));
      expect(cmp.status).toBe("conflict");
      return { ...p, live: cmp.live as { id: string; number: number } };
    }

    it("publishes the resolved body as it is, over a conflict", async () => {
      const p = await conflicting();
      const out = ok(
        await accept(p.alice, p.mp, {
          head: p.head.id,
          base_version: p.live.id,
          content: RESOLVED,
        }),
        201,
      );
      expect(out.unchanged).toBe(false);
      expect(out.version).toMatchObject({
        number: 3,
        author: { handle: p.alice.handle },
        base: { id: p.live.id, number: 2 },
        forced: false,
        sha256: sha256Hex(new TextEncoder().encode(RESOLVED)),
      });
      expect(out.version.provenance).toMatchObject({ merge_proposal: p.mp, forced: false });
      expect(out.proposal).toMatchObject({ state: "accepted", result: { id: out.version.id } });
      const body = await p.alice.as("GET", `/api/v1/pages/${p.target}/content`);
      expect(body.text).toBe(RESOLVED);
    });

    it("publishes it instead of a clean merge too, and keeps every other check", async () => {
      const p = await proposed();
      const cmp = ok(await compare(p.alice, p.mp));
      expect(cmp.status).toBe("fast_forward");
      // Hard rule 4 still: a stale base or head writes nothing, content or not.
      await publishAgain(p.alice, p.target, SOURCE.replace("four", "four!"));
      const stale = await accept(p.alice, p.mp, {
        head: cmp.head.id,
        base_version: cmp.live.id,
        content: RESOLVED,
      });
      expect(stale.json.error.details.reason).toBe("stale_base");
      const wrongHead = await accept(p.alice, p.mp, {
        head: p.targetV1,
        base_version: (await live(p.alice, p.target)).id,
        content: RESOLVED,
      });
      expect(wrongHead.json.error.details.reason).toBe("stale_head");
      // Not someone who may decide: as for an unknown id, whatever the content.
      const outsider = await fx.person();
      const hidden = await accept(outsider, p.mp, {
        head: cmp.head.id,
        base_version: (await live(p.alice, p.target)).id,
        content: RESOLVED,
      });
      expect(hidden.status).toBe(404);
      expect((await proposalRow(p.mp))?.state).toBe("open");
      const out = ok(await acceptNow(p.alice, p.mp, { content: RESOLVED }), 201);
      expect(out.version.sha256).toBe(sha256Hex(new TextEncoder().encode(RESOLVED)));
    });

    it("is unchanged when the content is the live version's body, and refuses a non-string", async () => {
      const p = await conflicting();
      const liveBody = SOURCE.replace("two", "two, worse");
      const out = ok(
        await accept(p.alice, p.mp, {
          head: p.head.id,
          base_version: p.live.id,
          content: liveBody,
        }),
        200,
      );
      expect(out.unchanged).toBe(true);
      expect(out.version.id).toBe(p.live.id);
      expect((await live(p.alice, p.target)).number).toBe(2);
      const q = await proposed();
      const bad = await acceptNow(q.alice, q.mp, { content: 42 });
      expect(bad.status).toBe(400);
      expect(bad.json.error.details).toEqual({ field: "content", reason: "invalid" });
    });

    it("stores the body before the transaction, with or without content", async () => {
      const writer = (p: SharingPerson): Writer => ({
        actor: { kind: "user", userId: p.id, role: "member", token: null, unlocked: [] },
        tokenId: null,
        via: "api",
      });
      /** The app's store, refusing writes: what the transaction stores, it stores here. */
      const readOnly: BlobStore = {
        put: () => Promise.reject(new Error("stored inside the transaction")),
        get: (sha) => a.blobs.get(sha),
        has: (sha) => a.blobs.has(sha),
        ready: () => a.blobs.ready(),
      };
      for (const content of [undefined, RESOLVED]) {
        const p = await (content ? conflicting() : proposed());
        const base = (await live(p.alice, p.target)).id;
        const input = {
          head: p.head.id,
          baseVersion: base,
          provenance: {},
          ...(content ? { content } : {}),
        };
        const w = writer(p.alice);
        const stored = await prepareAccept(readCtx(a.db(), a.clock), a.blobs, w, p.mp, input);
        expect(stored).not.toBeNull();
        expect(await a.blobs.has(stored?.sha256 ?? "")).toBe(true);
        const out = await transaction(
          a.db(),
          (tx) => acceptProposal(tx, readOnly, w, p.mp, input, stored),
          a.clock,
        );
        expect(out.version.body_sha256).toBe(stored?.sha256);
      }
    });
  });
}
