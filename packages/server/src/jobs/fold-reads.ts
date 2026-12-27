/**
 * The hourly read fold (D54, §18.6): turns `page_readers` into the daily
 * counts of `page_reads` and records how far it got (`through`).
 *
 * A day is folded once it has been over for an hour (more than clock skew
 * between instances plus the longest request). Each run refolds every day
 * after the last folded one and the day before it, up to the latest foldable
 * day, each as an upsert recomputed from `page_readers`; so a read written
 * after its day was first folded is picked up by the next run. `through`
 * moves only once every day up to it has been folded in this run.
 *
 * Runs as the `read_fold` job, keyed by UTC hour like `cleanup`
 * (`read_fold:2026-12-27T10`), so however many instances schedule it each
 * hour runs once; the worker's lease covers restarts. Two runs that overlap
 * anyway (a lost lease) write the same rows, and `through` never moves back.
 *
 * Logs carry counts only, never page ids or titles (hard rule 9).
 */
import type { Db } from "../db/connect.js";
import { foldDay, foldedThrough, latestFoldable, markFolded } from "../store/read-stats.js";
import { type Clock, readCtx, transaction } from "../store/tx.js";
import type { JobHandler } from "./worker.js";

export const READ_FOLD_JOB = "read_fold";
/** No window reaches further back than 30 days, so a fold far behind catches up only those. */
const MAX_DAYS = 30;

export interface ReadFoldOptions {
  db: Db;
  clock?: Clock;
  signal?: AbortSignal;
  /** Called inside each day's transaction before it commits (tests). */
  duringDay?: (day: number) => void | Promise<void>;
}

export interface ReadFoldResult {
  /** The days folded in this run, oldest first. */
  days: number[];
  /** `through` as recorded after the run. */
  through: number | null;
}

function stopIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new Error("read fold aborted");
}

/** The days a run at `now` folds, given the recorded `through`. */
export function foldRange(now: number, folded: number | null): number[] {
  const latest = latestFoldable(now);
  const first = Math.max(
    latest - (MAX_DAYS - 1),
    folded === null ? latest - (MAX_DAYS - 1) : Math.min(folded, latest - 1),
  );
  const days: number[] = [];
  for (let d = Math.max(0, first); d <= latest; d++) days.push(d);
  return days;
}

/** One run. Throws if aborted; days committed before stay folded, `through` doesn't move. */
export async function runReadFold(o: ReadFoldOptions): Promise<ReadFoldResult> {
  const clock = o.clock ?? { now: Date.now };
  const now = clock.now();
  const days = foldRange(now, await foldedThrough(readCtx(o.db, clock)));
  for (const day of days) {
    stopIfAborted(o.signal);
    await transaction(
      o.db,
      async (tx) => {
        await foldDay(tx, day);
        await o.duringDay?.(day);
        stopIfAborted(o.signal);
      },
      clock,
    );
  }
  const last = days[days.length - 1];
  if (last !== undefined) {
    stopIfAborted(o.signal);
    await transaction(o.db, (tx) => markFolded(tx, last), clock);
  }
  return { days, through: await foldedThrough(readCtx(o.db, clock)) };
}

/** The `read_fold` job handler. The payload is ignored; the key names the hour. */
export function readFoldHandler(db: Db, clock: Clock): JobHandler {
  return {
    // Retried at the next hour anyway; a few quick retries cover a busy database.
    maxAttempts: 3,
    async run(_payload, job) {
      await runReadFold({ db, clock, signal: job.signal });
    },
  };
}
