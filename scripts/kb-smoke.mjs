// §20.5: run after pnpm build. No external server, credentials or persistent state.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createToken, createUser, transaction } from "../packages/server/dist/index.js";
import { loadStartConfig, startServer } from "../packages/server/dist/start/index.js";

const bin = fileURLToPath(new URL("../packages/cli/dist/bin.js", import.meta.url));
const home = await realpath(await mkdtemp(join(tmpdir(), "awiki-sync-")));
const dir = join(home, "mirror");
const reads = [];
function count({ request }) {
  const path = request.url.split("?")[0];
  if (path.endsWith("/rendition")) reads.push(path);
}

async function check(server) {
  const token = (handle) =>
    transaction(server.db, async (tx) => {
      const { user } = await createUser(tx, { handle, displayName: handle });
      const result = await createToken(tx, {
        userId: user.id,
        name: "smoke",
        scopes: ["read", "write", "share"],
      });
      return result.secret;
    });
  const author = await token("author");
  const reader = await token("reader");
  const api = async (path, body) => {
    const result = await fetch(`${server.appAddress}/api/v1${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${author}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert(result.ok, `${path} returned HTTP ${result.status}`);
    return result.json();
  };
  async function cli(secret, ...args) {
    const { stdout } = await promisify(execFile)(process.execPath, [bin, ...args, "--json"], {
      cwd: home,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_STATE_HOME: join(home, "state"),
        XDG_CONFIG_HOME: join(home, "config"),
        AWIKI_TOKEN: secret,
        AWIKI_URL: server.appAddress,
      },
    });
    return JSON.parse(stdout);
  }
  const create = (i) =>
    api("/pages", {
      kind: "md",
      slug: `doc-${i}`,
      content: `# Article ${i}\n\nText ${i}`,
      visibility: "internal",
    });
  const { page, version } = await create(1);
  for (let i = 2; i <= 1000; i++) await create(i);
  await api("/pages", { kind: "md", slug: "hidden", content: "# Private", visibility: "private" });
  const file = join(dir, "doc-1.md");
  const index = () => readFile(join(dir, "INDEX.md"), "utf8");
  const manifest = async () => JSON.parse(await readFile(join(dir, ".awiki-mount.json"), "utf8"));
  const mounted = await cli(reader, "kb", "mount", "author", dir);
  assert.equal(mounted.pages, 1000);
  assert.equal(reads.length, 1000);
  assert.doesNotMatch(await index(), /hidden|Private/);
  assert((await index()).includes("(doc-1.md)"));
  await writeFile(join(dir, "personal.txt"), "keep");
  await api(`/pages/${page.id}/versions`, {
    kind: "md",
    base_version: version.id,
    content: "# Changed\n\nSYNC-TARGET",
  });
  reads.length = 0;
  const start = performance.now();
  await cli(reader, "kb", "sync", dir);
  const elapsed = performance.now() - start;
  assert.deepEqual(reads, [`/api/v1/pages/${page.id}/rendition`]);
  assert.match(await readFile(file, "utf8"), /SYNC-TARGET/);
  assert(elapsed < 5000, `Sync took ${elapsed} ms`);
  console.log(
    `PASS 1,000 pages, one edit, one rendition fetched in ${Math.round(elapsed)} ms including CLI startup`,
  );

  await cli(author, "share", page.id, "--visibility", "private");
  reads.length = 0;
  await cli(reader, "kb", "sync", dir);
  assert.equal(reads.length, 0);
  assert(!(await readdir(dir)).includes("doc-1.md"));
  assert(!(await index()).includes("(doc-1.md)"));
  const state = await manifest();
  assert.equal(Object.keys(state.pages).length, 999);
  assert(!Object.hasOwn(state.pages, page.id));
  await cli(reader, "kb", "unmount", dir);
  assert.deepEqual(await readdir(dir), ["personal.txt"]);
  console.log(
    "PASS revoked file, index entry and manifest record removed, unrelated file preserved",
  );
}

let server;
try {
  const { config } = loadStartConfig({
    flags: { data: join(home, "data") },
    env: { AWIKI_CHROMIUM: "off" },
    cwd: home,
  });
  server = await startServer({ ...config, port: 0, contentPort: 0 }, {});
  subscribe("http.server.request.start", count);
  await check(server);
} finally {
  unsubscribe("http.server.request.start", count);
  await server?.close();
  await rm(home, { recursive: true, force: true });
}
