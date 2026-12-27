// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import type { ShellInput } from "../src/input.js";
import type { PageReads } from "../src/shell/api.js";
import { readsLines } from "../src/shell/Reads.js";
import { fakeApi, flush, input, mountApp, PAGE } from "./frame.js";

/** Read counts in the page's ⋯ menu (D54, #192), in the words `awiki reads` uses. */
describe("read counts in the page menu", () => {
  const hidden = { readers: null, reads: null } as const;
  const answer = (week: PageReads["last_7_days"], month: PageReads["last_30_days"]) => ({
    page: PAGE,
    through: "2026-12-26",
    last_7_days: week,
    last_30_days: month,
  });
  const NOTE =
    "Not shown: a count appears only once 6 or more people have read the page in that window, on UTC days that are over and counted (up to 2026-12-26).";

  it("gives both windows, readers and reads, as the server rounded them", () => {
    expect(readsLines(answer({ readers: 5, reads: 5 }, { readers: 10, reads: 25 }))).toEqual({
      counts: "last 7 days: 5+ readers, 5+ reads; last 30 days: 10+ readers, 25+ reads",
      note: null,
      span: "UTC days up to 2026-12-26",
    });
    // The week keeps its reads too, and a hidden week says why a window can be hidden.
    expect(readsLines(answer(hidden, { readers: 5, reads: 10 }))).toEqual({
      counts: "last 7 days: not shown; last 30 days: 5+ readers, 10+ reads",
      note: NOTE,
      span: "UTC days up to 2026-12-26",
    });
  });

  it("doesn't call a page with nothing counted yet one with few readers", () => {
    // What a page published since `through`, or any page before the first fold, gets.
    const l = readsLines(answer(hidden, hidden));
    expect(l.counts).toBe("last 7 days: not shown; last 30 days: not shown");
    expect(l.note).toBe(NOTE);
    expect(`${l.counts} ${l.note}`).not.toMatch(/fewer|few |less than/i);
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
    expect(line.textContent).toBe("last 7 days: not shown; last 30 days: 5+ readers, 10+ reads");
    expect(line.getAttribute("title")).toBe("UTC days up to 2026-12-26");
    const note = p.root.querySelector(".awiki-more-menu .info .reads-note") as HTMLElement;
    expect(note.textContent).toBe(NOTE);
  });

  it("has no note when both windows show", async () => {
    fakeApi((c) =>
      c.path === `/pages/${PAGE}/reads`
        ? { body: answer({ readers: 5, reads: 5 }, { readers: 5, reads: 10 }) }
        : undefined,
    );
    const p = await mountApp();
    p.click("More");
    await flush();
    expect(p.root.querySelector(".awiki-more-menu .info .reads")?.textContent).toBe(
      "last 7 days: 5+ readers, 5+ reads; last 30 days: 5+ readers, 10+ reads",
    );
    expect(p.root.querySelector(".awiki-more-menu .reads-note")).toBeNull();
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
