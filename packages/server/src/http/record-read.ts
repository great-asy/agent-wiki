/**
 * Counting a read (D54, §18.6) from the two routes that are reads: the reader
 * shell `GET /p/:id[@n]` and a full `GET /pages/:id/rendition`. Called only
 * once the response is known to succeed and the caller passed `canRead`.
 *
 * Not counted: anonymous callers, browser prefetches (`Sec-Purpose: prefetch`,
 * or the older `Purpose: prefetch`), and requests sent with
 * `X-Awiki-Purpose: sync` (a KB mount fetching pages in bulk, §13.5).
 *
 * A read is one indexed insert that does nothing on conflict. If it fails the
 * read still succeeds: the error is logged without naming the page or the
 * person, and the read is not counted.
 */
import type { Actor } from "@awiki/core";
import type { Context } from "hono";
import { recordRead } from "../store/read-stats.js";
import { readCtx } from "../store/tx.js";
import type { AppDeps, AppEnv } from "./env.js";

const isPrefetch = (v: string | undefined) =>
  v
    ?.toLowerCase()
    .split(/[;,\s]+/)
    .includes("prefetch") === true;

/** Whether this request is one D54 counts, before looking at the response. */
export function countsAsRead(c: Context<AppEnv>, actor: Actor): actor is Actor & { kind: "user" } {
  if (actor.kind !== "user") return false;
  if (isPrefetch(c.req.header("Sec-Purpose")) || isPrefetch(c.req.header("Purpose"))) return false;
  return c.req.header("X-Awiki-Purpose")?.trim().toLowerCase() !== "sync";
}

export type ReadLog = (message: string) => void;
let log: ReadLog = (m) => console.error(m);
/** Tests replace the log to keep output quiet or to assert on it. */
export function setReadLog(next: ReadLog): void {
  log = next;
}

/** Records the read if it counts. Never throws. */
export async function countRead(
  c: Context<AppEnv>,
  deps: AppDeps,
  actor: Actor,
  pageId: string,
): Promise<void> {
  if (!countsAsRead(c, actor)) return;
  try {
    await recordRead(readCtx(deps.db, deps.clock), pageId, actor.userId);
  } catch (err) {
    log(`reads: could not record a read: ${(err as { code?: string }).code ?? "error"}`);
  }
}
