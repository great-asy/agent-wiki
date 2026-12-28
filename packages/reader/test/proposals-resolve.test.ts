// @vitest-environment happy-dom
import { merge3, proposalMarkerLabels, splitLines } from "@awiki/core";
import { act } from "preact/test-utils";
import { describe, expect, it } from "vitest";
import {
  type Answer,
  type Call,
  fakeApi,
  flush,
  input,
  mountApp,
  PAGE,
  proposalLookups,
} from "./frame.js";

/**
 * Resolving a conflicting merge proposal in the review view, one region at a
 * time, and publishing it with `content` (§7.10, D55, #234).
 */

const MP = "mp_5h7j9k1m3n5p";
const EVIL = "<img src=x onerror=alert(1)>";
const HEAD = "v_hhhhhhhhhhhh";
const LIVE = "v_live";
const proposal = {
  id: MP,
  state: "open",
  head: { id: HEAD, number: 3, kind: "html", title: "Report (fork)" },
  base: { id: "v_base", number: 2, on: "target" },
  proposed_by: { handle: "bob", display_name: "Bob" },
  note: null,
  result: null,
  created_at: 1,
};

const BASE = "<h1>Q4</h1>\n<p>one</p>\n<p>two</p>\n<p>three</p>\n<p>four</p>\n";
const LIVE_BODY = "<h1>Q4</h1>\n<p>ONE target</p>\n<p>two</p>\n<p>three</p>\n<p>FOUR target</p>\n";
const HEAD_BODY = `<h1>Q4</h1>\n<p>ONE fork</p>\n<p>two</p>\n<p>three</p>\n${EVIL}\n`;

/** The comparison and merge the server would answer for three bodies (`proposals/merge.ts`). */
function server(base: string, live: string, head: string, liveId = LIVE) {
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
function api(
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

const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");

async function openReview(o: { resolve?: boolean } = {}) {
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

const accepted = { status: 201, body: { proposal, version: { number: 5 }, unchanged: false } };
const onAccept = (a: Answer) => (c: Call) => (c.path.endsWith("/accept") ? a : undefined);

describe("resolving a conflicting proposal in the reader", () => {
  it("shows each region's sides as text and publishes the picks as content", async () => {
    const s = server(BASE, LIVE_BODY, HEAD_BODY);
    expect(s.comparison.conflicts).toHaveLength(2);
    const { calls } = api(s, onAccept(accepted));
    const p = await openReview();

    // Both regions, both sides; written by others, so text and never markup.
    expect(p.region(1).textContent).toContain("<p>ONE target</p>");
    expect(p.region(1).textContent).toContain("<p>ONE fork</p>");
    expect(p.region(2).textContent).toContain(EVIL);
    expect(p.root.querySelector(".awiki-resolve img")).toBeNull();
    expect(p.button("Resolve 2 more to publish").disabled).toBe(true);

    p.pick(1, "Take the proposal's");
    expect(p.region(1).textContent).toContain("taking the proposal's");
    expect(p.button("Resolve 1 more to publish").disabled).toBe(true);
    p.pick(2, "Edit");
    const area = p.region(2).querySelector("textarea") as HTMLTextAreaElement;
    // Edit starts from both sides, this page's first.
    expect(area.value).toBe(`<p>FOUR target</p>\n${EVIL}\n`);
    p.type(area, "<p>four, merged</p>");
    expect(p.region(2).textContent).toContain("written by you");

    p.click("Publish merge");
    await flush();
    const body = "<h1>Q4</h1>\n<p>ONE fork</p>\n<p>two</p>\n<p>three</p>\n<p>four, merged</p>\n";
    expect(calls.at(-1)).toEqual({
      method: "POST",
      path: `/merge-proposals/${MP}/accept`,
      body: { head: HEAD, base_version: LIVE, content: body },
    });
    expect(writes(calls)).toHaveLength(1);
    expect(p.root.textContent).toContain("Accepted as version 5");
  });

  it("previews the whole merged text, clean runs apart from the conflicts", async () => {
    const s = server(BASE, LIVE_BODY, HEAD_BODY);
    api(s);
    const p = await openReview();
    const preview = p.preview();
    expect(preview).not.toBeNull();
    const kinds = () =>
      [...(preview as HTMLElement).querySelectorAll("[data-part]")].map((e) =>
        e.getAttribute("data-part"),
      );
    // Clean, conflict, clean, conflict: every line of the merge, not just context.
    expect(kinds()).toEqual(["clean", "conflict", "clean", "conflict"]);
    const clean = [...(preview as HTMLElement).querySelectorAll('[data-part="clean"]')];
    expect(clean.map((e) => e.textContent)).toEqual([
      "<h1>Q4</h1>\n",
      "<p>two</p>\n<p>three</p>\n",
    ]);
    const regions = () => [
      ...(preview as HTMLElement).querySelectorAll<HTMLElement>('[data-part="conflict"]'),
    ];
    // Unresolved: both sides shown, marked as not resolved.
    expect(regions().map((e) => e.dataset.resolved)).toEqual(["no", "no"]);
    expect(regions()[0]?.textContent).toContain("<p>ONE target</p>");
    expect(regions()[0]?.textContent).toContain("<p>ONE fork</p>");
    expect(preview?.querySelector("img")).toBeNull();
    p.pick(1, "Keep this page's");
    expect(regions().map((e) => e.dataset.resolved)).toEqual(["yes", "no"]);
    expect(regions()[0]?.textContent).toContain("keeping this page's");
    expect(regions()[0]?.textContent).not.toContain("<p>ONE fork</p>");
  });

  it("discards every choice and goes back to the proposal without sending anything", async () => {
    const s = server(BASE, LIVE_BODY, HEAD_BODY);
    const { calls } = api(s, onAccept(accepted));
    const p = await openReview();
    p.pick(1, "Take the proposal's");
    p.pick(2, "Both");
    expect(p.button("Publish merge").disabled).toBe(false);
    const sent = calls.length;
    p.click("Discard and go back");
    await flush();
    // Back on the proposal: no regions, no request of any kind.
    expect(p.root.querySelector("section.awiki-conflict")).toBeNull();
    expect(calls.length).toBe(sent);
    expect(writes(calls)).toEqual([]);
    expect(p.button("Resolve conflicts")).toBeTruthy();
    // Starting again starts from nothing.
    p.click("Resolve conflicts");
    await flush();
    await flush();
    expect(p.button("Resolve 2 more to publish").disabled).toBe(true);
    expect(p.region(1).textContent).toContain("not resolved");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses to publish text with conflict markers left in it, as accept --file does", async () => {
    const s = server(BASE, LIVE_BODY, HEAD_BODY);
    const { calls } = api(s, onAccept(accepted));
    const p = await openReview();
    p.pick(1, "Keep this page's");
    p.pick(2, "Edit");
    const area = p.region(2).querySelector("textarea") as HTMLTextAreaElement;
    p.type(area, "<<<<<<< target v4\n<p>FOUR target</p>\n=======\n<p>four</p>\n>>>>>>> mine");
    const refused = p.button("Remove the conflict markers to publish");
    expect(refused.disabled).toBe(true);
    expect(p.root.textContent).toContain("still has conflict marker lines (lines 5, 7, 9)");
    act(() => refused.click());
    await flush();
    expect(writes(calls)).toEqual([]);
    // A setext underline alone is not a marker, as for the CLI.
    p.type(area, "Four\n=======");
    p.click("Publish merge");
    await flush();
    expect(writes(calls)).toHaveLength(1);
  });

  it("keeps a side's missing final line break: all this page's is the live body, unchanged", async () => {
    const live = "<h1>Q4</h1>\n<p>end, target</p>";
    const s = server("<h1>Q4</h1>\n<p>end</p>", live, "<h1>Q4</h1>\n<p>end, fork</p>\n");
    expect(s.merged.endsWith(">>>>>>> proposal mp_5h7j9k1m3n5p v3\n")).toBe(true);
    const unchanged = { body: { proposal, version: { number: 4 }, unchanged: true } };
    const { calls } = api(s, onAccept(unchanged));
    const p = await openReview();
    p.pick(1, "Keep this page's");
    p.click("Publish merge");
    await flush();
    expect(calls.at(-1)?.body).toEqual({ head: HEAD, base_version: LIVE, content: live });
    expect(p.root.textContent).toContain("The page already had these changes");
  });

  it("asks for a title both sides changed, and sends it with the content", async () => {
    const s = server("a\n", "a\nlive\n", "a\nlive\n");
    s.comparison.title = { merged: null, conflict: true } as never;
    const { calls } = api(s, onAccept(accepted));
    const p = await openReview();
    expect(p.button("Choose a title to publish").disabled).toBe(true);
    // Both titles are offered.
    expect(p.button(`Keep this page's: ${input.page.title}`)).toBeTruthy();
    p.click("Take the proposal's: Report (fork)");
    p.click("Publish merge");
    await flush();
    expect(calls.at(-1)?.body).toEqual({
      head: HEAD,
      base_version: LIVE,
      content: "a\nlive\n",
      title: "Report (fork)",
    });
  });

  it("blocks a kind both sides changed before publishing: the fork has to make a new head", async () => {
    const s = server(BASE, LIVE_BODY, HEAD_BODY);
    const { calls } = api(s, undefined, {
      kinds: { v_base: "md", [LIVE]: "html" },
      proposal: () => ({ ...proposal, head: { ...proposal.head, kind: "slides" } }),
    });
    const p = await openReview({ resolve: false });
    expect(p.root.textContent).toContain("Both sides changed what kind of page this is");
    expect(p.root.textContent).toContain("from md: this page is html now, the proposal slides");
    expect(p.root.textContent).toContain("ask the fork's managers");
    expect(() => p.button("Resolve conflicts")).toThrow();
    expect(() => p.button("Publish merge")).toThrow();
    expect(p.root.querySelector("section.awiki-conflict")).toBeNull();
    expect(writes(calls)).toEqual([]);
  });

  it("lets a kind only one side changed through", async () => {
    const s = server(BASE, LIVE_BODY, HEAD_BODY);
    api(s, undefined, {
      kinds: { v_base: "html", [LIVE]: "html" },
      proposal: () => ({ ...proposal, head: { ...proposal.head, kind: "slides" } }),
    });
    const p = await openReview();
    expect(p.root.textContent).not.toContain("Both sides changed what kind");
    expect(p.region(1)).toBeTruthy();
  });

  it("refuses to resolve a merge made from another live version than the comparison's", async () => {
    const s = server(BASE, LIVE_BODY, HEAD_BODY);
    // The live version is Markdown: the CLI file is named after it, not the version on screen.
    const { calls } = api(s, undefined, { mergedWith: "v_newer", kinds: { [LIVE]: "md" } });
    const p = await openReview();
    expect(p.root.textContent).toContain("changed while loading");
    expect(p.root.querySelector("section.awiki-conflict")).toBeNull();
    // The offline path is offered instead, as the server's `next` says.
    expect(p.root.textContent).toContain(`awiki proposal pull ${MP} --merged --out merged.md`);
    expect(p.root.textContent).toContain("--file merged.md");
    const compares = calls.filter((c) => c.path.endsWith("/compare")).length;
    p.click("Compare again");
    await flush();
    expect(calls.filter((c) => c.path.endsWith("/compare")).length).toBe(compares + 1);
    expect(writes(calls)).toEqual([]);
  });

  it("on stale_head, compares again with the proposal reloaded: its new head and title", async () => {
    const s = server("a\n", "a\nlive\n", "a\nlive\n");
    s.comparison.title = { merged: null, conflict: true } as never;
    let moved = false;
    const { calls } = api(
      s,
      (c) => {
        if (!c.path.endsWith("/accept")) return undefined;
        moved = true;
        return {
          status: 409,
          body: {
            error: {
              code: "conflict",
              message: "The proposal's head moved since you compared.",
              details: { reason: "stale_head" },
            },
          },
        };
      },
      {
        proposal: () =>
          moved
            ? { ...proposal, head: { ...proposal.head, number: 4, title: "Report (fork, again)" } }
            : proposal,
      },
    );
    const p = await openReview();
    p.click("Take the proposal's: Report (fork)");
    p.click("Publish merge");
    await flush();
    expect(p.root.textContent).toContain("head moved");
    const loads = calls.filter((c) => c.path === `/merge-proposals/${MP}`).length;
    p.click("Compare again");
    await flush();
    await flush();
    expect(calls.filter((c) => c.path === `/merge-proposals/${MP}`).length).toBe(loads + 1);
    expect(p.root.textContent).toContain("v4 from Bob");
    p.click("Resolve conflicts");
    await flush();
    await flush();
    expect(p.button("Take the proposal's: Report (fork, again)")).toBeTruthy();
    expect(() => p.button("Take the proposal's: Report (fork)")).toThrow();
  });

  it("on stale_base, says so and compares again instead of retrying", async () => {
    const s = server(BASE, LIVE_BODY, HEAD_BODY);
    const { calls } = api(
      s,
      onAccept({
        status: 409,
        body: {
          error: {
            code: "conflict",
            message: "The target changed since you compared: its live version is v5.",
            details: { reason: "stale_base" },
          },
        },
      }),
    );
    const p = await openReview();
    p.pick(1, "Keep this page's");
    p.pick(2, "Both");
    p.click("Publish merge");
    await flush();
    expect(p.root.textContent).toContain("its live version is v5");
    expect(() => p.button("Publish merge")).toThrow();
    const before = calls.filter((c) => c.path.endsWith("/compare")).length;
    p.click("Compare again");
    await flush();
    await flush();
    expect(calls.filter((c) => c.path.endsWith("/compare")).length).toBe(before + 1);
    // A fresh comparison: resolving starts over, every region unresolved again.
    p.click("Resolve conflicts");
    await flush();
    await flush();
    expect(p.button("Resolve 2 more to publish").disabled).toBe(true);
  });

  it("retries a lost answer with the same key", async () => {
    const s = server(BASE, LIVE_BODY, HEAD_BODY);
    let lost = true;
    const { keys } = api(s, (c) => {
      if (!c.path.endsWith("/accept")) return undefined;
      if (lost) {
        lost = false;
        return {
          status: 503,
          body: { error: { code: "unavailable", message: "Try again later." } },
        };
      }
      return accepted;
    });
    const p = await openReview();
    p.pick(1, "Keep this page's");
    p.pick(2, "Keep this page's");
    p.click("Publish merge");
    await flush();
    expect(p.root.textContent).toContain("Try again later.");
    p.click("Publish merge");
    await flush();
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
    expect(p.root.textContent).toContain("Accepted as version 5");
  });
});
