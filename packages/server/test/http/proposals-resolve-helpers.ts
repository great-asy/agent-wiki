import { type ConflictPick, proposalMarkerLabels, resolveMerge, splitMerge } from "@awiki/core";
import { expect } from "vitest";
import type { useProposals } from "./proposals-helpers.js";
import type { SharingPerson } from "./sharing-helpers.js";

/**
 * The two ways a reviewer resolves a conflicting proposal (#234), over HTTP:
 * the reader's (compare, the merge split into regions, one pick each) and the
 * CLI's (`pull --merged`, edit the marker blocks in the file, `accept --file`).
 */
export function useResolve(fx: ReturnType<typeof useProposals>) {
  const { ok, compare, content } = fx;

  /** What the reader does: `Resolve.tsx`, with `bodyEnds` for a conflict at the end. */
  async function resolve(p: SharingPerson, mp: string, target: string, picks: ConflictPick[]) {
    const cmp = ok(await compare(p, mp));
    const merged = await content(p, mp, "?which=merged");
    expect(merged.status).toBe(200);
    expect(merged.headers.get("X-Awiki-Version")).toBe(cmp.head.id);
    expect(merged.headers.get("X-Awiki-Live-Version")).toBe(cmp.live.id);
    const expected = cmp.conflicts.map((r: Record<string, { lines: string[] }>) => ({
      ours: r.live?.lines ?? [],
      base: r.base?.lines ?? [],
      theirs: r.head?.lines ?? [],
    }));
    const labels = proposalMarkerLabels(mp, {
      live: cmp.live.number,
      base: cmp.base.number,
      head: cmp.head.number,
    });
    const live = await p.as("GET", `/api/v1/pages/${target}/content?version=${cmp.live.id}`);
    const head = await content(p, mp, "?which=head");
    expect(live.headers.get("X-Awiki-Version")).toBe(cmp.live.id);
    expect(head.headers.get("X-Awiki-Version")).toBe(cmp.head.id);
    const ends = (t: string) => t === "" || t.endsWith("\n");
    const parts = splitMerge(merged.text, expected, {
      labels,
      ends: { ours: ends(live.text), theirs: ends(head.text) },
    });
    expect(parts).not.toBeNull();
    return { cmp, body: resolveMerge(parts ?? [], picks) as string };
  }

  /**
   * What a person does with the CLI's merged file: each marker block replaced
   * by the side they keep, by hand, without core's region code.
   */
  async function editPulled(p: SharingPerson, mp: string, keep: ("target" | "proposal")[]) {
    const cmp = ok(await compare(p, mp));
    const merged = await content(p, mp, "?which=merged");
    let i = 0;
    const text = merged.text.replace(
      /^<{7} target v\d+\n([\s\S]*?)^\|{7} base v\d+\n[\s\S]*?^={7}\n([\s\S]*?)^>{7} proposal \S+ v\d+\n/gm,
      (_all: string, ours: string, theirs: string) => (keep[i++] === "target" ? ours : theirs),
    );
    expect(i).toBe(keep.length);
    return { cmp, text };
  }

  return { resolve, editPulled };
}
