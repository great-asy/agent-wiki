import { AGENT_REQUEST_TIMING, HANDOFF_TIMING, newId } from "@awiki/core";
import { describe, expect, it } from "vitest";
import type { AgentRequestsTable, AgentsTable, Database } from "../../src/db/schema.js";
import type { Db } from "../../src/index.js";
import { makePage, makeUser } from "./fixtures.js";
import { ENGINES, useDb } from "./harness.js";

/**
 * Contract tests for the named-agent tables (0027, D58), on both engines.
 *
 * These pin what the schema guarantees before #226 and #228–#230 build on it:
 * author handoffs keep their own one-per-thread rule and table (old clients
 * see nothing new); named delivery allows one unfinished request per (thread,
 * agent), so a group review on one thread works; only one of two concurrent
 * claims wins; a request has at most one answer and one retry; and a retry
 * stays in its group, for its agent. The claim and answer statements are the
 * reference queries for the store.
 */

const T = 1_766_000_000_000;

interface World {
  db: Db;
  owner: string;
  requester: string;
  page: string;
  version: string;
  thread: string;
  tokenA: string;
  tokenB: string;
  agentA: string;
  agentB: string;
}

async function world(db: Db, clock: Parameters<typeof makeUser>[1]): Promise<World> {
  const { user: owner } = await makeUser(db, clock);
  const { user: requester, space } = await makeUser(db, clock);
  const { page, version } = await makePage(db, clock, {
    spaceId: space.id,
    ownerId: requester.id,
  });
  const k = db.kysely;
  const thread = newId("comment");
  await k
    .insertInto("comments")
    .values({
      id: thread,
      page_id: page.id,
      thread_id: thread,
      parent_id: null,
      author_id: requester.id,
      token_id: null,
      body: "Why did p99 drop?",
      anchor: null,
      anchor_version_id: version.id,
      state: "open",
      resolved_by: null,
      resolved_note: null,
      resolved_at: null,
      created_at: T,
      edited_at: null,
      deleted_at: null,
    })
    .execute();
  const token = async () => {
    const id = newId("token");
    await k
      .insertInto("tokens")
      .values({
        id,
        user_id: owner.id,
        name: id,
        secret_hash: id.padEnd(64, "0"),
        scopes: '["read","write","comment"]',
        space_id: null,
        created_at: T,
        expires_at: null,
        last_used_at: null,
        revoked_at: null,
      })
      .execute();
    return id;
  };
  const tokenA = await token();
  const tokenB = await token();
  const agent = async (name: string, tokenId: string | null) => {
    const row: AgentsTable = {
      id: newId("agent"),
      owner_id: owner.id,
      name,
      discoverable: "members",
      state: "active",
      token_id: tokenId,
      bound_at: tokenId ? T : null,
      last_seen_at: null,
      created_at: T,
      updated_at: T,
      disabled_at: null,
    };
    await k.insertInto("agents").values(row).execute();
    return row.id;
  };
  return {
    db,
    owner: owner.id,
    requester: requester.id,
    page: page.id,
    version: version.id,
    thread,
    tokenA,
    tokenB,
    agentA: await agent("reviewer", tokenA),
    agentB: await agent("second-opinion", tokenB),
  };
}

function request(w: World, o: Partial<AgentRequestsTable> = {}): AgentRequestsTable {
  return {
    id: newId("agent_request"),
    group_id: newId("agent_request_group"),
    page_id: w.page,
    thread_id: w.thread,
    version_id: w.version,
    kind: "review",
    agent_id: w.agentA,
    target_user_id: w.owner,
    requested_by: w.requester,
    state: "pending",
    note: null,
    agent_note: null,
    claimed_by_token: null,
    lease_until: null,
    attempt: 1,
    retry_of: null,
    reply_comment_id: null,
    result_version_id: null,
    cancel_reason: null,
    created_at: T,
    updated_at: T,
    expires_at: T + AGENT_REQUEST_TIMING.pendingMs,
    ...o,
  };
}

const insert = (w: World, row: AgentRequestsTable) =>
  w.db.kysely.insertInto("agent_requests").values(row).execute();

/** The claim: one conditional UPDATE, by the agent's bound token only (D58). */
async function claim(w: World, id: string, token: string, now: number): Promise<boolean> {
  const k = w.db.kysely;
  const res = await k
    .updateTable("agent_requests")
    .set({
      state: "claimed",
      claimed_by_token: token,
      lease_until: now + AGENT_REQUEST_TIMING.leaseMs,
      updated_at: now,
    })
    .where("id", "=", id)
    .where((eb) =>
      eb.or([
        eb("state", "=", "pending"),
        eb.and([eb("state", "in", ["claimed", "working"]), eb("lease_until", "<=", now)]),
      ]),
    )
    .where("expires_at", ">", now)
    .where("agent_id", "in", (eb) =>
      eb
        .selectFrom("agents")
        .select("id")
        .where("token_id", "=", token)
        .where("state", "=", "active"),
    )
    .executeTakeFirst();
  return Number(res.numUpdatedRows) === 1;
}

async function reply(w: World, body: string) {
  const id = newId("comment");
  await w.db.kysely
    .insertInto("comments")
    .values({
      id,
      page_id: w.page,
      thread_id: w.thread,
      parent_id: w.thread,
      author_id: w.owner,
      token_id: w.tokenA,
      body,
      anchor: null,
      anchor_version_id: null,
      state: null,
      resolved_by: null,
      resolved_note: null,
      resolved_at: null,
      created_at: T,
      edited_at: null,
      deleted_at: null,
    })
    .execute();
  return id;
}

/** The answer: reply and state change together, guarded by the claim. */
async function answer(w: World, id: string, token: string, body: string): Promise<string | null> {
  try {
    return await w.db.kysely.transaction().execute(async (tx) => {
      const k = { ...w, db: { ...w.db, kysely: tx as unknown as typeof w.db.kysely } };
      const comment = await reply(k, body);
      const res = await tx
        .updateTable("agent_requests")
        .set({ state: "done", reply_comment_id: comment, lease_until: null, updated_at: T })
        .where("id", "=", id)
        .where("state", "in", ["claimed", "working"])
        .where("claimed_by_token", "=", token)
        .executeTakeFirst();
      if (Number(res.numUpdatedRows) !== 1) throw new Error("not the holder");
      return comment;
    });
  } catch {
    return null;
  }
}

async function rows(w: World, table: keyof Database, where: [string, string]) {
  return w.db.kysely
    .selectFrom(table)
    .selectAll()
    .where(where[0] as never, "=", where[1] as never)
    .execute();
}

describe.each(ENGINES)("named agent requests on $name (0027, D58)", (engine) => {
  const t = useDb(engine);

  it("keeps author handoffs as they were: one per thread, and named requests don't count", async () => {
    const w = await world(t.db(), t.clock);
    const handoff = (id: string) =>
      w.db.kysely
        .insertInto("handoffs")
        .values({
          id,
          page_id: w.page,
          thread_id: w.thread,
          requested_by: w.requester,
          target_user_id: w.requester,
          target_session: "sess-1",
          state: "pending",
          note: null,
          agent_note: null,
          claimed_by_token: null,
          claimed_session: null,
          lease_until: null,
          result_version_id: null,
          created_at: T,
          updated_at: T,
          expires_at: T + HANDOFF_TIMING.pendingMs,
        })
        .execute();
    // An open review on the thread first: the old client's handoff still goes in.
    await insert(w, request(w));
    await handoff(newId("handoff"));
    await expect(handoff(newId("handoff"))).rejects.toThrow(); // handoffs_open, unchanged
    // And named requests to other agents still go in next to the open handoff.
    await insert(w, request(w, { agent_id: w.agentB }));
    expect(await rows(w, "handoffs", ["thread_id", w.thread])).toHaveLength(1);
    expect(await rows(w, "agent_requests", ["thread_id", w.thread])).toHaveLength(2);
  });

  it("allows one unfinished request per (thread, agent), so a group review works", async () => {
    const w = await world(t.db(), t.clock);
    const group = newId("agent_request_group");
    await insert(w, request(w, { group_id: group }));
    await insert(w, request(w, { group_id: group, agent_id: w.agentB }));
    // The same agent again on the same thread, from another call: refused.
    await expect(insert(w, request(w))).rejects.toThrow();
    // Finished ones don't block a new request.
    await w.db.kysely
      .updateTable("agent_requests")
      .set({ state: "cancelled", cancel_reason: "requester" })
      .where("agent_id", "=", w.agentA)
      .execute();
    await insert(w, request(w));
    const all = await rows(w, "agent_requests", ["thread_id", w.thread]);
    expect(all.map((r) => r.state).sort()).toEqual(["cancelled", "pending", "pending"]);
  });

  it("lets exactly one of two concurrent claims win, and only the bound token", async () => {
    const w = await world(t.db(), t.clock);
    const r = request(w);
    await insert(w, r);
    // Agent B's token is a watcher too, but not this agent's: it never claims.
    expect(await claim(w, r.id, w.tokenB, T + 1)).toBe(false);
    const results = await Promise.all([
      claim(w, r.id, w.tokenA, T + 2),
      claim(w, r.id, w.tokenA, T + 2),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    // A lapsed claim may be taken again, still only by the bound token.
    const later = T + 2 + AGENT_REQUEST_TIMING.leaseMs;
    expect(await claim(w, r.id, w.tokenB, later)).toBe(false);
    expect(await claim(w, r.id, w.tokenA, later)).toBe(true);
    // Rebinding the agent to another token: the old token can't claim any more.
    await w.db.kysely
      .updateTable("agents")
      .set({ token_id: null, bound_at: null })
      .where("id", "=", w.agentB)
      .execute();
    await w.db.kysely
      .updateTable("agents")
      .set({ token_id: w.tokenB })
      .where("id", "=", w.agentA)
      .execute();
    const r2 = request(w, { agent_id: w.agentA, thread_id: w.thread, kind: "question" });
    await expect(insert(w, r2)).rejects.toThrow(); // r is still claimed for this thread
    const lapsed = later + AGENT_REQUEST_TIMING.leaseMs;
    expect(await claim(w, r.id, w.tokenA, lapsed)).toBe(false);
    expect(await claim(w, r.id, w.tokenB, lapsed)).toBe(true);
  });

  it("refuses claims of expired requests and of disabled agents", async () => {
    const w = await world(t.db(), t.clock);
    const r = request(w);
    await insert(w, r);
    expect(await claim(w, r.id, w.tokenA, r.expires_at)).toBe(false);
    await w.db.kysely
      .updateTable("agents")
      .set({ state: "disabled", disabled_at: T })
      .where("id", "=", w.agentA)
      .execute();
    expect(await claim(w, r.id, w.tokenA, T + 1)).toBe(false);
  });

  it("records one answer per request, however often done is retried", async () => {
    const w = await world(t.db(), t.clock);
    const r = request(w, { kind: "question" });
    await insert(w, r);
    expect(await claim(w, r.id, w.tokenA, T + 1)).toBe(true);
    const tries = await Promise.all([
      answer(w, r.id, w.tokenA, "Because the cache warmed."),
      answer(w, r.id, w.tokenA, "Because the cache warmed."),
    ]);
    expect(tries.filter((c) => c !== null)).toHaveLength(1);
    const replies = (await rows(w, "comments", ["thread_id", w.thread])).filter(
      (c) => c.parent_id !== null,
    );
    expect(replies).toHaveLength(1);
    // A second request can't point at the same reply.
    const other = request(w, {
      agent_id: w.agentB,
      state: "done",
      reply_comment_id: tries.find(Boolean) ?? null,
    });
    await expect(insert(w, other)).rejects.toThrow();
  });

  it("retries a request once, in its group, for its agent", async () => {
    const w = await world(t.db(), t.clock);
    const first = request(w, { state: "failed", agent_note: "timed out" });
    await insert(w, first);
    const retry = request(w, { group_id: first.group_id, retry_of: first.id, attempt: 2 });
    await insert(w, retry);
    // Not twice: a concurrent second retry hits the unique index.
    await w.db.kysely
      .updateTable("agent_requests")
      .set({ state: "cancelled", cancel_reason: "requester" })
      .where("id", "=", retry.id)
      .execute();
    await expect(
      insert(w, request(w, { group_id: first.group_id, retry_of: first.id, attempt: 2 })),
    ).rejects.toThrow();
    // Not in another group, nor for another agent.
    await expect(insert(w, request(w, { retry_of: retry.id, attempt: 3 }))).rejects.toThrow();
    await expect(
      insert(
        w,
        request(w, {
          group_id: first.group_id,
          agent_id: w.agentB,
          retry_of: retry.id,
          attempt: 3,
        }),
      ),
    ).rejects.toThrow();
    // The original is untouched: retrying never repeats or rewrites finished work.
    const [orig] = await rows(w, "agent_requests", ["id", first.id]);
    expect(orig?.state).toBe("failed");
  });

  it("binds a token to at most one agent and keeps names unique per owner", async () => {
    const w = await world(t.db(), t.clock);
    const k = w.db.kysely;
    const base: AgentsTable = {
      id: newId("agent"),
      owner_id: w.owner,
      name: "third",
      discoverable: "owner",
      state: "active",
      token_id: w.tokenA,
      bound_at: T,
      last_seen_at: null,
      created_at: T,
      updated_at: T,
      disabled_at: null,
    };
    await expect(k.insertInto("agents").values(base).execute()).rejects.toThrow();
    await expect(
      k
        .insertInto("agents")
        .values({ ...base, token_id: null, bound_at: null, name: "reviewer" })
        .execute(),
    ).rejects.toThrow();
    // Unbound agents don't collide on the token index; another owner may reuse a name.
    await k
      .insertInto("agents")
      .values({ ...base, token_id: null, bound_at: null })
      .execute();
    await k
      .insertInto("agents")
      .values({ ...base, id: newId("agent"), name: "fourth", token_id: null, bound_at: null })
      .execute();
    await k
      .insertInto("agents")
      .values({
        ...base,
        id: newId("agent"),
        owner_id: w.requester,
        name: "reviewer",
        token_id: null,
        bound_at: null,
      })
      .execute();
    const reviewers = (await rows(w, "agents", ["name", "reviewer"])).filter((a) =>
      [w.owner, w.requester].includes(a.owner_id as string),
    );
    expect(reviewers).toHaveLength(2);
  });
});
