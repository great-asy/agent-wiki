import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rmdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { AwikiError, type KbUpsert } from "@awiki/core";
import type { Ctx } from "../context.js";
import { readJson, writeJson } from "../store.js";

export const MANIFEST = ".awiki-mount.json";
export const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export interface MountedPage extends KbUpsert {
  files: string[];
}

export interface Manifest {
  server: string;
  scope: string;
  checkpoint: string;
  needs_full?: boolean;
  pages: Record<string, MountedPage>;
  hashes: Record<string, string>;
}

export function summary(dir: string, m: Manifest) {
  return { dir, server: m.server, scope: m.scope, pages: Object.keys(m.pages).length };
}

type Registration = ReturnType<typeof summary> & { digest: string };

function registry(ctx: Ctx) {
  return join(ctx.paths.stateDir, "kb");
}

export function registration(ctx: Ctx, dir: string) {
  return join(registry(ctx), `${digest(dir)}.json`);
}

export async function register(ctx: Ctx, dir: string, m: Manifest, text: string) {
  await writeJson(registration(ctx, dir), { ...summary(dir, m), digest: digest(text) }, 0o600);
}

export async function mounts(ctx: Ctx) {
  const files = await readdir(registry(ctx)).catch((error) => {
    if (missing(error)) return [];
    throw error;
  });
  const items = [];
  for (const file of files.sort()) {
    if (!/^[0-9a-f]{64}\.json$/.test(file)) continue;
    const entry = await readJson<Registration | null>(join(registry(ctx), file), null);
    if (entry) {
      const { dir, server, scope, pages } = entry;
      items.push({ dir, server, scope, pages });
    }
  }
  return items;
}

export function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

export function unsafe(reason: string) {
  return new AwikiError("conflict", reason, {
    hint: "Keep personal files outside the mirror. Use a new, empty directory for a new mount.",
  });
}

export async function directory(ctx: Ctx, arg: string, create = false) {
  const path = resolve(ctx.io.cwd, arg);
  if (create) await mkdir(path, { mode: 0o700, recursive: true });
  const stat = await lstat(path).catch((err) => {
    if (missing(err)) throw new AwikiError("not_found", "No such mount directory.");
    throw err;
  });
  if (!stat.isDirectory()) throw unsafe("A mount needs a directory, not a file or symlink.");
  const dir = await realpath(path);
  if (create && ((await readdir(dir)).length || (await readJson(registration(ctx, dir), null)))) {
    throw unsafe("The mount directory is occupied or already registered.");
  }
  return dir;
}

/** The local registration authenticates the file map before it can direct any deletion. */
export async function loadMount(ctx: Ctx, dir: string): Promise<Manifest> {
  const entry = await readJson<Registration | null>(registration(ctx, dir), null);
  if (!entry || entry.dir !== dir)
    throw new AwikiError("not_found", "Not a registered mount.", {
      hint: "Run awiki kb ls to find the mount directory.",
    });
  const file = join(dir, MANIFEST);
  if (!(await lstat(file)).isFile()) throw unsafe("The mount manifest is not a regular file.");
  const text = await readFile(file, "utf8");
  if (digest(text) !== entry.digest) throw unsafe("The mount manifest was changed.");
  return JSON.parse(text);
}

/** Mounts manage root files and files exactly one directory below the root. */
function parentOf(name: string) {
  const parts = name.split("/");
  if (
    parts.length > 2 ||
    parts.some((s) => !/^[a-zA-Z0-9._-]+$/.test(s) || s === "." || s === "..")
  ) {
    throw unsafe("Invalid managed file path.");
  }
  return parts.length === 2 ? parts[0] : undefined;
}

async function statIfPresent(path: string) {
  return lstat(path).catch((err) => {
    if (missing(err)) return null;
    throw err;
  });
}

export async function fileHash(dir: string, name: string): Promise<string | null> {
  const parent = parentOf(name);
  if (parent) {
    const stat = await statIfPresent(join(dir, parent));
    if (!stat) return null;
    if (!stat.isDirectory()) throw unsafe(`A managed directory was replaced: ${parent}`);
  }
  const file = join(dir, name);
  const stat = await statIfPresent(file);
  if (!stat) return null;
  if (!stat.isFile()) {
    throw unsafe(`A managed file was changed or replaced: ${name}`);
  }
  return digest(await readFile(file));
}

export async function verifyFile(dir: string, name: string, expected: string) {
  const hash = await fileHash(dir, name);
  if (hash === null) return false;
  if (hash !== expected) throw unsafe(`A managed file was changed: ${name}`);
  return true;
}

/** Preflight the whole group before unlinking. Keep unrelated files in section directories. */
export async function removeManagedFiles(dir: string, hashes: Record<string, string>) {
  const files = [];
  const parents = new Set<string>();
  for (const [name, hash] of Object.entries(hashes)) {
    if (await verifyFile(dir, name, hash)) files.push(name);
    const parent = parentOf(name);
    if (parent) parents.add(parent);
  }
  for (const name of files) await unlink(join(dir, name));
  for (const parent of parents) {
    await rmdir(join(dir, parent)).catch((err) => {
      if (!missing(err) && err.code !== "ENOTEMPTY" && err.code !== "EEXIST") throw err;
    });
  }
}

export async function unmount(ctx: Ctx, dir: string, m: Manifest) {
  await removeManagedFiles(dir, m.hashes);
  await unlink(join(dir, MANIFEST));
  await unlink(registration(ctx, dir));
  return summary(dir, m);
}
