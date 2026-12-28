// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { describe, expect, it } from "vitest";
import { parseShellInput } from "../src/input.js";
import { ForkPanel } from "../src/shell/Fork.js";
import { fakeApi, flush, input, mountApp, mountNode, PAGE } from "./frame.js";

const FORK = "pg_9c2d4f6h8j0k";
const forked = {
  page: { id: FORK, address: "awiki://alice/q4-2", url: `http://x/p/${FORK}` },
  version: { number: 1 },
  forked_from: { page: { id: PAGE, address: "awiki://alice/q4" }, version: { number: 4 } },
};

/** The fake API, plus the Idempotency-Key of each fork request. */
function api(answers: ({ status: number; body: unknown } | "lost")[]) {
  const keys: string[] = [];
  const calls = fakeApi();
  const fake = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    if (!String(url).endsWith("/forks")) return fake(url, init);
    keys.push((init.headers as Record<string, string>)["Idempotency-Key"] ?? "");
    calls.push({ method: init.method ?? "GET", path: url, body: JSON.parse(String(init.body)) });
    const a = answers.shift() ?? { status: 201, body: forked };
    if (a === "lost") throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(a.body), { status: a.status });
  }) as typeof fetch;
  return { calls, keys };
}

describe("forking from the page menu (§7.10, D55)", () => {
  it("forks the version on screen, and links to the copy", async () => {
    const { calls, keys } = api([]);
    const p = await mountApp();
    p.click("More");
    p.click("Fork this version");
    expect(p.root.querySelector("[role=dialog]")?.textContent).toContain("version 4");
    expect(calls.some((c) => c.path.endsWith("/forks"))).toBe(false);
    p.click("Fork");
    await flush();
    expect(calls.at(-1)).toMatchObject({
      method: "POST",
      path: `/api/v1/pages/${PAGE}/forks`,
      body: { version: input.version.id },
    });
    expect(keys[0]).toMatch(/^fork-/);
    expect(p.button("Open your copy").getAttribute("href")).toBe(`/p/${FORK}`);
  });

  it("tries again with the same key, so a lost answer doesn't make two forks", async () => {
    const { keys } = api([
      "lost",
      {
        status: 403,
        body: { error: { code: "forbidden", message: "You can't create pages in alice." } },
      },
    ]);
    const p = await mountApp();
    p.click("More");
    p.click("Fork this version");
    p.click("Fork");
    await flush();
    expect(p.root.textContent).toContain("Couldn't reach the server");
    p.click("Try again");
    await flush();
    expect(p.root.textContent).toContain("You can't create pages in alice.");
    p.click("Try again");
    await flush();
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(p.button("Open your copy")).toBeTruthy();
  });

  it("uses another key for another version, so a swapped-in version isn't refused as reused", async () => {
    const { calls, keys } = api(["lost", "lost"]);
    const root = mountNode(h(ForkPanel, { input }));
    const click = (name: string) =>
      act(() => [...root.querySelectorAll("button")].find((b) => b.textContent === name)?.click());
    click("Fork");
    await flush();
    // A newer version is swapped in while the panel is open (§8.8).
    const v5 = { ...input, version: { ...input.version, id: "v_cccccccccccc", number: 5 } };
    act(() => render(h(ForkPanel, { input: v5 }), root));
    await flush();
    expect(root.textContent).toContain("version 5");
    expect(root.textContent).not.toContain("Couldn't reach");
    click("Fork");
    await flush();
    click("Try again");
    await flush();
    expect(calls.map((c) => (c.body as { version: string }).version)).toEqual([
      input.version.id,
      "v_cccccccccccc",
      "v_cccccccccccc",
    ]);
    expect(keys[1]).not.toBe(keys[0]);
    // Retrying the same version keeps its key.
    expect(keys[2]).toBe(keys[1]);
    expect(root.textContent).toContain("Open your copy");
  });

  it("explains a refusal on a password page as a lapsed unlock", async () => {
    api([
      {
        status: 403,
        body: { error: { code: "forbidden", message: "This page needs a password." } },
      },
    ]);
    const locked = { ...input, page: { ...input.page, visibility: "password" as const } };
    const p = await mountApp(locked);
    p.click("More");
    p.click("Fork this version");
    p.click("Fork");
    await flush();
    expect(p.root.textContent).toContain("Your unlock of this page has lapsed");
    expect(p.root.textContent).toContain("enter the password again");
  });

  it("isn't offered to signed-out readers, on drafts or on web apps", async () => {
    for (const i of [
      { ...input, viewer: { ...input.viewer, me: null } },
      { ...input, local: { file: "draft.html" } },
      { ...input, version: { ...input.version, kind: "app" as const } },
    ]) {
      fakeApi();
      const p = await mountApp(i);
      // A draft (awiki review) has no page menu at all.
      if (p.root.querySelector("[aria-label=More]")) p.click("More");
      expect(p.root.textContent).toContain(i.local ? "" : "Copy address");
      expect(() => p.button("Fork this version")).toThrow();
    }
  });

  it("shows where a fork came from only when the server says so", async () => {
    fakeApi();
    const from = {
      page: { id: PAGE, address: "awiki://alice/q4" },
      version: { id: "v_aaaaaaaaaaaa", number: 2 },
    };
    const p = await mountApp({ ...input, page: { ...input.page, id: FORK, forked_from: from } });
    p.click("More");
    const link = p.button("awiki://alice/q4 v2");
    expect(link.getAttribute("href")).toBe(`/p/${PAGE}@2`);
    expect(p.root.textContent).toContain("Forked from");

    fakeApi();
    const plain = await mountApp({ ...input, page: { ...input.page, forked_from: null } });
    plain.click("More");
    expect(plain.root.textContent).not.toContain("Forked from");
  });

  it("reads forked_from from the shell input, and drops a malformed one", () => {
    const raw = (forked_from: unknown) => ({
      page: { id: FORK, title: "T", address: null, visibility: "private", forked_from },
      version: {
        id: "v_bbbbbbbbbbbb",
        number: 1,
        created_at: 1,
        author: { handle: "a", display_name: "A" },
      },
      content_url: "https://content.example.net/c/x/index.html",
    });
    const ok = {
      page: { id: PAGE, address: "awiki://alice/q4" },
      version: { id: "v_aaaaaaaaaaaa", number: 2 },
    };
    expect(parseShellInput(raw(ok))?.page.forked_from).toEqual(ok);
    expect(parseShellInput(raw(undefined))?.page.forked_from).toBeUndefined();
    expect(
      parseShellInput(raw({ page: { id: PAGE }, version: { number: 2 } }))?.page.forked_from,
    ).toBeUndefined();
    expect(
      parseShellInput(raw({ ...ok, version: { id: "v_x", number: 0 } }))?.page.forked_from,
    ).toBeUndefined();
  });
});
