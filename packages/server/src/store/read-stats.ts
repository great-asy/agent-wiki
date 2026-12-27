/**
 * Read stats (D54, §18.6): who read which page on which UTC day, the hourly
 * fold into daily counts, the fold's progress (`through`) and the counts
 * `GET /pages/:id/reads` shows.
 *
 * - `recordRead` writes at most one `page_readers` row per page, UTC day and
 *   person: the primary key is the rule, so a repeat the same day changes
 *   nothing and a visit on another UTC day adds a reader-day.
 * - `foldDay` recomputes one day's `page_reads` rows from `page_readers` as an
 *   upsert, so folding a day again picks up a read written after it was first
 *   folded.
 * - `through` (the last day the fold has finished) is kept in a marker row of
 *   the jobs table (key `read_fold:through`), so every instance sees it and it
 *   survives restarts without a new table. It only ever moves forward.
 * - `pageReadCounts` gives the same answer to every caller: a window shows only
 *   when at least 6 different people read the page in it, and then both
 *   numbers rounded down to a multiple of 5; otherwise both are null.
 *
 * Nothing here returns a `page_readers` row or a user id (hard rule 9, D54).
 */
import { newId } from "@awiki/core";
import { sql } from "kysely";
import type { Ctx } from "./context.js";

export const DAY_MS = 86_400_000;
/** A day is folded only once it has been over for this long (D54, §18.6). */
export const FOLD_GRACE_MS = 60 * 60_000;
/** Different people a window needs before it shows, everyone counted (D54). */
export const MIN_READERS = 6;
/** Shown numbers are rounded down to a multiple of this (D54). */
export const READ_STEP = 5;
/** The marker row in `jobs` that records `through`; never queued, never run. */
export const READ_FOLD_MARK_KEY = "read_fold:through";
export const READ_FOLD_MARK_TYPE = "read_fold_through";

/** The UTC day number of `ms`: floor(ms / 86 400 000). */
export const dayOf = (ms: number) => Math.floor(ms / DAY_MS);

/** `YYYY-MM-DD` of a UTC day number. */
export const dayDate = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);

/** Whether `day` has been over for the fold's hour of grace at `now`. */
export const foldable = (now: number, day: number) => now >= (day + 1) * DAY_MS + FOLD_GRACE_MS;

/** The latest day that may be folded at `now`: yesterday from 01:00 UTC, the day before until then. */
export const latestFoldable = (now: number) => dayOf(now - FOLD_GRACE_MS) - 1;

/**
 * Records that `userId` read `pageId` at the context's time. Returns whether
 * this read added a reader-day (false for a repeat on the same UTC day).
 */
export async function recordRead(ctx: Ctx, pageId: string, userId: string): Promise<boolean> {
  const r = await ctx.q
    .insertInto("page_readers")
    .values({ page_id: pageId, day: dayOf(ctx.now()), user_id: userId })
    .onConflict((oc) => oc.columns(["page_id", "day", "user_id"]).doNothing())
    .executeTakeFirst();
  return Number(r.numInsertedOrUpdatedRows ?? 0) > 0;
}

/**
 * Recomputes `day`'s `page_reads` rows from `page_readers` in one statement:
 * one row per page that anyone read that day, `readers` being that day's
 * people (each counts once a day, so also its reads). An upsert, never
 * insert-if-absent, so a late read is picked up on the next fold.
 */
export async function foldDay(ctx: Ctx, day: number): Promise<void> {
  await ctx.q
    .insertInto("page_reads")
    .columns(["page_id", "day", "readers"])
    .expression((eb) =>
      eb
        .selectFrom("page_readers")
        .select((s) => [
          "page_id",
          sql<number>`${sql.lit(day)}`.as("day"),
          s.fn.countAll<number>().as("readers"),
        ])
        .where("day", "=", day)
        .groupBy("page_id")
        // The same order in every run, so two overlapping folds lock rows alike (no deadlock).
        .orderBy("page_id"),
    )
    .onConflict((oc) =>
      oc.columns(["page_id", "day"]).doUpdateSet((eb) => ({ readers: eb.ref("excluded.readers") })),
    )
    .execute();
}

/** The last day the fold has finished, as recorded; null before the first fold. */
export async function foldedThrough(ctx: Ctx): Promise<number | null> {
  const row = await ctx.q
    .selectFrom("jobs")
    .select("payload")
    .where("key", "=", READ_FOLD_MARK_KEY)
    .executeTakeFirst();
  return row ? parseMark(row.payload) : null;
}

function parseMark(payload: string): number | null {
  try {
    const v = (JSON.parse(payload) as { through?: unknown } | null)?.through;
    return typeof v === "number" && Number.isInteger(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Records that every day up to `day` is folded. Never moves `through` back:
 * a slower run that finishes after a faster one leaves the later day. The
 * update compares the payload it read, so two runs racing can't undo each
 * other; one that loses rereads and tries again.
 */
export async function markFolded(ctx: Ctx, day: number): Promise<void> {
  const now = ctx.now();
  const payload = JSON.stringify({ through: day });
  await ctx.q
    .insertInto("jobs")
    .values({
      id: newId("job"),
      key: READ_FOLD_MARK_KEY,
      type: READ_FOLD_MARK_TYPE,
      payload,
      // `done`: the worker never claims it, and it isn't queue depth (/metrics).
      state: "done",
      attempts: 0,
      run_after: now,
      locked_until: null,
      last_error: null,
      created_at: now,
      updated_at: now,
    })
    .onConflict((oc) => oc.column("key").doNothing())
    .execute();
  for (let i = 0; i < 5; i++) {
    const row = await ctx.q
      .selectFrom("jobs")
      .select("payload")
      .where("key", "=", READ_FOLD_MARK_KEY)
      .executeTakeFirst();
    if (!row) return; // deleted under us; the next run writes it again
    const current = parseMark(row.payload);
    const next = current === null ? day : Math.max(current, day);
    const r = await ctx.q
      .updateTable("jobs")
      .set({ payload: JSON.stringify({ through: next }), updated_at: now })
      .where("key", "=", READ_FOLD_MARK_KEY)
      .where("payload", "=", row.payload)
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) > 0) return;
  }
  throw new Error("read fold: could not record how far it got");
}

/**
 * `through` as the counts and the cleanup use it: the last day that is both
 * over and folded, never today (D54). Null before the first fold.
 */
export async function readsThrough(ctx: Ctx): Promise<number | null> {
  const folded = await foldedThrough(ctx);
  return folded === null ? null : Math.min(dayOf(ctx.now()) - 1, folded);
}

export type ReadWindow = { readers: number; reads: number } | { readers: null; reads: null };

export interface PageReadCounts {
  /** The last day counted; when nothing has been folded yet, the day before yesterday. */
  through: number;
  last_7_days: ReadWindow;
  last_30_days: ReadWindow;
}

const HIDDEN: ReadWindow = { readers: null, reads: null };
const step = (n: number) => Math.floor(n / READ_STEP) * READ_STEP;

/** Shown whole or not at all, rounded down (D54). Takes no caller: every caller gets the same. */
export function shownWindow(exact: { readers: number; reads: number }): ReadWindow {
  return exact.readers >= MIN_READERS
    ? { readers: step(exact.readers), reads: step(exact.reads) }
    : HIDDEN;
}

/**
 * The exact numbers under the 7- and 30-day windows ending at `through`:
 * distinct people from `page_readers`, reader-days from `page_reads`, with
 * the people capped at the reader-days (`consistent`, below).
 */
export async function exactReadCounts(ctx: Ctx, pageId: string, through: number) {
  const from30 = through - 29;
  const from7 = through - 6;
  const people = await ctx.q
    .selectFrom("page_readers")
    .select([
      sql<number | string>`count(distinct case when day >= ${sql.lit(from7)} then user_id end)`.as(
        "r7",
      ),
      sql<number | string>`count(distinct user_id)`.as("r30"),
    ])
    .where("page_id", "=", pageId)
    .where("day", ">=", from30)
    .where("day", "<=", through)
    .executeTakeFirstOrThrow();
  const days = await ctx.q
    .selectFrom("page_reads")
    .select([
      sql<
        number | string | null
      >`sum(case when day >= ${sql.lit(from7)} then readers else 0 end)`.as("d7"),
      sql<number | string | null>`sum(readers)`.as("d30"),
    ])
    .where("page_id", "=", pageId)
    .where("day", ">=", from30)
    .where("day", "<=", through)
    .executeTakeFirstOrThrow();
  return {
    last_7_days: consistent(Number(people.r7), Number(days.d7 ?? 0)),
    last_30_days: consistent(Number(people.r30), Number(days.d30 ?? 0)),
  };
}

/**
 * `reads ≥ readers` between folds too. A late read (a slow clock, a request
 * in flight over midnight) can land on a day up to `through` that is already
 * folded: it adds a person to `page_readers` at once, but its reader-day only
 * reaches `page_reads` with the next fold. Until then `readers` is capped at
 * `reads`, and the threshold applies to the capped number, so the window
 * waits for the fold like the reads do. Both inputs are the same for every
 * caller, and `reads` is shown anyway, so the cap reveals nothing new.
 */
const consistent = (readers: number, reads: number) => ({
  readers: Math.min(readers, reads),
  reads,
});

/**
 * The counts for a page whose `canRead` the caller has passed. Before the
 * first fold there is nothing to count: `through` is the day before
 * yesterday (the latest it could be) and both windows are hidden.
 */
export async function pageReadCounts(ctx: Ctx, pageId: string): Promise<PageReadCounts> {
  const through = await readsThrough(ctx);
  if (through === null)
    return { through: dayOf(ctx.now()) - 2, last_7_days: HIDDEN, last_30_days: HIDDEN };
  const exact = await exactReadCounts(ctx, pageId, through);
  return {
    through,
    last_7_days: shownWindow(exact.last_7_days),
    last_30_days: shownWindow(exact.last_30_days),
  };
}
