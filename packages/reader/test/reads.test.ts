// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import type { ShellInput } from "../src/input.js";
import type { PageReads } from "../src/shell/api.js";
import { readsLine } from "../src/shell/Reads.js";
import { fakeApi, flush, input, mountApp, PAGE } from "./frame.js";

/** Read counts in the page's ⋯ menu (D54, #192). */
describe("read counts in the page menu", () => {
  const hidden = { readers: null, reads: null } as const;
  const answer = (week: PageReads["last_7_days"], month: PageReads["last_30_days"]) => ({
    page: PAGE,
    through: "2026-12-26",
    last_7_days: week,
    last_30_days: month,
  });

  it("says them in one line, rounded as the server gives them", () => {
    expect(readsLine(answer(hidden, hidden))).toBe("Fewer than 6 readers in 30 days");
    expect(readsLine(answer(hidden, { readers: 5, reads: 10 }))).toBe(
      "5+ readers, 10+ reads in 30 days",
    );
    expect(readsLine(answer({ readers: 5, reads: 5 }, { readers: 10, reads: 25 }))).toBe(
      "10+ readers, 25+ reads in 30 days; 5+ readers in 7 days",
    );
  });

  it("asks for them when the menu opens, and shows them under the version", async () => {
    const calls = fakeApi((c) =>
      c.path === `/pages/${PAGE}/reads`
        ? { body: answer(hidden, { readers: 5, reads: 10 }) }
        : undefined,
    );
    const p = await mountApp();
    await flush();
    expect(calls.some((c) => c.path.endsWith("/reads"))).toBe(false);
    p.click("More");
    await flush();
    const line = p.root.querySelector(".awiki-more-menu .info .reads") as HTMLElement;
    expect(line.textContent).toBe("5+ readers, 10+ reads in 30 days");
    expect(line.getAttribute("title")).toBe("UTC days up to 2026-12-26");
  });

  it("shows nothing for an answer that isn't one, and never asks for anonymous readers", async () => {
    const calls = fakeApi();
    const p = await mountApp();
    p.click("More");
    await flush();
    expect(p.root.querySelector(".awiki-more-menu .info")).not.toBeNull();
    expect(p.root.querySelector(".awiki-more-menu .reads")).toBeNull();
    expect(calls.some((c) => c.path.endsWith("/reads"))).toBe(true);

    const anon = fakeApi();
    const q = await mountApp({ ...input, viewer: { ...input.viewer, me: null } } as ShellInput);
    q.click("More");
    await flush();
    expect(anon.some((c) => c.path.endsWith("/reads"))).toBe(false);
  });
});
