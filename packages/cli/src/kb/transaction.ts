import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Ctx } from "../context.js";
import { readJson, writeJson } from "../store.js";
import {
  digest,
  fileHash,
  loadMount,
  MANIFEST,
  type Manifest,
  missing,
  register,
  registration,
  removeManagedFiles,
  unmount,
  unsafe,
} from "./state.js";

const serialized = (manifest: Manifest) => `${JSON.stringify(manifest, null, 2)}\n`;
const errorCode = (e: unknown) => (e as NodeJS.ErrnoException).code;

/** Each process owns its own ticket. A simultaneous start may ask both callers to retry. */
export async function exclusive<T>(ctx: Ctx, dir: string, run: () => Promise<T>): Promise<T> {
  const reg = registration(ctx, dir),
    folder = dirname(reg),
    prefix = `${basename(reg)}.writer-`;
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const mine = await mkdtemp(join(folder, `${prefix}${process.pid}-`));
  try {
    for (const name of await readdir(folder)) {
      if (!name.startsWith(prefix) || name === basename(mine)) continue;
      const pid = Number(name.slice(prefix.length).split("-")[0]);
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      try {
        process.kill(pid, 0);
      } catch (e) {
        if (errorCode(e) === "ESRCH") {
          await rmdir(join(folder, name)).catch(() => {});
          continue;
        }
        if (errorCode(e) !== "EPERM") throw e;
      }
      throw unsafe("Another process is updating this mount. Retry after it finishes.");
    }
    return await run();
  } finally {
    await rmdir(mine);
  }
}

interface Journal {
  baseDigest: string;
  previous: Manifest;
  device: string;
  inode: string;
  next: Manifest;
  stage: string;
  count: number;
}

const pending = (ctx: Ctx, dir: string) => `${registration(ctx, dir)}.pending`;

async function stageExists(dir: string, j: Journal) {
  const stat = await lstat(join(dir, j.stage), { bigint: true }).catch((e) => {
    if (missing(e)) return null;
    throw e;
  });
  if (!stat) return false;
  if (!stat.isDirectory() || String(stat.dev) !== j.device || String(stat.ino) !== j.inode)
    throw unsafe("The mount staging directory was replaced.");
  return true;
}
async function clearStage(dir: string, j: Journal) {
  const stage = join(dir, j.stage);
  if (!(await stageExists(dir, j))) return;
  // Only unlink our numbered temporaries. The directory may contain unrelated files.
  for (const name of await readdir(stage)) {
    if (!/^(0|[1-9]\d*)$/.test(name) || Number(name) >= j.count) continue;
    if (!(await stageExists(dir, j))) throw unsafe("The mount staging directory disappeared.");
    await unlink(join(stage, name));
  }
  await rmdir(stage).catch((e) => {
    if (!["ENOTEMPTY", "EEXIST"].includes(errorCode(e) ?? "")) throw e;
  });
}

export async function syncState(ctx: Ctx, dir: string) {
  const journal = await readJson<Journal | null>(pending(ctx, dir), null);
  if (!journal) {
    const base = await loadMount(ctx, dir);
    return { base, baseDigest: digest(serialized(base)), reconcile: false };
  }
  // This journal lives beside the trusted registration, outside the mirror. The
  // manifest may have been renamed just before the process stopped.
  const actual = await fileHash(dir, MANIFEST);
  if (!actual || (actual !== journal.baseDigest && actual !== digest(serialized(journal.next)))) {
    throw unsafe("The mount manifest was changed during recovery.");
  }
  const hashes: Record<string, string> = {};
  for (const name of new Set([
    ...Object.keys(journal.previous.hashes),
    ...Object.keys(journal.next.hashes),
  ])) {
    const hash = await fileHash(dir, name);
    if (hash === null) continue;
    if (hash !== journal.previous.hashes[name] && hash !== journal.next.hashes[name]) {
      throw unsafe(`A managed file changed during recovery: ${name}`);
    }
    hashes[name] = hash;
  }
  await clearStage(dir, journal);
  // A partially installed page can own files in both layouts. Only reuse
  // complete layouts whose files all correspond to the same rendition.
  const pages: Manifest["pages"] = {};
  for (const prior of [journal.previous, journal.next]) {
    for (const [id, page] of Object.entries(prior.pages)) {
      const files = page.files.filter((f) => hashes[f] && hashes[f] === prior.hashes[f]);
      if (!files.length) continue;
      const existing = pages[id];
      const owned = [...new Set([...(existing?.files ?? []), ...files])];
      const complete = files.length === page.files.length && owned.length === files.length;
      pages[id] = complete ? page : { ...page, files: owned, rendition_revision: "" };
    }
  }
  return {
    base: { ...journal.previous, pages, hashes, needs_full: true },
    baseDigest: actual,
    reconcile: true,
  };
}

/** Authenticate new destinations before writing the journal, then install staged files
 * and commit the manifest last. Recovery always re-enumerates with live permissions. */
export async function commitSync(
  ctx: Ctx,
  dir: string,
  base: Manifest,
  baseDigest: string,
  next: Manifest,
  writes: Map<string, string>,
) {
  const obsolete: Record<string, string> = {};
  for (const [name, hash] of Object.entries(base.hashes)) {
    if (!Object.hasOwn(next.hashes, name)) obsolete[name] = hash;
  }
  const before = { ...base.hashes };
  for (const name of [...Object.keys(obsolete), ...writes.keys()]) {
    const hash = await fileHash(dir, name);
    if (hash !== null && hash !== base.hashes[name])
      throw unsafe(`Refusing to overwrite a changed or unrelated file: ${name}`);
    if (hash === null) delete before[name];
  }
  if ((await fileHash(dir, MANIFEST)) !== baseDigest) throw unsafe("The mount manifest changed.");
  const stage = await mkdtemp(join(dir, ".awiki-stage-"));
  const stat = await lstat(stage, { bigint: true });
  const journal: Journal = {
    baseDigest,
    previous: { ...base, hashes: before },
    device: String(stat.dev),
    inode: String(stat.ino),
    next,
    stage: basename(stage),
    count: writes.size + 1,
  };
  try {
    await writeJson(pending(ctx, dir), journal, 0o600);
  } catch (err) {
    await rmdir(stage);
    throw err;
  }
  const checkStage = async () => {
    if (!(await stageExists(dir, journal)))
      throw unsafe("The mount staging directory disappeared.");
  };
  let n = 0;
  for (const text of writes.values()) {
    await checkStage();
    await writeFile(join(stage, String(n++)), text, { flag: "wx", mode: 0o600 });
  }
  const text = serialized(next);
  await checkStage();
  await writeFile(join(stage, String(n)), text, { flag: "wx", mode: 0o600 });
  await removeManagedFiles(dir, obsolete);
  n = 0;
  for (const name of writes.keys()) {
    const parent = dirname(name);
    if (parent !== ".") {
      const path = join(dir, parent);
      await mkdir(path, { mode: 0o700 }).catch((e) => {
        if (errorCode(e) !== "EEXIST") throw e;
      });
    }
    const to = join(dir, name),
      from = join(stage, String(n++)),
      hash = await fileHash(dir, name);
    await checkStage();
    if ((await fileHash(stage, basename(from))) !== next.hashes[name])
      throw unsafe("A staged file was replaced.");
    if (hash === null) {
      // link is exclusive and also works when a new name is claimed between checks.
      await link(from, to);
      await unlink(from);
    } else {
      if (hash !== before[name]) throw unsafe(`A managed file changed: ${name}`);
      await rename(from, to);
    }
  }
  await checkStage();
  if ((await fileHash(dir, MANIFEST)) !== baseDigest) throw unsafe("The mount manifest changed.");
  if ((await fileHash(stage, String(n))) !== digest(text))
    throw unsafe("The staged manifest was replaced.");
  await rename(join(stage, String(n)), join(dir, MANIFEST));
  await register(ctx, dir, next, text);
  await clearStage(dir, journal);
  await unlink(pending(ctx, dir));
}

/** Also permits an offline unmount after an interrupted installation. */
export function unmountSyncState(ctx: Ctx, dir: string) {
  return exclusive(ctx, dir, async () => {
    const { base, reconcile } = await syncState(ctx, dir);
    const result = await unmount(ctx, dir, base);
    if (reconcile) await unlink(pending(ctx, dir));
    return result;
  });
}
