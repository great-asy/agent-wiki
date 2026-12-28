// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { describe, expect, it } from "vitest";
import { Review } from "../src/shell/Proposals.js";
import { type Call, flush, input, mountNode, PAGE } from "./frame.js";
import {
  accepted,
  api,
  BASE,
  HEAD_BODY,
  LIVE,
  LIVE_BODY,
  MP,
  onAccept,
  openReview,
  proposal,
  server,
  writes,
} from "./resolve-frame.js";

/**
 * The review view around resolving (§7.10, D55, #234): the kinds it looks up
 * to block a kind both sides changed, comparisons that went stale, and retries.
 */

/** A base on the fork: the head of Bob's proposal accepted before, version 2 of the fork. */
const FORK_BASE = { id: "v_forkbase", number: 2, on: "fork" };
const acceptedBefore = (kind: string) => ({
  ...proposal,
  id: "mp_accepted0001",
  state: "accepted",
  head: { id: FORK_BASE.id, number: 2, kind, title: "Report (fork)" },
});
/** `GET /pages/{id}/merge-proposals?as=target&state=accepted…` answered with `items`. */
const acceptedList = (items: unknown[]) => (c: Call) =>
  c.path.startsWith(`/pages/${PAGE}/merge-proposals?`) && c.path.includes("state=accepted")
    ? { body: { items, next_cursor: null } }
    : undefined;
const onFork = () => {
  const s = server(BASE, LIVE_BODY, HEAD_BODY);
  s.comparison.base = FORK_BASE;
  return s;
};
const slides = () => ({ ...proposal, head: { ...proposal.head, kind: "slides" } });
const lookedUpAccepted = (calls: Call[]) =>
  calls.filter((c) => c.path.includes("state=accepted")).length;

describe("the kinds of a merge, before resolving", () => {
  it("blocks a kind both sides changed before publishing: the fork has to make a new head", async () => {
    const s = server(BASE, LIVE_BODY, HEAD_BODY);
    const { calls } = api(s, undefined, {
      kinds: { v_base: "md", [LIVE]: "html" },
      proposal: slides,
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
    api(s, undefined, { kinds: { v_base: "html", [LIVE]: "html" }, proposal: slides });
    const p = await openReview();
    expect(p.root.textContent).not.toContain("Both sides changed what kind");
    expect(p.region(1)).toBeTruthy();
  });

  it("takes a base on the fork's kind from the accepted proposal whose head it is", async () => {
    // The base (fork v2) was Markdown; this page is HTML now and the proposal slides.
    const { calls } = api(onFork(), acceptedList([acceptedBefore("md")]), { proposal: slides });
    const p = await openReview({ resolve: false });
    expect(lookedUpAccepted(calls)).toBe(1);
    // Never looked up as a version of this page: it is the fork's.
    expect(calls.some((c) => c.path.includes(`version=${FORK_BASE.id}`))).toBe(false);
    expect(p.root.textContent).toContain("from md: this page is html now, the proposal slides");
    expect(() => p.button("Resolve conflicts")).toThrow();
    expect(writes(calls)).toEqual([]);
  });

  it("lets a base on the fork with the live kind through: only the proposal changed it", async () => {
    const { calls } = api(onFork(), acceptedList([acceptedBefore("html")]), { proposal: slides });
    const p = await openReview({ resolve: false });
    expect(lookedUpAccepted(calls)).toBe(1);
    // The base kind is known: neither blocked nor the warning for an unknown one.
    expect(p.root.textContent).not.toContain("Both sides changed what kind");
    expect(p.root.textContent).not.toContain("If this page's kind changed too");
    p.click("Resolve conflicts");
    await flush();
    await flush();
    expect(p.region(1)).toBeTruthy();
  });

  it("only warns when a base on the fork can't be found, and still lets the reviewer resolve", async () => {
    // The accepted list has other heads only, none, or fails: the base kind is unknown.
    const other = acceptedBefore("md");
    for (const answer of [
      acceptedList([{ ...other, head: { ...other.head, id: "v_otherhead00" } }]),
      acceptedList([]),
      (c: Call) =>
        c.path.includes("state=accepted")
          ? { status: 500, body: { error: { code: "internal", message: "no" } } }
          : undefined,
    ]) {
      const { calls } = api(onFork(), answer, { proposal: slides });
      const p = await openReview({ resolve: false });
      expect(lookedUpAccepted(calls)).toBe(1);
      expect(p.root.textContent).not.toContain("Both sides changed what kind");
      expect(p.root.textContent).toContain(
        "The proposal changes what kind of page this is (html here, slides in the proposal)",
      );
      p.click("Resolve conflicts");
      await flush();
      await flush();
      expect(p.region(1)).toBeTruthy();
      act(() => render(null, p.root));
    }
  });

  it("reviews on when the live version's kind can't be looked up", async () => {
    const s = server(BASE, LIVE_BODY, HEAD_BODY);
    const { calls } = api(s, (c) =>
      c.path === `/pages/${PAGE}?version=${LIVE}`
        ? { status: 500, body: { error: { code: "internal", message: "Lookup failed." } } }
        : undefined,
    );
    const p = await openReview({ resolve: false });
    expect(calls.some((c) => c.path === `/pages/${PAGE}?version=${LIVE}`)).toBe(true);
    expect(p.root.textContent).not.toContain("Lookup failed.");
    // The CLI file is named after the version on screen instead.
    expect(p.root.textContent).toContain(`awiki proposal pull ${MP} --merged --out merged.html`);
    p.click("Resolve conflicts");
    await flush();
    await flush();
    expect(p.region(1)).toBeTruthy();
  });
});

describe("comparisons that go stale", () => {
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

  it("shows only the newest comparison when an older one answers last", async () => {
    // Two proposals in a row; the first one's comparison answers after the second's.
    const s = server(BASE, LIVE_BODY, HEAD_BODY);
    const other = { ...proposal, id: "mp_othr0000001", head: { ...proposal.head, number: 7 } };
    api(s, (c) =>
      c.path === `/merge-proposals/${other.id}/compare`
        ? { body: { ...s.comparison, proposal: other.id, changes: "newest" } }
        : c.path === `/merge-proposals/${other.id}`
          ? { body: other }
          : undefined,
    );
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const fake = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.endsWith(`/merge-proposals/${MP}/compare`)) await held;
      return fake(url, init);
    }) as typeof fetch;
    const props = { input, back: () => {} };
    const root = mountNode(h(Review, { ...props, proposal: proposal as never }));
    await flush();
    act(() => render(h(Review, { ...props, proposal: other as never }), root));
    await flush();
    await flush();
    expect(root.textContent).toContain("newest");
    release();
    await flush();
    await flush();
    // The first proposal's late answer doesn't replace what is on screen.
    expect(root.textContent).toContain("newest");
    expect(root.textContent).toContain("v7 from Bob");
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
