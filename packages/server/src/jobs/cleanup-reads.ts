/**
 * Retention of read stats (§18.4, D54), one step of the hourly cleanup.
 *
 * Both `page_readers` (who read which page on which UTC day) and `page_reads`
 * (the daily counts) are kept only as long as a window can still show them:
 * the 30 finished days ending at `through`, plus the fold's lag. `through` is
 * yesterday once the fold has written it and the day before until then (the
 * fold waits an hour after midnight, and its refold of the day before is a
 * day the window already covers). So with the fold on time, the oldest day
 * any window needs is today − 31 (`through` = today − 2: days today − 31 to
 * today − 2), and a row is deleted once its day is before that:
 *
 *     day < today − 31            (`today` is the cleanup's UTC day number)
 *
 * A row of day d is kept on day d + 31 and deleted from day d + 32 on. When
 * the fold is further behind, the window ending at `through` reaches back to
 * `through` − 29, and nothing in it is deleted: the cutoff becomes
 * min(today − 31, through − 29). `through` is what the hourly read fold has
 * recorded (`readsThrough`, fold-reads.ts); before the first fold there is
 * none and the cleanup uses today − 31.
 */
import type { Ctx } from "../store/context.js";

const DAY_MS = 86_400_000;
/** The longest window (`last_30_days`) covers `through` and the 29 days before it. */
const WINDOW_DAYS = 30;
/** How far before today the oldest kept day is: the window, plus yesterday until it is folded. */
export const READ_STATS_KEEP_DAYS = WINDOW_DAYS + 1;

/** The first UTC day number kept: rows with `day <` this are deleted. */
export function readStatsCutoff(nowMs: number, through: number | null = null): number {
  const cutoff = Math.floor(nowMs / DAY_MS) - READ_STATS_KEEP_DAYS;
  return through === null ? cutoff : Math.min(cutoff, through - (WINDOW_DAYS - 1));
}

const deleted = (r: { numDeletedRows: bigint }) => Number(r.numDeletedRows);

/** Deletes up to `limit` per-person read records before `cutoff` (oldest-day index). */
export async function deleteOldPageReaders(tx: Ctx, cutoff: number, limit: number) {
  return deleted(
    await tx.q
      .deleteFrom("page_readers")
      .where((eb) =>
        eb(
          eb.refTuple("page_id", "day", "user_id"),
          "in",
          eb
            .selectFrom("page_readers")
            .select(["page_id", "day", "user_id"])
            .where("day", "<", cutoff)
            .limit(limit)
            .$asTuple("page_id", "day", "user_id"),
        ),
      )
      .executeTakeFirst(),
  );
}

/** Deletes up to `limit` daily counts before `cutoff` (oldest-day index). */
export async function deleteOldPageReads(tx: Ctx, cutoff: number, limit: number) {
  return deleted(
    await tx.q
      .deleteFrom("page_reads")
      .where((eb) =>
        eb(
          eb.refTuple("page_id", "day"),
          "in",
          eb
            .selectFrom("page_reads")
            .select(["page_id", "day"])
            .where("day", "<", cutoff)
            .limit(limit)
            .$asTuple("page_id", "day"),
        ),
      )
      .executeTakeFirst(),
  );
}
