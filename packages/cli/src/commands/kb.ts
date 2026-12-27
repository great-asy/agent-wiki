import { setTimeout as delay } from "node:timers/promises";
import { AwikiError, isId, NAME_PATTERN } from "@awiki/core";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, clientFor, emit, type Output, serverFor } from "../context.js";
import { mount } from "../kb/mirror.js";
import { directory, mounts } from "../kb/state.js";
import { syncMount } from "../kb/sync.js";
import { unmountSyncState } from "../kb/transaction.js";
import { resolveFolder } from "./folder.js";

export const KB_FLAGS = { watch: "boolean" } as const;

export const KB_HELP = `Usage: awiki kb mount <space|folder-id|space/path> <dir>
       awiki kb sync [<dir>] [--watch]
       awiki kb ls
       awiki kb unmount <dir>

Mount writes a read-only Markdown mirror, INDEX.md and a private file map.
Use a new or empty directory. Folders include descendants. The signed-in
account needs read access. Hidden or unknown scopes can yield zero pages.
Use --server <url> to choose the server. Local edits never publish.
Sync refreshes one mount, or all registered mounts when no directory is given.
Watch repeats every 30 seconds and emits one report per poll until interrupted.
Unmount removes managed files only. Move modified copies aside first.

--json returns { dir, scope, server, pages } per mount. Sync adds upserted,
removed and fetched counts. Listing and syncing all mounts return { items: [...] }.
Examples:
  awiki kb mount team ./notes --json
  awiki kb mount "team/Design/Reports" ./reports --json
  awiki kb sync ./notes --json
  awiki kb ls --json
  awiki kb unmount ./reports --json
`;

export async function kb(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const [action, subject, target] = args.positionals;
  const watch = boolFlag(args, "watch");
  if (watch && action !== "sync")
    throw new AwikiError("invalid_argument", "--watch applies to kb sync.");
  if (action === "sync" && args.positionals.length <= 2) {
    const flag = stringFlag(args, "server");
    const once = async () => {
      const dirs = subject ? [subject] : (await mounts(ctx)).map((m) => m.dir);
      const items = [];
      for (const dir of dirs) items.push(await syncMount(ctx, await directory(ctx, dir), flag));
      return emit(
        ctx,
        subject ? items[0] : { items },
        items
          .map((m) => `Synced ${m.dir}: ${m.upserted} updated, ${m.removed} removed.`)
          .join("\n") || "No mounts.",
      );
    };
    if (!watch) return once();
    if (!ctx.io.print || !ctx.io.waitForShutdown)
      throw new AwikiError("invalid_argument", "Watch requires a streaming CLI.");
    const abort = new AbortController();
    void ctx.io.waitForShutdown().then(() => abort.abort());
    do {
      ctx.io.print((await once()).stdout);
      await delay(30_000, undefined, { signal: abort.signal }).catch((err) => {
        if (!abort.signal.aborted) throw err;
      });
    } while (!abort.signal.aborted);
    return { stdout: "" };
  }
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
    const dir = await directory(ctx, subject);
    const result = await unmountSyncState(ctx, dir);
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
    "Expected kb mount <scope> <dir>, sync [<dir>], ls or unmount <dir>.",
    { hint: "Run awiki kb --help for examples." },
  );
}
