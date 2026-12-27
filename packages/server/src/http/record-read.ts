/**
 * Counting a read (D54, §18.6) from the two routes that are reads: the reader
 * shell `GET /p/:id[@n]` and a full `GET /pages/:id/rendition`. Called only
 * once the response is known to succeed and the caller passed `canRead`.
 *
 * Not counted: anonymous callers, `HEAD` requests, browser prefetches
 * (`Sec-Purpose: prefetch`, or the older `Purpose: prefetch`), and requests
 * sent with `X-Awiki-Purpose: sync` (a KB mount fetching pages in bulk, §13.5).
 *
 * The read path doesn't wait for the write. `ReadRecorder.record` stamps the
 * UTC day when the request is served and writes the row in the background, so
 * opening a page never queues behind a fold, a cleanup or a publish holding
 * SQLite's one connection. `idle()` waits for the writes started so far (tests,
 * and shutdown through `close()`, which runs before the database closes). If a
 * write fails the read has already succeeded: the error is logged without
 * naming the page or the person, and the read is not counted.
 */
import type { Actor } from "@awiki/core";
import type { Context } from "hono";
import type { Db } from "../db/connect.js";
import { recordRead } from "../store/read-stats.js";
import { type Clock, readCtx } from "../store/tx.js";
import type { AppDeps, AppEnv } from "./env.js";

const isPrefetch = (v: string | undefined) =>
  v
    ?.toLowerCase()
    .split(/[;,\s]+/)
    .includes("prefetch") === true;

/** Whether this request is one D54 counts, before looking at the response. */
export function countsAsRead(c: Context<AppEnv>, actor: Actor): actor is Actor & { kind: "user" } {
  if (actor.kind !== "user") return false;
  // `HEAD /p/:id` is routed to the GET handler but opens nothing (link checkers, monitors).
  if (c.req.method !== "GET") return false;
  if (isPrefetch(c.req.header("Sec-Purpose")) || isPrefetch(c.req.header("Purpose"))) return false;
  return c.req.header("X-Awiki-Purpose")?.trim().toLowerCase() !== "sync";
}

export type ReadLog = (message: string) => void;
let log: ReadLog = (m) => console.error(m);
/** Tests replace the log to keep output quiet or to assert on it. */
export function setReadLog(next: ReadLog): void {
  log = next;
}

/**
 * Writes waiting at once before new reads are dropped instead of queued: a
 * stalled database must not grow memory without bound. Each one is a single
 * primary-key insert, so the backlog only gets here when the database is
 * stuck, and a dropped read costs at most one reader-day.
 */
export const MAX_PENDING_READS = 1000;

/** Records reads in the background, one per request that counts. */
export class ReadRecorder {
  private readonly pending = new Set<Promise<void>>();
  private closed = false;
  private dropping = false;

  constructor(private readonly deps: { db: Db; clock?: Clock | undefined }) {}

  /** Starts recording that `userId` read `pageId` now. Never throws, never waits. */
  record(pageId: string, userId: string): void {
    if (this.closed) return;
    if (this.pending.size >= MAX_PENDING_READS) {
      if (!this.dropping) log("reads: too many reads waiting to be recorded; not counting some");
      this.dropping = true;
      return;
    }
    this.dropping = false;
    // The day is the one the read was served on, not the one the write lands on.
    const at = (this.deps.clock ?? { now: Date.now }).now();
    const write = recordRead(readCtx(this.deps.db, { now: () => at }), pageId, userId).then(
      () => {},
      (err: unknown) => {
        log(`reads: could not record a read: ${(err as { code?: string }).code ?? "error"}`);
      },
    );
    this.pending.add(write);
    void write.finally(() => this.pending.delete(write));
  }

  /** Resolves once no write is in flight: those started before the call, and any started meanwhile. */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  /** Stops taking reads and waits for the ones in flight; run before the database closes. */
  async close(): Promise<void> {
    this.closed = true;
    await this.idle();
  }
}

/** Records the read if it counts. Never throws, and doesn't wait for the write. */
export function countRead(c: Context<AppEnv>, deps: AppDeps, actor: Actor, pageId: string): void {
  if (!countsAsRead(c, actor)) return;
  deps.reads?.record(pageId, actor.userId);
}
