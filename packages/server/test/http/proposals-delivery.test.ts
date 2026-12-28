import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { passKey } from "../../src/config.js";
import { WebhookWorker } from "../../src/webhooks/worker.js";
import { ENGINES } from "../store/harness.js";
import { CONFIG } from "./app.js";
import { FORKED, SOURCE, useProposals } from "./proposals-helpers.js";
import type { SharingPerson } from "./sharing-helpers.js";

// The other delivery paths of a proposal's events and notifications (D55):
// a withdrawal by deleting the fork keeps its real deleter (`audit_actor`) in
// the outbox only, also on webhooks and the SSE stream; and a proposer who no
// longer manages the fork stops being told its result.

const DESTINATION = "https://hooks.example.org/proposals";

/** A real HTTP receiver; the worker's `post` sends there instead of DESTINATION. */
async function receiver() {
  const bodies: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    bodies.push(Buffer.concat(chunks).toString());
    res.writeHead(204).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    bodies,
    post: async (
      url: string,
      body: string,
      headers: Record<string, string>,
      signal: AbortSignal,
    ) => {
      expect(url).toBe(DESTINATION);
      return (await fetch(local, { method: "POST", headers, body, signal })).status;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

for (const engine of ENGINES) {
  describe(`merge proposal delivery on ${engine.name}`, () => {
    const fx = useProposals(engine);
    const { a, ok, person, publish, publishAgain, grant, fork, propose, reject, team } = fx;
    const cleanup: (() => Promise<void>)[] = [];
    afterEach(async () => {
      await Promise.all(cleanup.splice(0).map((f) => f()));
    });

    /** Sam, a space admin, deletes Bob's fork while it has an open proposal to Alice's page. */
    async function deletedBySam(before: (alice: SharingPerson) => Promise<void> = async () => {}) {
      const alice = await person();
      const bob = await person();
      const sam = await person();
      const src = await publish(alice, SOURCE);
      await grant(alice, src.page.id, bob);
      const space = await team(sam, [[bob, "editor"]]);
      const f = ok(await fork(bob, src.page.id, { space }), 201);
      await publishAgain(bob, f.page.id, FORKED);
      const mp = ok(await propose(bob, f.page.id), 201);
      const seq = await fx.head();
      await before(alice);
      await fx.deletePage(sam, f.page.id);
      return { alice, bob, sam, target: src.page.id as string, mp: mp.id as string, seq };
    }

    it("leaves audit_actor out of webhook deliveries", async () => {
      const r = await receiver();
      cleanup.push(r.close);
      const w = new WebhookWorker({
        db: a.db(),
        passKey: passKey(CONFIG),
        clock: a.clock,
        post: r.post,
        log: () => {},
      });
      cleanup.push(() => w.close());
      // The target's owner hooks their space just before the fork is deleted.
      const s = await deletedBySam(async (alice) => {
        const hook = await alice.as("POST", "/api/v1/webhooks", {
          url: DESTINATION,
          space: alice.handle,
          types: ["merge_proposal.updated"],
        });
        expect(hook.status, hook.text).toBe(201);
      });
      for (let i = 0; i < 5 && r.bodies.length === 0; i++) {
        await w.tick();
        a.clock.advance(1000);
      }
      expect(r.bodies).toHaveLength(1);
      const delivered = JSON.parse(r.bodies[0] as string);
      expect(delivered).toMatchObject({ type: "merge_proposal.updated", actor: s.bob.id });
      expect(delivered.data).toEqual({
        page: s.target,
        proposal: s.mp,
        state: "withdrawn",
        head: expect.any(Object),
      });
      expect(r.bodies[0]).not.toContain(s.sam.id);
      expect(r.bodies[0]).not.toContain("audit_actor");
    });

    it("leaves audit_actor out of the SSE stream", async () => {
      const s = await deletedBySam();
      const res = await a.app().request(`/api/v1/pages/${s.target}/events`, {
        headers: {
          Accept: "text/event-stream",
          Cookie: s.alice.cookie,
          "Last-Event-ID": String(s.seq),
        },
      });
      expect(res.status).toBe(200);
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let text = "";
      const deadline = Date.now() + 3000;
      const frame = /event: merge_proposal\.updated\ndata: (.*)\n/;
      while (!frame.test(text)) {
        if (Date.now() > deadline) throw new Error(`timed out:\n${text}`);
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      await reader.cancel();
      const data = frame.exec(text)?.[1];
      expect(JSON.parse(data as string)).toMatchObject({
        type: "merge_proposal.updated",
        actor: s.bob.id,
        data: { proposal: s.mp, state: "withdrawn" },
      });
      expect(text).not.toContain(s.sam.id);
      expect(text).not.toContain("audit_actor");
    });

    it("stops telling the proposer the result once they no longer manage the fork", async () => {
      const alice = await person();
      const bob = await person();
      const carol = await person();
      const sam = await person();
      const src = await publish(alice, SOURCE);
      await grant(alice, src.page.id, bob);
      await grant(alice, src.page.id, carol);
      // Carol manages Bob's fork as an admin of its space, and proposes it.
      const space = await team(sam, [
        [bob, "editor"],
        [carol, "admin"],
      ]);
      const f = ok(await fork(bob, src.page.id, { space }), 201);
      await publishAgain(bob, f.page.id, FORKED);
      const mp = ok(await propose(carol, f.page.id, { note: "From the team" }), 201);
      ok(await reject(alice, mp.id, { head: mp.head.id, note: "No thanks" }));
      const results = async () =>
        ok(await carol.as("GET", "/api/v1/notifications")).items.filter(
          (n: { kind: string }) => n.kind === "merge_proposal_result",
        );
      expect(await results()).toMatchObject([
        { proposal: { id: mp.id, state: "rejected" }, excerpt: "No thanks" },
      ]);
      // An editor of the space now: Carol still reads both pages, but manages neither.
      ok(
        await sam.as("PUT", `/api/v1/spaces/${space}/members/${carol.handle}`, { role: "editor" }),
      );
      expect((await carol.as("GET", `/api/v1/pages/${f.page.id}`)).status).toBe(200);
      expect((await carol.as("GET", `/api/v1/pages/${src.page.id}`)).status).toBe(200);
      expect(await results()).toEqual([]);
      expect((await carol.as("GET", `/api/v1/merge-proposals/${mp.id}`)).status).toBe(404);
    });
  });
}
