import type { PageKind } from "../input.js";
import { ApiError, apiError, call } from "./api.js";

/**
 * Merge proposal calls the shell makes (D55, §7.10). Notes, titles, diffs and
 * bodies are written by people: render them as text only. The server checks
 * every permission again; these only decide what to offer.
 */
export interface Proposal {
  id: string;
  state: "open" | "accepted" | "rejected" | "withdrawn";
  head: { id: string; number: number; kind: PageKind; title: string | null };
  base: { id: string; number: number; on?: "target" | "fork" };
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
  base: { id: string; number: number; on: "target" | "fork" };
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

/** The proposal as it is now (its head may have moved since the list was loaded). */
export function getProposal(id: string): Promise<Proposal> {
  return call("GET", `/merge-proposals/${enc(id)}`);
}

/** A version's kind (`GET /pages/{id}?version=`); older servers without one: `html`. */
export async function versionKind(pageId: string, versionId: string): Promise<PageKind> {
  const got = await call<{ version: { kind?: PageKind } }>(
    "GET",
    `/pages/${enc(pageId)}?version=${enc(versionId)}`,
  );
  return got.version.kind ?? "html";
}

/** The kinds the merge is of, as the server's `mergeField` takes them; `base` null when unknown. */
export interface MergeKinds {
  base: PageKind | null;
  live: PageKind;
  head: PageKind;
}

/**
 * The kinds of the base, the target's live version and the head. `MergeComparison`
 * has no kind (only `title`), so they are looked up: the live version and a
 * base on the target from the page; a base on the fork is the head of an
 * accepted proposal from it (D55), whose `head.kind` stays shown. Null when it
 * can't be found.
 */
export async function mergeKinds(
  targetId: string,
  c: Comparison,
  p: Proposal,
): Promise<MergeKinds> {
  const base = async (): Promise<PageKind | null> => {
    try {
      if (c.base.on === "target") return await versionKind(targetId, c.base.id);
      const done = await call<{ items: Proposal[] }>(
        "GET",
        `/pages/${enc(targetId)}/merge-proposals?as=target&state=accepted&limit=200`,
      );
      return done.items.find((x) => x.head.id === c.base.id)?.head.kind ?? null;
    } catch {
      return null;
    }
  };
  const [b, live] = await Promise.all([base(), versionKind(targetId, c.live.id)]);
  return { base: b, live, head: p.head.kind };
}

/**
 * Whether the kind conflicts (both sides changed it, differently), as the
 * server decides it (`mergeField` in `server/src/proposals/merge.ts`); null
 * when that depends on a base kind that isn't known.
 */
export function kindConflict(k: MergeKinds): boolean | null {
  if (k.live === k.head) return false;
  if (k.base === null) return null;
  return k.base !== k.live && k.base !== k.head;
}

/** The merged file the CLI path names: after the target's live kind, as the server's `next` and the CLI do. */
export const mergedFile = (liveKind: PageKind) => `merged.${liveKind === "md" ? "md" : "html"}`;

/** A raw body and the version headers it came with. */
async function rawText(
  path: string,
): Promise<{ text: string; version: string | null; live: string | null }> {
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, { credentials: "same-origin" });
  } catch {
    throw new ApiError("network", "Couldn't reach the server. Check your connection.", null);
  }
  if (!res.ok)
    throw apiError(res.status, (await res.json().catch(() => null)) as Record<string, unknown>);
  return {
    text: await res.text(),
    version: res.headers.get("X-Awiki-Version"),
    live: res.headers.get("X-Awiki-Live-Version"),
  };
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
  const r = await rawText(`/merge-proposals/${enc(id)}/content?which=merged`);
  return { text: r.text, head: r.version, live: r.live };
}

/**
 * Whether the head's body and the live version's end with a line break, for a
 * conflict at the very end (`SplitOptions.ends`). Null if either is not the
 * version the comparison names any more.
 */
export async function bodyEnds(
  targetId: string,
  c: Comparison,
): Promise<{ ours: boolean; theirs: boolean } | null> {
  const [live, head] = await Promise.all([
    rawText(`/pages/${enc(targetId)}/content?version=${enc(c.live.id)}`),
    rawText(`/merge-proposals/${enc(c.proposal)}/content?which=head`),
  ]);
  if (live.version !== c.live.id || head.version !== c.head.id) return null;
  const ends = (t: string) => t === "" || t.endsWith("\n");
  return { ours: ends(live.text), theirs: ends(head.text) };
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
