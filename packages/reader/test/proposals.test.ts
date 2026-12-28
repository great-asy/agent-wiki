// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import type { ShellInput } from "../src/input.js";
import { type Call, fakeApi, flush, input, mountApp, PAGE, proposalLookups } from "./frame.js";

const MP = "mp_5h7j9k1m3n5p";
const EVIL = "<img src=x onerror=alert(1)>";
const bob = { handle: "bob", display_name: "Bob" };
const fork: ShellInput = {
  ...input,
  page: {
    ...input.page,
    forked_from: {
      page: { id: "pg_source00000", address: "awiki://alice/q4" },
      version: { id: "v_s", number: 2 },
    },
  },
  viewer: { me: bob, can_comment: true, can_edit: true, can_manage: true },
};
const proposal = {
  id: MP,
  state: "open",
  head: { id: "v_hhhhhhhhhhhh", number: 3, kind: "html", title: "Report" },
  base: { id: "v_base", number: 2 },
  proposed_by: bob,
  note: EVIL,
  result: null,
  created_at: 1,
};
const comparison = (status = "clean") => ({
  proposal: MP,
  base: { id: "v_base", number: 2, on: "target" },
  live: { id: "v_live", number: 4 },
  head: { id: "v_hhhhhhhhhhhh", number: 3 },
  status,
  changes: `--- base v2\n+++ head v3\n@@ -1 +1 @@\n-one\n+${EVIL}\n`,
  conflicts: [],
  title: { merged: "Report", conflict: false },
});

function headers() {
  const keys: string[] = [];
  const fake = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const k = (init.headers as Record<string, string> | undefined)?.["Idempotency-Key"];
    if (k) keys.push(k);
    return fake(url, init);
  }) as typeof fetch;
  return keys;
}

describe("merge proposals in the page menu (D55, §7.10)", () => {
  it("offers Propose merge only on a fork its viewer manages", async () => {
    fakeApi();
    let p = await mountApp(input);
    p.click("More");
    expect(p.root.textContent).not.toContain("Propose merge");
    p = await mountApp({ ...fork, viewer: { ...fork.viewer, can_manage: false } });
    p.click("More");
    expect(p.root.textContent).not.toContain("Propose merge");
    p = await mountApp({ ...input, viewer: { ...input.viewer, can_edit: false } });
    p.click("More");
    expect(p.root.textContent).not.toContain("Merge proposals");
  });

  it("proposes the version on screen with a note, retrying with the same key", async () => {
    let lost = true;
    const calls = fakeApi((c) => {
      if (!c.path.endsWith("/merge-proposals")) return undefined;
      if (lost) {
        lost = false;
        return {
          status: 503,
          body: { error: { code: "unavailable", message: "Try again later." } },
        };
      }
      return { status: 201, body: { proposal } };
    });
    const keys = headers();
    const p = await mountApp(fork);
    p.click("More");
    p.click("Propose merge");
    const area = p.root.querySelector("textarea") as HTMLTextAreaElement;
    area.value = "please";
    area.dispatchEvent(new Event("input"));
    await flush();
    p.click("Propose");
    await flush();
    expect(p.root.textContent).toContain("Try again later.");
    p.click("Try again");
    await flush();
    const sent = calls.filter((c: Call) => c.path.endsWith("/merge-proposals"));
    expect(sent.at(-1)).toMatchObject({
      method: "POST",
      path: `/pages/${PAGE}/merge-proposals`,
      body: { head: fork.version.id, note: "please" },
    });
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
    expect(p.root.textContent).toContain(`awiki proposal withdraw ${MP}`);
  });

  it("shows an editor the comparison as text, and accepts what was reviewed", async () => {
    const calls = fakeApi((c) => {
      if (c.path.includes("/merge-proposals?"))
        return { body: { items: [proposal], next_cursor: null } };
      if (c.path.endsWith("/compare")) return { body: comparison() };
      if (c.path.endsWith("/accept"))
        return { status: 201, body: { proposal, version: { number: 5 }, unchanged: false } };
      return proposalLookups(proposal)(c);
    });
    const p = await mountApp();
    p.click("More");
    p.click("Merge proposals");
    await flush();
    expect(calls.at(-1)?.path).toBe(`/pages/${PAGE}/merge-proposals?as=target&state=open&limit=20`);
    p.click(/^Bob: v3 on v2/);
    await flush();
    // Written by others: shown as text, never as markup.
    expect(p.root.querySelector("img")).toBeNull();
    expect(p.root.querySelector(".awiki-diff")?.textContent).toContain(`+${EVIL}`);
    p.click("Accept");
    await flush();
    expect(calls.at(-1)).toMatchObject({
      method: "POST",
      path: `/merge-proposals/${MP}/accept`,
      body: { head: "v_hhhhhhhhhhhh", base_version: "v_live" },
    });
    expect(p.root.textContent).toContain("Accepted as version 5");
  });

  it("offers no plain Accept for a conflict, and can reject it", async () => {
    const calls = fakeApi((c) => {
      if (c.path.includes("/merge-proposals?"))
        return { body: { items: [proposal], next_cursor: null } };
      if (c.path.endsWith("/compare")) return { body: comparison("conflict") };
      if (c.path.endsWith("/reject"))
        return { body: { proposal: { ...proposal, state: "rejected" } } };
      return proposalLookups(proposal)(c);
    });
    const p = await mountApp();
    p.click("More");
    p.click("Merge proposals");
    await flush();
    p.click(/^Bob: v3/);
    await flush();
    // A conflict is accepted only through the resolver (proposals-resolve.test.ts).
    expect(() => p.button("Accept")).toThrow();
    // Nothing but the kind conflicts here (no regions, no title): nothing to resolve.
    expect(p.root.textContent).toContain("Both sides changed what kind of page this is");
    expect(() => p.button("Resolve conflicts")).toThrow();
    p.click("Reject");
    await flush();
    expect(calls.at(-1)).toMatchObject({
      path: `/merge-proposals/${MP}/reject`,
      body: { head: "v_hhhhhhhhhhhh" },
    });
    expect(p.root.textContent).toContain("Rejected.");
  });
});
