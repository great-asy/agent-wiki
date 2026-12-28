import { call } from "./api.js";

/**
 * Merge proposal calls the shell makes (D55, §7.10). Notes, titles and diffs
 * are written by people: render them as text only. The server checks every
 * permission again; these only decide what to offer.
 */
export interface Proposal {
  id: string;
  state: "open" | "accepted" | "rejected" | "withdrawn";
  head: { id: string; number: number; title: string | null };
  base: { id: string; number: number };
  proposed_by: { handle: string; display_name: string } | null;
  note: string | null;
  result: { id: string; number: number } | null;
  created_at: number;
}

export interface Comparison {
  proposal: string;
  base: { id: string; number: number };
  live: { id: string; number: number };
  head: { id: string; number: number };
  status: "fast_forward" | "clean" | "conflict" | "unchanged";
  changes: string;
  conflicts: unknown[];
}

const enc = encodeURIComponent;
const key = (k: string) => ({ "Idempotency-Key": k });

/** Proposes the fork's version on screen; `k` is the same for every try of one click. */
export function propose(forkId: string, head: string, note: string, k: string) {
  const body = note.trim() ? { head, note: note.trim() } : { head };
  return call<{ proposal: Proposal }>(
    "POST",
    `/pages/${enc(forkId)}/merge-proposals`,
    body,
    key(k),
  );
}

/** Open proposals for this page, as its editor (the first 20). */
export async function openProposals(pageId: string): Promise<Proposal[]> {
  const out = await call<{ items: Proposal[] }>(
    "GET",
    `/pages/${enc(pageId)}/merge-proposals?as=target&state=open&limit=20`,
  );
  return out.items;
}

export function compare(id: string): Promise<Comparison> {
  return call("GET", `/merge-proposals/${enc(id)}/compare`);
}

/** Accepts exactly the head and live version that were reviewed (stale_head / stale_base otherwise). */
export function accept(c: Comparison, k: string) {
  return call<{ proposal: Proposal; version: { number: number } | null; unchanged: boolean }>(
    "POST",
    `/merge-proposals/${enc(c.proposal)}/accept`,
    { head: c.head.id, base_version: c.live.id },
    key(k),
  );
}

export function reject(c: Comparison, k: string) {
  return call<{ proposal: Proposal }>(
    "POST",
    `/merge-proposals/${enc(c.proposal)}/reject`,
    { head: c.head.id },
    key(k),
  );
}
