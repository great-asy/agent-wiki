import { describe, expect, it } from "vitest";
import { KB_SINGLE_FILE_BYTES, splitKbMarkdown } from "../src/kb-sections.js";

const padding = "a".repeat(KB_SINGLE_FILE_BYTES);
describe("lossless KB sections (§13.5)", () => {
  it("splits only above 400 KiB of UTF-8, preserving a heading-free rendition", () => {
    const exact = "🚲".repeat(KB_SINGLE_FILE_BYTES / 4);
    expect(splitKbMarkdown(exact)).toBeNull();
    expect(splitKbMarkdown(`${exact}!`)).toEqual([{ title: "Content", markdown: `${exact}!` }]);
  });
  it("keeps the preamble and splits below a single H1, preserving repeated headings and CRLF", () => {
    const first = `${padding}\r\n\r\n# 文書\r\n\r\nintro\r\n## Repeated ###\r\n### Deep\r\n`;
    const second = "## Repeated\r\nß🚲";
    expect(splitKbMarkdown(first + second)).toEqual([
      { title: "Repeated", markdown: first },
      { title: "Repeated", markdown: second },
    ]);
  });
  it("keeps long backtick and tilde fences intact, including shorter runs and false closing lines", () => {
    const first = [
      "# One",
      "~~~~txt",
      "~~~",
      "# Fake",
      "~~~~ trailing",
      "# Fake again",
      "~~~~",
      "\u0060".repeat(5),
      "\u0060".repeat(3),
      "# Still code",
      "\u0060".repeat(6),
      padding,
      "",
    ].join("\n");
    const second = "# Two\n#### Nested\n~~~~\n# Last heading is code";
    expect(splitKbMarkdown(first + second)).toEqual([
      { title: "One", markdown: first },
      { title: "Two", markdown: second },
    ]);
  });
  it("recognizes underlined titles and preserves content before them", () => {
    const first = `${padding}\n\nDocument\n========\n\nUsage\n-----\nBody\n\n`;
    const second = "More\nnotes\n-----\nOther notes";
    expect(splitKbMarkdown(first + second)).toEqual([
      { title: "Usage", markdown: first },
      { title: "More notes", markdown: second },
    ]);
  });
});
