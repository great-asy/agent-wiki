/** The limit applies to the UTF-8 rendition, before adding mount front matter. */
export const KB_SINGLE_FILE_BYTES = 400 * 1024;

export interface KbSection {
  title: string;
  markdown: string;
}

interface Mark {
  start: number;
  level: number;
  title: string;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/;

/** Find structural headings with their original offsets, including all original line endings. */
function sectionMarks(markdown: string) {
  const marks: Mark[] = [];
  let fence = "";
  let paragraph: number | null = null;
  for (const match of markdown.matchAll(/([^\r\n]*)(?:\r\n|[\r\n]|$)/g)) {
    const line = match[1] ?? "";
    const marker = FENCE.exec(line);
    const run = marker?.[1];
    if (fence) {
      if (run?.startsWith(fence) && !marker?.[2]?.trim()) fence = "";
      continue;
    }
    if (run && !(run[0] === "`" && marker?.[2]?.includes("`"))) {
      fence = run;
      paragraph = null;
      continue;
    }
    const atx = ATX.exec(line);
    if (atx?.[1]) {
      marks.push({
        start: match.index,
        level: atx[1].length,
        title: (atx[2] ?? "").replace(/(?:^|[ \t]+)#+[ \t]*$/, "").trim() || "Section",
      });
      paragraph = null;
      continue;
    }
    const setext = /^ {0,3}(=+|-+)[ \t]*$/.exec(line);
    if (setext && paragraph !== null) {
      marks.push({
        start: paragraph,
        title: markdown.slice(paragraph, match.index).trim().replace(/\s+/g, " "),
        level: setext[1]?.startsWith("=") ? 1 : 2,
      });
      paragraph = null;
    } else if (line.trim() && !/^(?: {4}|\t| {0,3}(?:>|[-+*]\s|\d+[.)]\s))/.test(line)) {
      paragraph ??= match.index;
    } else {
      paragraph = null;
    }
  }
  return marks;
}

/**
 * Lossless page sections (§13.5). A lone leading H1 names the whole page;
 * use its shallowest subheading for cuts. Keep all introductory material with
 * the first section. With no headings there is one complete content section.
 */
export function splitKbMarkdown(markdown: string): KbSection[] | null {
  if (new TextEncoder().encode(markdown).byteLength <= KB_SINGLE_FILE_BYTES) return null;
  const marks = sectionMarks(markdown);
  if (!marks.length) return [{ title: "Content", markdown }];
  const hasPageTitle =
    marks[0]?.level === 1 && marks.length > 1 && marks.slice(1).every((mark) => mark.level > 1);
  const candidates = hasPageTitle ? marks.slice(1) : marks;
  const level = candidates.reduce((min, mark) => Math.min(min, mark.level), 6);
  const cuts = candidates.filter((mark) => mark.level === level);
  return cuts.map((mark, i) => ({
    title: mark.title,
    markdown: markdown.slice(i === 0 ? 0 : mark.start, cuts[i + 1]?.start),
  }));
}
