import { merge3, proposalMarkerLabels, splitLines } from "@awiki/core";
import { act } from "preact/test-utils";
import {
  type Answer,
  type Call,
  fakeApi,
  flush,
  mountApp,
  PAGE,
  proposalLookups,
} from "./frame.js";

/**
 * One conflicting merge proposal as the server would answer it, and the review
 * view opened on it: shared by the `proposals-resolve*.test.ts` files (§7.10,
 * D55, #234).
 */

export const MP = "mp_5h7j9k1m3n5p";
export const EVIL = "<img src=x onerror=alert(1)>";
export const HEAD = "v_hhhhhhhhhhhh";
export const LIVE = "v_live";
export const proposal = {
  id: MP,
  state: "open",
  head: { id: HEAD, number: 3, kind: "html", title: "Report (fork)" },
  base: { id: "v_base", number: 2, on: "target" },
  proposed_by: { handle: "bob", display_name: "Bob" },
  note: null,
  result: null,
  created_at: 1,
};

export const BASE = "<h1>Q4</h1>\n<p>one</p>\n<p>two</p>\n<p>three</p>\n<p>four</p>\n";
export const LIVE_BODY =
  "<h1>Q4</h1>\n<p>ONE target</p>\n<p>two</p>\n<p>three</p>\n<p>FOUR target</p>\n";
export const HEAD_BODY = `<h1>Q4</h1>\n<p>ONE fork</p>\n<p>two</p>\n<p>three</p>\n${EVIL}\n`;

/** The comparison and merge the server would answer for three bodies (`proposals/merge.ts`). */
export function server(base: string, live: string, head: string, liveId = LIVE) {
  const m = merge3(base, live, head, {
    labels: proposalMarkerLabels(MP, { live: 4, base: 2, head: 3 }),
  });
  const side = (start: number, text: string) => ({
    start,
    lines: splitLines(text).map((l) => l.replace(/\r?\n$/, "")),
  });
  return {
    merged: m.text,
    bodies: { live, head },
    comparison: {
      proposal: MP,
      mode: "text",
      base: { id: "v_base", number: 2, on: "target" },
      live: { id: liveId, number: 4 },
      head: { id: HEAD, number: 3 },
      status: "conflict",
      changes: "",
      conflicts: m.conflicts.map((c) => ({
        base: side(c.starts.base, c.base),
        live: side(c.starts.ours, c.ours),
        head: side(c.starts.theirs, c.theirs),
      })),
      title: { merged: "Q4", conflict: false },
    },
  };
}

const text = (body: string, headers: Record<string, string>): Answer => ({
  text: body,
  headers: { "Content-Type": "text/html; charset=utf-8", ...headers },
});

/** Routes for one proposal: list, compare, merges, bodies, lookups; `extra` answers the rest first. */
export function api(
  s: ReturnType<typeof server>,
  extra: (c: Call) => Answer = () => undefined,
  o: { mergedWith?: string; kinds?: Record<string, string>; proposal?: () => unknown } = {},
) {
  const keys: string[] = [];
  const live = s.comparison.live.id;
  const calls = fakeApi((c) => {
    const answer = extra(c);
    if (answer) return answer;
    if (c.path.includes("/merge-proposals?"))
      return { body: { items: [proposal], next_cursor: null } };
    if (c.path.endsWith("/compare")) return { body: s.comparison };
    if (c.path.endsWith("/content?which=merged"))
      return text(s.merged, {
        "X-Awiki-Version": HEAD,
        "X-Awiki-Live-Version": o.mergedWith ?? live,
      });
    if (c.path.endsWith("/content?which=head"))
      return text(s.bodies.head, { "X-Awiki-Version": HEAD });
    if (c.path === `/pages/${PAGE}/content?version=${live}`)
      return text(s.bodies.live, { "X-Awiki-Version": live });
    const p = o.proposal?.() ?? proposal;
    return proposalLookups(p as typeof proposal, o.kinds)(c);
  });
  const fake = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const k = (init.headers as Record<string, string> | undefined)?.["Idempotency-Key"];
    if (k) keys.push(k);
    return fake(url, init);
  }) as typeof fetch;
  return { calls, keys };
}

export const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");

/** The shell with the review view of Bob's proposal open, and resolving started unless `resolve: false`. */
export async function openReview(o: { resolve?: boolean } = {}) {
  const p = await mountApp();
  p.click("More");
  p.click("Merge proposals");
  await flush();
  p.click(/^Bob: v3/);
  await flush();
  await flush();
  if (o.resolve !== false) {
    p.click("Resolve conflicts");
    await flush();
    await flush();
  }
  const region = (n: number) =>
    p.root.querySelector(`section[aria-label^="Conflict ${n} of"]`) as HTMLElement;
  const pick = (n: number, label: string) =>
    act(() =>
      [...region(n).querySelectorAll("button")].find((b) => b.textContent === label)?.click(),
    );
  const type = (el: HTMLTextAreaElement | HTMLInputElement, text: string) =>
    act(() => {
      el.value = text;
      el.dispatchEvent(new Event("input"));
    });
  const preview = () =>
    p.root.querySelector('section[aria-label="Merged text"]') as HTMLElement | null;
  return { ...p, region, pick, type, preview };
}

export const accepted = {
  status: 201,
  body: { proposal, version: { number: 5 }, unchanged: false },
};
export const onAccept = (a: Answer) => (c: Call) => (c.path.endsWith("/accept") ? a : undefined);
