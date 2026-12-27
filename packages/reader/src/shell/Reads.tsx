import { useEffect, useState } from "preact/hooks";
import { type PageReads, pageReads } from "./api.js";

/**
 * The read counts as one line (D54): `5+ readers, 10+ reads in 30 days`, and
 * the week when it shows too. Numbers are rounded down to a multiple of 5, and
 * a window read by fewer than 6 people has none. Names nobody.
 */
export function readsLine(r: PageReads): string {
  const month = r.last_30_days;
  if (month.readers === null) return "Fewer than 6 readers in 30 days";
  const week = r.last_7_days;
  return (
    `${month.readers}+ readers, ${month.reads}+ reads in 30 days` +
    (week.readers === null ? "" : `; ${week.readers}+ readers in 7 days`)
  );
}

/** In the ⋯ menu's page info, fetched when the menu opens. Nothing while loading or on error. */
export function Reads({ pageId }: { pageId: string }) {
  const [reads, setReads] = useState<PageReads | null>(null);
  useEffect(() => {
    let live = true;
    pageReads(pageId)
      .then((r) => live && setReads(r))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [pageId]);
  if (!reads) return null;
  return (
    <>
      <br />
      <span class="reads" title={`UTC days up to ${reads.through}`}>
        {readsLine(reads)}
      </span>
    </>
  );
}
