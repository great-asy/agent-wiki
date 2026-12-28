/** Reading a command's `--help` text for the MCP tools (`tools.ts`): its prose and what each option does. */

export interface Help {
  /** The prose, without the usage lines, the options and the examples. */
  prose: string;
  options: Map<string, string>;
}

/** `  --title <text>   Page title`, `  --link <rel>=<url> …`, `  --link read|edit …`, `  --open  …`. */
const OPTION =
  /^ {2}--([a-z-]+)(?: (?:"?<[^>]+>"?(?:=<[^>]+>)?|[a-z]+\|[a-z|]+))?(?: {2,}| (?=[A-Z]))(\S.*)$/;

/** Splits a command's help text into prose and what each option does. */
export function parseHelp(text: string): Help {
  const options = new Map<string, string>();
  const prose: string[] = [];
  let skipping = true; // the usage lines
  let option: string | null = null;
  for (const line of text.split("\n")) {
    if (/^(Usage|Examples):/.test(line)) {
      skipping = true;
      option = null;
      continue;
    }
    if (line.trim() === "") {
      skipping = false;
      option = null;
      prose.push("");
      continue;
    }
    const m = OPTION.exec(line);
    if (m) {
      option = m[1] as string;
      options.set(option, m[2] as string);
    } else if (option && /^ {4,}/.test(line)) {
      options.set(option, `${options.get(option)} ${line.trim()}`);
    } else if (!skipping && !/^Options:$/.test(line)) {
      option = null;
      prose.push(line);
    }
  }
  return {
    prose: prose
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    options,
  };
}
