import {
  type Actor,
  accessLevel,
  type PageAccess,
  proposalViewDenial,
  readDenial,
} from "@awiki/core";
import type { Selectable } from "kysely";
import type { EventsTable } from "../db/schema.js";

type EventRow = Selectable<EventsTable>;

import type { Ctx } from "../store/context.js";
import { json } from "../store/context.js";
import { loadPageAccess, pageAccessMap } from "../store/pages.js";

/**
 * Choosing the events a receiver gets (§15.2, D37). Access is decided at
 * delivery, through the one read predicate (hard rule 6): an event goes out
 * only if the receiver can read its page now, or, for a deleted page, could
 * manage it (`readDenial` says `gone` exactly then).
 *
 * `access.*` events (D38) go further only to those who manage the page
 * (`accessLevel` is `manage`), and `access.decided` also to the requester
 * when it was approved: a rejection would confirm that the page exists.
 *
 * `merge_proposal.*` events (D55, amending D37) go only to those who may see
 * the proposal now (`proposalViewDenial`): the target's editors and the
 * fork's managers who can read it, never every reader of the target.
 */

/** Outbox fields kept for the audit trail and never sent to anyone (D55: `audit_actor`). */
const INTERNAL_FIELDS = ["audit_actor"] as const;

const isProposalEvent = (type: string) => type.startsWith("merge_proposal.");

/** The fork a proposal comes from, looked up once per selection (events never name it). */
function proposalForks(ctx: Ctx) {
  const cache = new Map<string, Promise<string | null>>();
  return (proposalId: unknown): Promise<string | null> => {
    if (typeof proposalId !== "string") return Promise.resolve(null);
    let p = cache.get(proposalId);
    if (!p) {
      p = ctx.q
        .selectFrom("merge_proposals")
        .select("fork_page_id")
        .where("id", "=", proposalId)
        .executeTakeFirst()
        .then((r) => r?.fork_page_id ?? null);
      cache.set(proposalId, p);
    }
    return p;
  };
}

/** An event as the API shows it (`Event`). */
export interface EventJson {
  id: string;
  seq: number;
  type: string;
  page: string | null;
  actor: string | null;
  created_at: number;
  data: Record<string, unknown>;
}

export interface Selected {
  items: EventJson[];
  /** The last outbox row looked at; pass it as `after` next time. */
  lastSeq: number;
  /** True when the outbox may hold more rows past `lastSeq`. */
  more: boolean;
}

const CHUNK = 200;
/** A poll looks at no more than this many rows, so it stays cheap. */
const MAX_SCAN = 2000;

export function eventJson(row: EventRow): EventJson {
  const data = json.parse<Record<string, unknown>>(row.payload);
  for (const k of INTERNAL_FIELDS) delete data[k];
  return {
    id: row.id,
    seq: Number(row.seq),
    type: row.type,
    page: row.page_id,
    actor: row.actor_id,
    created_at: row.created_at,
    data,
  };
}

/** Delivery checks per page, cached for one selection. */
export function deliverable(ctx: Ctx, actor: Actor, spaceId?: string | null) {
  const cache = new Map<string, Promise<PageAccess | null>>();
  const access = (pageId: string) => {
    let p = cache.get(pageId);
    if (!p) {
      p = loadPageAccess(ctx, actor, pageId).then((loaded) => loaded?.access ?? null);
      cache.set(pageId, p);
    }
    return p;
  };
  const forkOf = proposalForks(ctx);
  return async (row: EventRow): Promise<boolean> => {
    if (row.page_id === null) return false;
    const a = await access(row.page_id);
    if (!a || (spaceId && a.spaceId !== spaceId)) return false;
    if (isProposalEvent(row.type)) {
      const forkId = await forkOf(json.parse<Record<string, unknown>>(row.payload).proposal);
      if (forkId === null) return false;
      return proposalViewDenial(actor, a, await access(forkId)) === null;
    }
    const denial = readDenial(actor, a);
    if (denial !== null && denial.code !== "gone") return false;
    if (!row.type.startsWith("access.")) return true;
    if (accessLevel(actor, a) === "manage") return true;
    if (row.type !== "access.decided" || actor.kind !== "user") return false;
    const d = json.parse<Record<string, unknown>>(row.payload);
    return d.state === "approved" && d.requester === actor.userId;
  };
}

type Filter = (rows: EventRow[]) => Promise<(row: EventRow) => boolean>;

async function select(
  ctx: Ctx,
  actor: Actor,
  o: { after: number; limit: number; types: Set<string> | null; pageId?: string },
  relevant: Filter,
): Promise<Selected> {
  const can = deliverable(ctx, actor);
  const items: EventJson[] = [];
  let lastSeq = o.after;
  let scanned = 0;
  while (scanned < MAX_SCAN) {
    let q = ctx.q.selectFrom("events").selectAll().where("seq", ">", lastSeq);
    if (o.pageId) q = q.where("page_id", "=", o.pageId);
    const rows = await q.orderBy("seq").limit(CHUNK).execute();
    if (rows.length === 0) return { items, lastSeq, more: false };
    const keep = await relevant(rows);
    for (const row of rows) {
      scanned++;
      lastSeq = Number(row.seq);
      if (o.types && !o.types.has(row.type)) continue;
      if (!keep(row) || !(await can(row))) continue;
      items.push(eventJson(row));
      if (items.length >= o.limit) return { items, lastSeq, more: true };
    }
    if (rows.length < CHUNK) return { items, lastSeq, more: false };
  }
  return { items, lastSeq, more: true };
}

/** Every event about one page (the caller has checked `canRead` on it). */
export function selectPageEvents(
  ctx: Ctx,
  actor: Actor,
  o: { pageId: string; after: number; limit: number; types: Set<string> | null },
): Promise<Selected> {
  return select(ctx, actor, o, async () => () => true);
}

/**
 * Events relevant to `userId`: about pages they own or follow, threads they
 * started or replied in, naming them in `mentions`, or about a handoff that
 * targets them or that they asked for; never their own.
 */
export function selectMyEvents(
  ctx: Ctx,
  actor: Actor,
  userId: string,
  o: { after: number; limit: number; types: Set<string> | null },
): Promise<Selected> {
  return select(ctx, actor, o, async (rows) => {
    const others = rows.filter((r) => r.actor_id !== userId && r.page_id !== null);
    const pageIds = [...new Set(others.map((r) => r.page_id as string))];
    const data = new Map(others.map((r) => [r.id, json.parse<Record<string, unknown>>(r.payload)]));
    const threadIds = [
      ...new Set(
        [...data.values()].flatMap((d) => (typeof d.thread === "string" ? [d.thread] : [])),
      ),
    ];
    const handoffIds = [
      ...new Set(
        [...data.values()].flatMap((d) => (typeof d.handoff === "string" ? [d.handoff] : [])),
      ),
    ];
    const [owned, followed, joined, requested] = await Promise.all([
      pageIds.length === 0
        ? []
        : ctx.q
            .selectFrom("pages")
            .select("id")
            .where("id", "in", pageIds)
            .where("owner_id", "=", userId)
            .execute(),
      pageIds.length === 0
        ? []
        : ctx.q
            .selectFrom("subscriptions")
            .select("page_id")
            .where("user_id", "=", userId)
            .where("page_id", "in", pageIds)
            .execute(),
      threadIds.length === 0
        ? []
        : ctx.q
            .selectFrom("comments")
            .select("thread_id")
            .distinct()
            .where("thread_id", "in", threadIds)
            .where("author_id", "=", userId)
            .execute(),
      handoffIds.length === 0
        ? []
        : ctx.q
            .selectFrom("handoffs")
            .select("id")
            .where("id", "in", handoffIds)
            .where("requested_by", "=", userId)
            .execute(),
    ]);
    // D55 amends D37: the fork's managers get its proposal's events too.
    const proposalIds = [
      ...new Set(
        others.flatMap((r) => {
          const p = data.get(r.id)?.proposal;
          return isProposalEvent(r.type) && typeof p === "string" ? [p] : [];
        }),
      ),
    ];
    const forkRows =
      proposalIds.length === 0
        ? []
        : await ctx.q
            .selectFrom("merge_proposals")
            .select(["id", "fork_page_id"])
            .where("id", "in", proposalIds)
            .execute();
    const forkAccess = await pageAccessMap(
      ctx,
      actor,
      forkRows.map((r) => r.fork_page_id),
    );
    const managedForks = new Set(
      forkRows
        .filter((r) => {
          const f = forkAccess.get(r.fork_page_id);
          return f && readDenial(actor, f) === null && accessLevel(actor, f) === "manage";
        })
        .map((r) => r.id),
    );
    const asked = new Set(requested.map((r) => r.id));
    const mine = new Set([...owned.map((r) => r.id), ...followed.map((r) => r.page_id)]);
    const threads = new Set(joined.map((r) => r.thread_id));
    return (row) => {
      const d = data.get(row.id);
      if (!d) return false; // my own, or not about a page
      // Who gets these is decided at delivery: the page's managers, and the requester on approval.
      if (row.type.startsWith("access.")) return true;
      if (mine.has(row.page_id as string)) return true;
      // Whether they may see it is decided at delivery (`proposalViewDenial`).
      if (isProposalEvent(row.type)) return managedForks.has(d.proposal as string);
      if (typeof d.thread === "string" && threads.has(d.thread)) return true;
      if (d.target === userId) return true;
      if (typeof d.handoff === "string" && asked.has(d.handoff)) return true;
      return Array.isArray(d.mentions) && d.mentions.includes(userId);
    };
  });
}
