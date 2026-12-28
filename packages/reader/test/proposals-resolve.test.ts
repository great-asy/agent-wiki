// @vitest-environment happy-dom
import { act } from "preact/test-utils";
import { describe, expect, it } from "vitest";
import { flush, input } from "./frame.js";
import {
  accepted,
  api,
  BASE,
  EVIL,
  HEAD,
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
 * Resolving a conflicting merge proposal in the review view, one region at a
 * time, and publishing it with `content` (§7.10, D55, #234). Kinds, stale
 * comparisons and retries: `proposals-resolve-flow.test.ts`.
 */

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
    // Unresolved: both sides shown, each named, marked as not resolved.
    expect(regions().map((e) => e.dataset.resolved)).toEqual(["no", "no"]);
    const first = regions()[0] as HTMLElement;
    expect(first.textContent).toContain("<p>ONE target</p>");
    expect(first.textContent).toContain("<p>ONE fork</p>");
    const sides = [...first.querySelectorAll<HTMLElement>("[data-side]")];
    expect(sides.map((e) => [e.dataset.side, e.textContent])).toEqual([
      ["ours", "This page (v4)"],
      ["theirs", "Proposal (v3)"],
    ]);
    // Each name comes right before its side's lines.
    expect(sides[0]?.nextElementSibling?.textContent).toBe("<p>ONE target</p>\n");
    expect(sides[1]?.nextElementSibling?.textContent).toBe("<p>ONE fork</p>\n");
    expect(preview?.querySelector("img")).toBeNull();
    p.pick(1, "Keep this page's");
    expect(regions().map((e) => e.dataset.resolved)).toEqual(["yes", "no"]);
    expect(regions()[0]?.textContent).toContain("keeping this page's");
    expect(regions()[0]?.textContent).not.toContain("<p>ONE fork</p>");
    // Resolved: one text, no side names.
    expect(regions()[0]?.querySelector("[data-side]")).toBeNull();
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

  it("refuses to publish this merge's marker lines left in the text, as accept --file does", async () => {
    const s = server(BASE, LIVE_BODY, HEAD_BODY);
    const { calls } = api(s, onAccept(accepted));
    const p = await openReview();
    p.pick(1, "Keep this page's");
    p.pick(2, "Edit");
    const area = p.region(2).querySelector("textarea") as HTMLTextAreaElement;
    // This merge's <<<<<<< (and the ======= after it); `>>>>>>> mine` is no label of it.
    p.type(area, "<<<<<<< target v4\n<p>FOUR target</p>\n=======\n<p>four</p>\n>>>>>>> mine");
    const refused = p.button("Remove the conflict markers to publish");
    expect(refused.disabled).toBe(true);
    expect(p.root.textContent).toContain("still has conflict marker lines (lines 5, 7)");
    act(() => refused.click());
    await flush();
    expect(writes(calls)).toEqual([]);
    // Only the base section's marker left behind: refused too.
    p.type(area, "<p>FOUR target</p>\n||||||| base v2\n<p>four</p>");
    expect(p.root.textContent).toContain("still has conflict marker lines (line 6)");
    expect(p.button("Remove the conflict markers to publish").disabled).toBe(true);
    // This proposal's labels with other version numbers (a file from before live
    // moved on, pasted back): still this merge's, refused as by accept --file.
    p.type(area, "<<<<<<< target v3\n<p>four</p>");
    expect(p.root.textContent).toContain("still has conflict marker lines (line 5)");
    p.type(area, "<p>four</p>\n>>>>>>> proposal mp_5h7j9k1m3n5p v2");
    expect(p.root.textContent).toContain("still has conflict marker lines (line 6)");
    expect(p.button("Remove the conflict markers to publish").disabled).toBe(true);
    // A setext underline alone is not a marker, as for the CLI.
    p.type(area, "Four\n=======");
    p.click("Publish merge");
    await flush();
    expect(writes(calls)).toHaveLength(1);
  });

  it("publishes marker-like lines the page has of its own, as accept --file does", async () => {
    // A page about merging: other merges' markers are its text, in the clean runs and
    // in a side, another proposal's label included.
    const own = "<<<<<<< x\n=======\n>>>>>>> y\n";
    const base = `${own}<p>one</p>\n`;
    const live = `${own}<p>ONE target</p>\n`;
    const head = `${own}<p>ONE fork</p>\n>>>>>>> proposal mp_other v3\n`;
    const s = server(base, live, head);
    const { calls } = api(s, onAccept(accepted));
    const p = await openReview();
    expect(p.region(1)).toBeTruthy();
    p.pick(1, "Take the proposal's");
    expect(p.root.textContent).not.toContain("still has conflict marker lines");
    p.click("Publish merge");
    await flush();
    expect(calls.at(-1)?.body).toEqual({ head: HEAD, base_version: LIVE, content: head });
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
});
