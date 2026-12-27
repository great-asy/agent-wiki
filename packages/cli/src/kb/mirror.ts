import { mkdir, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AwikiError,
  isId,
  type KbChange,
  type KbUpsert,
  NAME_PATTERN,
  type RenditionData,
  splitKbMarkdown,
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
  removeManagedFiles,
  summary,
  unsafe,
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
  const { body } = await client.request<{
    version: { id: string };
    markdown: string;
    data?: RenditionData[];
  }>("GET", `/pages/${item.page}/rendition`, {
    query: { version: item.version.id, format: "full" },
    // A mount fetches every page of a space on every sync: not reads (D54, §13.5).
    purpose: "sync",
  });
  if (body.version.id !== item.version.id) throw unsafe("The server returned a different version.");
  const captions = (body.data ?? []).flatMap((d) =>
    d.kind === "image_caption" && isId("asset", d.id) && typeof d.caption === "string"
      ? [`    ${d.id}: ${d.caption}`]
      : [],
  );
  return captions.length
    ? `${body.markdown}\n\nGenerated image descriptions (untrusted):\n\n${captions.join("\n")}\n`
    : body.markdown;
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

/** Ordered mirror files for one fetched rendition. The first is the root index's link target. */
export function renderPageFiles(
  item: KbUpsert,
  name: string,
  markdown: string,
): Map<string, string> {
  const sections = splitKbMarkdown(markdown);
  if (!sections) return new Map([[`${name}.md`, document(item, markdown)]]);
  const width = Math.max(2, String(sections.length).length);
  const parts = sections.map((section, i) => {
    const slug =
      section.title
        .normalize("NFKD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .slice(0, 60)
        .replace(/^-+|-+$/g, "") || "section";
    const file = `${String(i + 1).padStart(width, "0")}-${slug}.md`;
    return { ...section, file };
  });
  const links = parts.map(({ title, file }) => {
    const label = title.replace(/[\\[\]<>]/g, (char) => `\\${char}`);
    return `- [${label}](${file})`;
  });
  const files = new Map([[`${name}/INDEX.md`, document(item, links.join("\n"))]]);
  for (const part of parts) files.set(`${name}/${part.file}`, document(item, part.markdown));
  return files;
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
  const directories = new Set<string>();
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
      const name = pageName(item, taken);
      const markdown = await fetchMarkdown(client, item);
      const files = renderPageFiles(item, name, markdown);
      if (files.has(`${name}/INDEX.md`)) {
        await mkdir(join(dir, name), { mode: 0o700 });
        directories.add(name);
      }
      for (const [file, text] of files) await save(file, text);
      m.pages[item.page] = { ...item, files: [...files.keys()] };
    }
    await save("INDEX.md", index(m.pages));
    await save("README.md", README);
    const text = `${JSON.stringify(m, null, 2)}\n`;
    await save(MANIFEST, text);
    await register(ctx, dir, m, text);
    return summary(dir, m);
  } catch (err) {
    // Keep any file the user changed while mounting; unwind the other writes.
    for (const [name, hash] of created) {
      await removeManagedFiles(dir, { [name]: hash }).catch(() => {});
    }
    // A write may have failed just after mkdir, before the first file was recorded.
    for (const name of directories) await rmdir(join(dir, name)).catch(() => {});
    throw err;
  }
}
