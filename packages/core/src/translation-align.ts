/**
 * Carrying a translation forward when the source changes (D57, "Alignment"):
 * the pure rule the server runs on every publish of a bilingual page that
 * doesn't send a whole new translation (a plain `awiki publish`, an accepted
 * merge proposal or suggestion). Each new segment gets the key, and the entry,
 * of the old segment it continues; freshness then follows from the entry's
 * `covers` alone (`translationStatus`), so nothing is ever marked stale by
 * position.
 *
 * 1. **Unchanged runs**: a diff of the two segment sequences (by kind and
 *    normalized text, `diffSequences` as for line diffs, D15) pairs equal
 *    segments in order.
 * 2. **Moves**: in what is left, a text found exactly once among the unpaired
 *    old segments and exactly once among the unpaired new ones is paired,
 *    wherever it moved. A move alone never makes a translation stale.
 * 3. **Changed runs**: each maximal run of n unpaired new segments, against
 *    the m unpaired old segments between the old places of its two paired
 *    neighbours (none when a move crossed them, so they count as inserted):
 *    - m = n: paired in order (an edit): the entry is kept as it was, and is
 *      `stale` because the text it covers is not the new text;
 *    - m = 0: inserted: `missing`;
 *    - n = 0: deleted: their entries are dropped from this version (earlier
 *      versions keep them, hard rule 5);
 *    - m = 1 < n (a split), m > 1 = n (a join), or both > 1 and different
 *      (regrouped): no guess. Every new segment of the run is `ambiguous`,
 *      with no translation and the run's old translations as `previous`, for
 *      an editor to redo (#224).
 * 4. **Keys**: a paired segment keeps its key; every other one gets the next
 *    unused `s<N>` in document order. Keys are never reused, so a comment's
 *    `segment` can't come to name another paragraph.
 *
 * Verbatim segments (code) take part in pairing, so their keys are stable too,
 * but never have an entry. Reference implementation of D57; where they
 * disagree, D57 wins.
 */
import { LineTable } from "./diff/lines.js";
import { diffSequences } from "./diff/sequence.js";
import type { Segment } from "./translation-segments.js";
import type { PreviousTranslation, TranslationDocument, TranslationSlot } from "./translations.js";

/** At most this many earlier translations are kept on one ambiguous segment. */
export const MAX_PREVIOUS = 20;

export interface CarryReport {
  /** New segments paired with an equal old one (in place or moved). */
  kept: number;
  moved: number;
  edited: number;
  inserted: number;
  deleted: number;
  /** New segments left `ambiguous` by a split, join or regrouping. */
  ambiguous: number;
}

export interface Carried {
  doc: TranslationDocument;
  /** For each new segment, the index of the old segment it continues, or null. */
  from: (number | null)[];
  report: CarryReport;
}

const id = (s: Segment) => `${s.kind}\u0000${s.text}`;

/** `doc` (a translation of `before`) carried over to `after` (D57, "Alignment"). */
export function carryTranslation(
  before: readonly Segment[],
  doc: TranslationDocument,
  after: readonly Segment[],
): Carried {
  const table = new LineTable();
  const a = table.intern(before.map(id));
  const b = table.intern(after.map(id));
  const from: (number | null)[] = after.map(() => null);
  const used = new Set<number>();
  const report: CarryReport = {
    kept: 0,
    moved: 0,
    edited: 0,
    inserted: 0,
    deleted: 0,
    ambiguous: 0,
  };

  // 1. unchanged runs
  for (const c of diffSequences(a, b)) {
    if (!c.equal) continue;
    for (let k = 0; k < c.aEnd - c.aStart; k++) {
      from[c.bStart + k] = c.aStart + k;
      used.add(c.aStart + k);
      report.kept++;
    }
  }

  // 2. moves: unique among the unpaired on both sides
  const count = (ids: Int32Array, paired: (i: number) => boolean) => {
    const m = new Map<number, number[]>();
    ids.forEach((v, i) => {
      if (!paired(i)) m.set(v, [...(m.get(v) ?? []), i]);
    });
    return m;
  };
  const oldFree = count(a, (i) => used.has(i));
  const newFree = count(b, (i) => from[i] !== null);
  for (const [v, js] of newFree) {
    const is = oldFree.get(v);
    if (js.length === 1 && is?.length === 1) {
      from[js[0] as number] = is[0] as number;
      used.add(is[0] as number);
      report.kept++;
      report.moved++;
    }
  }

  // 3. changed runs
  const slots: (TranslationSlot | null)[] = after.map((_, j) => {
    const i = from[j];
    return i === null || i === undefined ? null : (doc.segments[i] ?? null);
  });
  // A run is a maximal stretch of unpaired new segments; its candidates are the
  // unpaired old segments between the old places of the run's paired
  // neighbours (none when a move crossed them). Only text segments are paired
  // here: code that changed is new code, with a new key.
  const isText = (s: Segment | undefined) => s?.kind === "text";
  for (let j = 0; j < after.length; ) {
    if (from[j] !== null) {
      j++;
      continue;
    }
    const runStart = j;
    while (j < after.length && from[j] === null) j++;
    const lo = runStart > 0 ? (from[runStart - 1] as number) : -1;
    const hi = j < after.length ? (from[j] as number) : before.length;
    const olds: number[] = [];
    for (let i = lo + 1; i < hi; i++) {
      if (used.has(i)) continue;
      used.add(i);
      if (isText(before[i])) olds.push(i);
    }
    const news: number[] = [];
    for (let k = runStart; k < j; k++) if (isText(after[k])) news.push(k);
    if (news.length === 0) {
      report.deleted += olds.length;
    } else if (olds.length === 0) {
      report.inserted += news.length;
    } else if (olds.length === news.length) {
      news.forEach((j, k) => {
        const i = olds[k] as number;
        from[j] = i;
        slots[j] = doc.segments[i] ?? null;
        report.edited++;
      });
    } else {
      const previous: PreviousTranslation[] = [];
      for (const i of olds) {
        const old = doc.segments[i];
        if (old?.translation)
          previous.push({ text: old.translation.text, covers: old.translation.covers });
        else if (old) previous.push(...old.previous);
      }
      for (const j of news) {
        slots[j] = { key: "", translation: null, previous: previous.slice(0, MAX_PREVIOUS) };
        report.ambiguous++;
      }
    }
  }
  // Old text segments no run took (between crossed moves, or with no new neighbour).
  before.forEach((s, i) => {
    if (!used.has(i) && s.kind === "text") report.deleted++;
  });

  // 4. keys
  let next = doc.next_key;
  const segments = after.map((s, j): TranslationSlot => {
    const slot = slots[j];
    const kept = from[j] !== null && slot?.key ? slot.key : null;
    const key = kept ?? `s${next++}`;
    if (s.kind === "verbatim") return { key, translation: null, previous: [] };
    return slot ? { ...slot, key } : { key, translation: null, previous: [] };
  });
  return { doc: { ...doc, next_key: next, segments }, from, report };
}
