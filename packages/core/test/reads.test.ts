import { describe, expect, it } from "vitest";
import { readsSummary, readWindowText } from "../src/reads.js";

/** The words for read counts that `awiki reads` and the reader share (D54, #192). */
describe("readsSummary", () => {
  const hidden = { readers: null, reads: null } as const;

  it.each([
    [{ readers: 5, reads: 10 }, "5+ readers, 10+ reads"],
    [{ readers: 10, reads: 25 }, "10+ readers, 25+ reads"],
    [hidden, "not shown"],
  ])("%j → %s", (w, text) => {
    expect(readWindowText(w)).toBe(text);
  });

  it("gives both windows and a note only when one is hidden", () => {
    const shown = { readers: 5, reads: 5 };
    expect(
      readsSummary({ through: "2026-12-26", last_7_days: shown, last_30_days: shown }),
    ).toEqual({
      span: "UTC days up to 2026-12-26",
      windows: [
        { label: "last 7 days", text: "5+ readers, 5+ reads" },
        { label: "last 30 days", text: "5+ readers, 5+ reads" },
      ],
      note: null,
    });
    for (const [week, month] of [
      [hidden, shown],
      [hidden, hidden],
    ] as const) {
      const s = readsSummary({ through: "2026-12-26", last_7_days: week, last_30_days: month });
      expect(s.note).toBe(
        "Not shown: a count appears only once 6 or more people have read the page in that window, on UTC days that are over and counted (up to 2026-12-26).",
      );
      // Hidden also before the first fold and for a page published after `through`:
      // never worded as a number of readers.
      expect(s.note).not.toMatch(/fewer|less than/i);
    }
  });
});
