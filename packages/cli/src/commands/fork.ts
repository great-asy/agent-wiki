/**
 * `awiki fork <page>[@version]` (§7.10, §10, D55): copies one version of a
 * page into a new private page of your own, on `POST /pages/:id/forks` (hard
 * rule 1). The page goes through `resolvePage` (hard rule 3), so a pinned
 * `@3` or `@v_…` picks the base; without one the live version is forked.
 */
import { wrapUntrusted } from "@awiki/core";
import type { Page, Version } from "../api-types.js";
import { type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, emit, type Output } from "../context.js";
import { pageOut, versionOut } from "../marked.js";
import { collectProvenance } from "../provenance.js";
import { resolvePage, versionQuery } from "../target.js";
import { folderSpace, resolveFolder } from "./folder.js";

export const FORK_FLAGS = {
  space: "string",
  slug: "string",
  title: "string",
  folder: "string",
} as const;

interface ForkSource {
  page: { id: string; address: string };
  version: { id: string; number: number };
}

interface ForkResult {
  page: Page;
  version: Version;
  forked_from: ForkSource;
  missing_assets?: string[];
}

export async function fork(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  const space = stringFlag(args, "space");
  // Resolve --folder before writing anything, so a typo fails fast (D31).
  const folderPath = stringFlag(args, "folder");
  const folder = folderPath
    ? (await resolveFolder(t.client, await folderSpace(t.client, space), folderPath)).folder.id
    : undefined;
  const body: Record<string, unknown> = {
    provenance: await collectProvenance({
      mode: "default",
      env: ctx.io.env,
      cwd: ctx.io.cwd,
      hostname: ctx.io.hostname,
      paths: ctx.paths,
      client: ctx.io.client,
    }),
  };
  const version = versionQuery(t, undefined);
  if (version !== undefined) body.version = version;
  if (space !== undefined) body.space = space;
  const slug = stringFlag(args, "slug");
  if (slug !== undefined) body.slug = slug;
  const title = stringFlag(args, "title");
  if (title !== undefined) body.title = title;
  if (folder !== undefined) body.folder = folder;

  // One Idempotency-Key for every retry of this request: a lost answer never makes two forks.
  const res = await t.client.request<ForkResult>("POST", `/pages/${t.page}/forks`, {
    body,
    idempotent: true,
  });
  const r = res.body;
  const missing = r.missing_assets ?? [];
  const from = `${r.forked_from.page.address}@${r.forked_from.version.number}`;
  const lines = [
    `forked ${from} into ${r.page.address} (v${r.version.number}, private)  ${r.page.url}`,
    ...(missing.length
      ? [
          `${missing.length} asset${missing.length === 1 ? " was" : "s were"} deleted since: ${missing.join(", ")}`,
        ]
      : []),
    wrapUntrusted(r.version.title, `${r.page.address} title`),
  ];
  return emit(
    ctx,
    {
      page: pageOut(r.page),
      version: versionOut(r.version, r.page.address),
      forked_from: r.forked_from,
      ...(missing.length ? { missing_assets: missing } : {}),
      next: [`awiki pull ${r.page.id}`, `awiki share ${r.page.id} --visibility <v>`],
    },
    lines.join("\n"),
  );
}
