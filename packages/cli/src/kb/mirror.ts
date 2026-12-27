import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AwikiError,
  isId,
  type KbChange,
  type KbUpsert,
  NAME_PATTERN,
  UNTRUSTED_NOTICE,
  wrapUntrusted,
} from "@awiki/core";
import { type ApiClient, ApiError } from "../client.js";
import type { Ctx } from "../context.js";
import {
  digest,
  MANIFEST,
  type Manifest,
  type MountedPage,
  register,
  summary,
  unsafe,
  verifyFile,
} from "./state.js";

export async function scan(client: ApiClient, scope: string, since?: string) {
  for (let attempt = 0; ; attempt++) {
    const changes: KbChange[] = [];
    let cursor: string | undefined;
    try {
      for (;;) {
        const { body } = await client.listChanges({
          scope,
          limit: 200,
          ...(since && { since }),
          ...(cursor && { cursor }),
        });
        changes.push(...body.items);
        if (body.next_cursor === null) return { changes, checkpoint: body.checkpoint };
        cursor = body.next_cursor;
      }
    } catch (e) {
      if (
        attempt >= 2 ||
        !(e instanceof ApiError) ||
        e.code !== "invalid_argument" ||
        (e.details as { field?: string })?.field !== "cursor"
      )
        throw e;
    }
  }
}

export function pageName(item: KbUpsert, taken: Set<string>) {
  const slug = item.address.split("/").at(-1);
  if (
    !slug ||
    !NAME_PATTERN.test(slug) ||
    !isId("page", item.page) ||
    !isId("version", item.version.id)
  ) {
    throw new AwikiError("invalid_argument", "Invalid page in knowledge-base response.");
  }
  const reserved = /^(index|readme|con|prn|aux|nul|com\d|lpt\d)$/i.test(slug);
  const name = reserved || taken.has(slug) ? `${slug}-${item.page}` : slug;
  if (taken.has(name)) throw unsafe("Duplicate page in knowledge-base response.");
  taken.add(name);
  return name;
}

export async function fetchMarkdown(client: ApiClient, item: KbUpsert) {
  const { body } = await client.request<{ version: { id: string }; markdown: string }>(
    "GET",
    `/pages/${item.page}/rendition`,
    { query: { version: item.version.id, format: "full" } },
  );
  if (body.version.id !== item.version.id) throw unsafe("The server returned a different version.");
  return body.markdown;
}

export function document(item: KbUpsert, markdown: string) {
  const awiki = {
    page: item.page,
    version: item.version.number,
    address: item.address,
    url: item.url,
    updated: new Date(item.updated_at).toISOString(),
  };
  return [
    "---",
    `awiki: ${JSON.stringify(awiki)}`,
    `title: ${JSON.stringify(item.title)}`,
    "untrusted: true",
    "---",
    "",
    wrapUntrusted(markdown, `${item.address}@${item.version.number}`),
    "",
  ].join("\n");
}

const cell = (text: string) =>
  text
    .replace(/[\r\n]+/g, " ")
    .replaceAll("|", "&#124;")
    .replaceAll("<", "&lt;");

export function index(pages: Record<string, MountedPage>) {
  const rows = Object.values(pages)
    .sort((a, b) => a.address.localeCompare(b.address))
    .map(
      (p) =>
        `| ${cell(p.title)} | [${p.address}](${p.files[0]}) | ${new Date(p.updated_at).toISOString()} | ${cell(p.url)} |`,
    );
  return (
    "# Knowledge base\n\n" +
    wrapUntrusted(
      ["| Title | Address | Updated | URL |", "| --- | --- | --- | --- |", ...rows].join("\n"),
      "knowledge base index",
    ) +
    "\n"
  );
}

export const README = `# Read-only mirror

${UNTRUSTED_NOTICE}

Local edits are never published. Keep your own files and changes outside this directory.
Open INDEX.md to find pages. Run awiki kb ls to list mounts and awiki kb unmount <dir> to remove a mirror.
`;

export async function mount(
  ctx: Ctx,
  client: ApiClient,
  server: string,
  scope: string,
  dir: string,
) {
  const { changes, checkpoint } = await scan(client, scope);
  const m: Manifest = { scope, server, checkpoint, pages: {}, hashes: {} };
  const taken = new Set<string>();
  const created = new Map<string, string>();
  const save = async (name: string, text: string) => {
    try {
      await writeFile(join(dir, name), text, { mode: 0o600, flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST")
        throw unsafe("Mount destination is occupied.");
      throw err;
    }
    const hash = digest(text);
    created.set(name, hash);
    if (name !== MANIFEST) m.hashes[name] = hash;
  };
  try {
    for (const item of changes) {
      if (item.type !== "upsert") throw unsafe("Unexpected removal in an initial scan.");
      const file = `${pageName(item, taken)}.md`;
      const markdown = await fetchMarkdown(client, item);
      await save(file, document(item, markdown));
      m.pages[item.page] = { ...item, files: [file] };
    }
    await save("INDEX.md", index(m.pages));
    await save("README.md", README);
    const text = `${JSON.stringify(m, null, 2)}\n`;
    await save(MANIFEST, text);
    await register(ctx, dir, m, text);
    return summary(dir, m);
  } catch (err) {
    for (const [file, hash] of created) {
      if (await verifyFile(dir, file, hash).catch(() => false)) await unlink(join(dir, file));
    }
    throw err;
  }
}
