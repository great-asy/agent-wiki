import { randomBytes } from "node:crypto";
import { expect } from "vitest";
import type { Engine } from "../store/harness.js";
import { ORIGIN } from "./app.js";
import { useForks } from "./forks-helpers.js";
import type { SharingPerson } from "./sharing-helpers.js";

/** People, a source, its fork and proposals for the merge proposal tests (#233, D55). */

export const SOURCE = "<h1>Plan</h1>\n<p>one</p>\n<p>two</p>\n<p>three</p>\n<p>four</p>\n";
export const FORKED = "<h1>Plan</h1>\n<p>one</p>\n<p>two, better</p>\n<p>three</p>\n<p>four</p>\n";

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
export const png = () => new Uint8Array([...PNG, ...randomBytes(56)]);

export function useProposals(engine: Engine) {
  const fx = useForks(engine);
  const { a, person, ok, publish, publishAgain, grant, fork } = fx;

  /**
   * Alice owns the source (`target`); Bob can read it, forks it and publishes
   * v2 of the fork (`FORKED`). Nobody else can read the fork.
   */
  async function scene(o: { source?: string; forked?: string; visibility?: string } = {}) {
    const alice = await person();
    const bob = await person();
    const src = await publish(alice, o.source ?? SOURCE, {
      title: "Plan",
      ...(o.visibility ? { visibility: o.visibility } : {}),
    });
    await grant(alice, src.page.id, bob);
    const f = ok(await fork(bob, src.page.id), 201);
    const v2 = await publishAgain(bob, f.page.id, o.forked ?? FORKED);
    return {
      alice,
      bob,
      target: src.page.id as string,
      targetV1: src.version.id as string,
      fork: f.page.id as string,
      head: v2.version as { id: string; number: number },
    };
  }

  const propose = (p: SharingPerson, forkId: string, body?: unknown, h?: Record<string, string>) =>
    p.as("POST", `/api/v1/pages/${forkId}/merge-proposals`, body, h);
  const show = (p: SharingPerson, id: string) => p.as("GET", `/api/v1/merge-proposals/${id}`);
  const compare = (p: SharingPerson, id: string, q = "") =>
    p.as("GET", `/api/v1/merge-proposals/${id}/compare${q}`);
  const content = (p: SharingPerson, id: string, q = "") =>
    p.as("GET", `/api/v1/merge-proposals/${id}/content${q}`);
  const accept = (p: SharingPerson, id: string, body: unknown, h?: Record<string, string>) =>
    p.as("POST", `/api/v1/merge-proposals/${id}/accept`, body, h);
  const reject = (p: SharingPerson, id: string, body: unknown, h?: Record<string, string>) =>
    p.as("POST", `/api/v1/merge-proposals/${id}/reject`, body, h);
  const withdraw = (p: SharingPerson, id: string, body?: unknown, h?: Record<string, string>) =>
    p.as("POST", `/api/v1/merge-proposals/${id}/withdraw`, body, h);

  /** A scene with Bob's open proposal of fork v2. */
  async function proposed(o: Parameters<typeof scene>[0] = {}) {
    const s = await scene(o);
    const mp = ok(await propose(s.bob, s.fork, { note: "Better wording" }), 201);
    return { ...s, mp: mp.id as string, proposal: mp };
  }

  /** Accepts with the head and live version the comparison names. */
  async function acceptNow(p: SharingPerson, id: string, extra: Record<string, unknown> = {}) {
    const cmp = ok(await compare(p, id));
    return accept(p, id, { head: cmp.head.id, base_version: cmp.live.id, ...extra });
  }

  const live = async (p: SharingPerson, page: string) =>
    ok(await p.as("GET", `/api/v1/pages/${page}`)).page.live as { id: string; number: number };

  const proposalRow = (id: string) =>
    a.db().kysely.selectFrom("merge_proposals").selectAll().where("id", "=", id).executeTakeFirst();

  const eventsSince = (seq: number) =>
    a.db().kysely.selectFrom("events").selectAll().where("seq", ">", seq).orderBy("seq").execute();

  /** An asset uploaded by `p` (unattached until a page names it). */
  const upload = async (p: SharingPerson) =>
    ok(await p.as("POST", "/api/v1/assets", png()), 201).id as string;

  /** A request with the unlock cookie of a password page. */
  const withUnlock = (p: SharingPerson, pageId: string, token: string) => ({
    as: (method: string, path: string, body?: unknown) =>
      a.call(method, path, {
        cookie: `${p.cookie}; awiki_unlock_${pageId}=${token}`,
        origin: ORIGIN,
        ...(body === undefined ? {} : { body }),
      }),
  });

  const expectNoFork = (value: unknown, forkId: string) =>
    expect(JSON.stringify(value)).not.toContain(forkId);

  return {
    ...fx,
    scene,
    proposed,
    propose,
    show,
    compare,
    content,
    accept,
    acceptNow,
    reject,
    withdraw,
    live,
    proposalRow,
    eventsSince,
    upload,
    withUnlock,
    expectNoFork,
  };
}
