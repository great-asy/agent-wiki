import { AwikiError, isId, NAME_PATTERN } from "@awiki/core";
import { type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, clientFor, emit, type Output, serverFor } from "../context.js";
import { mount } from "../kb/mirror.js";
import { directory, mounts, unmount } from "../kb/state.js";
import { resolveFolder } from "./folder.js";

export const KB_FLAGS = {} as const;

export const KB_HELP = `Usage: awiki kb mount <space|folder-id|space/path> <dir>
       awiki kb ls
       awiki kb unmount <dir>

Mount writes a read-only Markdown mirror, INDEX.md and a private file map.
Use a new or empty directory. Folders include descendants. The signed-in
account needs read access. Hidden or unknown scopes can yield zero pages.
Use --server <url> to choose the server. Local edits never publish.
Unmount removes managed files only. Move modified copies aside first.

--json returns { dir, scope, server, pages } or { items: [...] } for ls.
Examples:
  awiki kb mount team ./notes --json
  awiki kb mount "team/Design/Reports" ./reports --json
  awiki kb ls --json
  awiki kb unmount ./reports --json
`;

export async function kb(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const [action, subject, target] = args.positionals;
  if (action === "ls" && args.positionals.length === 1) {
    const items = await mounts(ctx);
    return emit(
      ctx,
      { items },
      items.map((m) => `${m.dir}  ${m.scope}  ${m.pages} pages  ${m.server}`).join("\n") ||
        "No mounts.",
    );
  }
  if (action === "unmount" && subject && args.positionals.length === 2) {
    const result = await unmount(ctx, await directory(ctx, subject));
    return emit(ctx, result, `Unmounted ${result.dir}.`);
  }
  if (action === "mount" && subject && target && args.positionals.length === 3) {
    const { server } = await serverFor(ctx, stringFlag(args, "server"));
    const client = await clientFor(ctx, server);
    const slash = subject.indexOf("/");
    const scope =
      slash > 0
        ? (await resolveFolder(client, subject.slice(0, slash), subject.slice(slash + 1))).folder.id
        : subject;
    if (!isId("folder", scope) && !NAME_PATTERN.test(scope)) {
      throw new AwikiError(
        "invalid_argument",
        "Give a space name, folder id or space/folder path.",
      );
    }
    const result = await mount(ctx, client, server, scope, await directory(ctx, target, true));
    return emit(ctx, result, `Mounted ${result.pages} pages in ${result.dir}.`);
  }
  throw new AwikiError(
    "invalid_argument",
    "Expected kb mount <scope> <dir>, ls or unmount <dir>.",
    { hint: "Run awiki kb --help for examples." },
  );
}
