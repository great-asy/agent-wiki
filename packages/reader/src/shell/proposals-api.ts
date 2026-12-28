import { ApiError, apiError, call } from "./api.js";

/**
 * Merge proposal calls the shell makes (D55, §7.10). Notes, titles, diffs and
 * bodies are written by people: render them as text only. The server checks
 * every permission again; these only decide what to offer.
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

/** One side of a conflict region (`MergeConflictSide`): 1-based start, lines without terminators. */
export interface ConflictSide {
  start: number;
  lines: string[];
}

export interface Comparison {
  proposal: string;
  base: { id: string; number: number };
  live: { id: string; number: number };
  head: { id: string; number: number };
  status: "fast_forward" | "clean" | "conflict" | "unchanged";
  changes: string;
  conflicts: { base: ConflictSide; live: ConflictSide; head: ConflictSide }[];
  title: { merged: string | null; conflict: boolean };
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

/**
 * The three-way merge with diff3 markers (`content?which=merged`, what `awiki
 * proposal pull --merged` saves), with the head and live version it was made
 * from (its headers), so it can be checked against the comparison it is
 * resolved with.
 */
export async function mergedContent(
  id: string,
): Promise<{ text: string; head: string | null; live: string | null }> {
  let res: Response;
  try {
    res = await fetch(`/api/v1/merge-proposals/${enc(id)}/content?which=merged`, {
      credentials: "same-origin",
    });
  } catch {
    throw new ApiError("network", "Couldn't reach the server. Check your connection.", null);
  }
  if (!res.ok)
    throw apiError(res.status, (await res.json().catch(() => null)) as Record<string, unknown>);
  return {
    text: await res.text(),
    head: res.headers.get("X-Awiki-Version"),
    live: res.headers.get("X-Awiki-Live-Version"),
  };
}

export interface AcceptResult {
  proposal: Proposal;
  version: { number: number } | null;
  unchanged: boolean;
  missing_assets?: string[];
}

/**
 * Accepts exactly the head and live version that were reviewed (`stale_head`,
 * `stale_base` otherwise). With `content`, that body (the reviewer's
 * resolution) is published as it is; `title` settles a title both sides
 * changed. The same as `awiki proposal accept --head --base [--file] [--title]`.
 */
export function accept(
  c: Comparison,
  k: string,
  resolved: { content?: string; title?: string } = {},
) {
  return call<AcceptResult>(
    "POST",
    `/merge-proposals/${enc(c.proposal)}/accept`,
    { head: c.head.id, base_version: c.live.id, ...resolved },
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
