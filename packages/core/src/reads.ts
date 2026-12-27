/**
 * How read counts (D54, `GET /pages/:id/reads`) are put into words, shared by
 * `awiki reads` and the reader's ⋯ menu so both say the same thing.
 *
 * Both windows are always given, each with both numbers or "not shown". A
 * hidden window isn't explained as "fewer than 6 readers": it is also what a
 * page gets before the first fold, or when it was published after the last
 * counted day, however many people opened it. So the note says only what has
 * to be true for a count to show, which holds in every case.
 */

/** A read-count window: both numbers (multiples of 5), or both null when not shown. */
export type ReadWindow = { readers: number; reads: number } | { readers: null; reads: null };

export interface ReadCounts {
  /** `YYYY-MM-DD`, the last UTC day counted. */
  through: string;
  last_7_days: ReadWindow;
  last_30_days: ReadWindow;
}

/** `5+ readers, 10+ reads` (shown numbers are rounded down to a multiple of 5), or `not shown`. */
export function readWindowText(w: ReadWindow): string {
  return w.readers === null ? "not shown" : `${w.readers}+ readers, ${w.reads}+ reads`;
}

/** Why a window may be hidden, given whenever one is. Never suggests how many read it. */
export function readsNotShownNote(through: string): string {
  return `Not shown: a count appears only once 6 or more people have read the page in that window, on UTC days that are over and counted (up to ${through}).`;
}

export interface ReadsSummary {
  /** `UTC days up to <through>`. */
  span: string;
  /** The two windows, the week first. */
  windows: Array<{ label: "last 7 days" | "last 30 days"; text: string }>;
  /** Set when a window is not shown. */
  note: string | null;
}

export function readsSummary(r: ReadCounts): ReadsSummary {
  const hidden = r.last_7_days.readers === null || r.last_30_days.readers === null;
  return {
    span: `UTC days up to ${r.through}`,
    windows: [
      { label: "last 7 days", text: readWindowText(r.last_7_days) },
      { label: "last 30 days", text: readWindowText(r.last_30_days) },
    ],
    note: hidden ? readsNotShownNote(r.through) : null,
  };
}
