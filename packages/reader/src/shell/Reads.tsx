import { readsSummary } from "@awiki/core";
import { useEffect, useState } from "preact/hooks";
import { type PageReads, pageReads } from "./api.js";

/**
 * The read counts (D54) in the words `awiki reads` uses (core's
 * `readsSummary`): both windows, each with readers and reads or "not shown",
 * then why a window may be hidden when one is. Names nobody.
 */
export function readsLines(r: PageReads): { counts: string; note: string | null; span: string } {
  const s = readsSummary(r);
  return {
    counts: s.windows.map((w) => `${w.label}: ${w.text}`).join("; "),
    note: s.note,
    span: s.span,
  };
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
  const l = readsLines(reads);
  return (
    <>
      <br />
      <span class="reads" title={l.span}>
        {l.counts}
      </span>
      {l.note && (
        <>
          <br />
          <span class="reads-note">{l.note}</span>
        </>
      )}
    </>
  );
}
