// @vitest-environment happy-dom
import { merge3, splitLines } from "@awiki/core";
import { act } from "preact/test-utils";
import { describe, expect, it } from "vitest";
import { type Answer, type Call, fakeApi, flush, input, mountApp } from "./frame.js";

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
  head: { id: HEAD, number: 3, title: "Report (fork)" },
  base: { id: "v_base", number: 2 },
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
    labels: { ours: "target v4", base: "base v2", theirs: `proposal ${MP} v3` },
  });
  const side = (start: number, text: string) => ({
    start,
    lines: splitLines(text).map((l) => l.replace(/\r?\n$/, "")),
  });
  return {
    merged: m.text,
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

/** Routes for one proposal: list, compare, merged content; `extra` answers the rest. */
function api(
  s: ReturnType<typeof server>,
  extra: (c: Call) => Answer = () => undefined,
  mergedWith = s.comparison.live.id,
) {
  const keys: string[] = [];
  const calls = fakeApi((c) => {
    if (c.path.includes("/merge-proposals?"))
      return { body: { items: [proposal], next_cursor: null } };
    if (c.path.endsWith("/compare")) return { body: s.comparison };
    if (c.path.endsWith("/content?which=merged"))
      return {
        text: s.merged,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "X-Awiki-Version": HEAD,
          "X-Awiki-Live-Version": mergedWith,
        },
      };
    return extra(c);
  });
  const fake = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const k = (init.headers as Record<string, string> | undefined)?.["Idempotency-Key"];
    if (k) keys.push(k);
    return fake(url, init);
  }) as typeof fetch;
  return { calls, keys };
}

async function openReview() {
  const p = await mountApp();
  p.click("More");
  p.click("Merge proposals");
  await flush();
  p.click(/^Bob: v3/);
  await flush();
  await flush();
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
  return { ...p, region, pick, type };
}

const accepted = { status: 201, body: { proposal, version: { number: 5 }, unchanged: false } };

describe("resolving a conflicting proposal in the reader", () => {
  it("shows each region's sides as text and publishes the picks as content", async () => {
    const s = server(BASE, LIVE_BODY, HEAD_BODY);
    expect(s.comparison.conflicts).toHaveLength(2);
    const { calls } = api(s, (c) => (c.path.endsWith("/accept") ? accepted : undefined));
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
    expect(body).not.toMatch(/^(<{7}|\|{7}|={7}|>{7})/m);
    expect(p.root.textContent).toContain("Accepted as version 5");
  });

  it("asks for a title both sides changed, and sends it with the content", async () => {
    const s = server("a\n", "a\nlive\n", "a\nlive\n");
    s.comparison.title = { merged: null, conflict: true } as never;
    const { calls } = api(s, (c) => (c.path.endsWith("/accept") ? accepted : undefined));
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

  it("refuses to resolve a merge made from another live version than the comparison's", async () => {
    const s = server(BASE, LIVE_BODY, HEAD_BODY);
    const { calls } = api(s, undefined, "v_newer");
    const p = await openReview();
    expect(p.root.textContent).toContain("changed while loading");
    expect(p.root.querySelector("section.awiki-conflict")).toBeNull();
    // The offline path is offered instead, as the server's `next` says.
    expect(p.root.textContent).toContain(`awiki proposal pull ${MP} --merged --out merged.html`);
    const compares = calls.filter((c) => c.path.endsWith("/compare")).length;
    p.click("Compare again");
    await flush();
    expect(calls.filter((c) => c.path.endsWith("/compare")).length).toBe(compares + 1);
    expect(calls.some((c) => c.path.endsWith("/accept"))).toBe(false);
  });

  it("on stale_base, says so and compares again instead of retrying", async () => {
    const s = server(BASE, LIVE_BODY, HEAD_BODY);
    const { calls } = api(s, (c) =>
      c.path.endsWith("/accept")
        ? {
            status: 409,
            body: {
              error: {
                code: "conflict",
                message: "The target changed since you compared: its live version is v5.",
                details: { reason: "stale_base" },
              },
            },
          }
        : undefined,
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
    // A fresh comparison: every region unresolved again.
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
