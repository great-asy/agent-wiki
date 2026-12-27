import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseS3Url } from "../packages/server/dist/blobs/s3.js";
import { EMPTY_SHA256, sign, uriEncode } from "../packages/server/dist/blobs/sigv4.js";
import { pgConnection } from "../packages/server/dist/db/connect.js";

const require = createRequire(new URL("../packages/server/package.json", import.meta.url));
const { Client } = require("pg");
const bin = fileURLToPath(new URL("../packages/cli/dist/bin.js", import.meta.url));
const schema = `scale_smoke_${randomBytes(12).toString("hex")}`;
const env = process.env;
assert(env.AWIKI_DATABASE_URL, "Set AWIKI_DATABASE_URL to a disposable Postgres database");
assert(env.AWIKI_BLOBS, "Set AWIKI_BLOBS to a private S3 bucket");
const blobs = new URL(env.AWIKI_BLOBS);
blobs.pathname = `${blobs.pathname.replace(/\/$/, "")}/${schema}`;
const s3 = parseS3Url(blobs.href, env);
const admin = new Client(
  pgConnection(env.AWIKI_DATABASE_DIRECT_URL ?? env.AWIKI_DATABASE_URL, env.AWIKI_DATABASE_CA),
);
const children = [];
const replicas = [];
const cleanup = [];
const passKey = randomBytes(32).toString("hex");
let next = 0;
let origin;
let contentOrigin;
let cookie;
const signal = AbortSignal.timeout(90_000);
const interrupt = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => interrupt.abort());
const deadline = AbortSignal.any([interrupt.signal, signal]);

async function stop(replica) {
  if (replica.child.exitCode === null && replica.child.signalCode === null)
    replica.child.kill("SIGTERM");
  const force = setTimeout(() => replica.child.kill("SIGKILL"), 12_000);
  try {
    const [code] = await replica.exited;
    assert.equal(code, 0, `replica ${replica.label} shutdown`);
  } finally {
    clearTimeout(force);
  }
}

async function start(label, directory) {
  const args = [
    bin,
    "server",
    "--json",
    "--port",
    "0",
    "--content-port",
    "0",
    "--data",
    join(directory, label),
  ];
  if (label === "A") args.push("--bootstrap-admin", "smoke");
  const child = spawn(process.execPath, args, {
    env: {
      ...env,
      AWIKI_HOST: "127.0.0.1",
      AWIKI_DATABASE_SCHEMA: schema,
      AWIKI_PASS_KEY: passKey,
      AWIKI_BLOBS: blobs.href,
      AWIKI_PUBLIC_URL: origin,
      AWIKI_CONTENT_URL: contentOrigin,
      AWIKI_BOOTSTRAP_ADMIN: label === "A" ? "smoke" : undefined,
      AWIKI_ADDRESS_FILE: undefined,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.resume(); // Startup JSON contains a one-time password. Keep process output private.
  const replica = { label, child, exited: once(child, "exit") };
  children.push(replica);
  const lines = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([
      once(lines, "line", { signal: deadline }),
      replica.exited.then(() => {
        throw new Error(`replica ${label} exited during startup`);
      }),
    ]);
    const state = JSON.parse(line);
    assert.equal(state.state, "listening");
    assert.equal(state.database, "postgres");
    const backend = { ...replica, ...state };
    replicas.push(backend);
    child.once("exit", () => replicas.splice(replicas.indexOf(backend), 1));
    return state.bootstrap_admin?.password;
  } finally {
    lines.close();
  }
}

// Route every request round-robin. Record the actual backend in the response.
const proxy = createServer((req, res) => {
  const backend = replicas[next++ % replicas.length];
  if (!backend) {
    res.writeHead(503).end();
    return;
  }
  const content = req.headers.host === new URL(contentOrigin).host;
  const address = content ? backend.content_address : backend.app_address;
  const upstream = request(
    address,
    { path: req.url, method: req.method, headers: req.headers },
    (reply) => {
      res.writeHead(reply.statusCode, { ...reply.headers, "x-smoke-replica": backend.label });
      reply.on("error", () => res.destroy());
      reply.pipe(res);
    },
  );
  upstream.on("error", () => res.destroy());
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
});

async function route(label, path, status, { body, headers, content = false } = {}) {
  const res = await fetch(new URL(path, content ? contentOrigin : origin), {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(!content && cookie && { Cookie: cookie }),
      ...(body !== undefined && { "Content-Type": "application/json", Origin: origin }),
      ...headers,
    },
    body: JSON.stringify(body),
    signal: deadline,
    redirect: "error",
  });
  assert.equal(res.headers.get("x-smoke-replica"), label);
  assert.equal(res.status, status, `replica ${label}, expected HTTP ${status}`);
  return res;
}

async function stream(label, path, cursor) {
  const response = await route(label, path, 200, {
    headers: { Accept: "text/event-stream", ...(cursor && { "Last-Event-ID": cursor }) },
  });
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  cleanup.push(() => reader.cancel().catch(() => {}));
  let buffer = "";
  async function frame() {
    while (!buffer.includes("\n\n")) {
      const { done, value } = await reader.read();
      assert(!done, "SSE ended before the expected frame");
      buffer += value;
    }
    const end = buffer.indexOf("\n\n");
    const event = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    return event;
  }
  assert.match(await frame(), /^retry:/);
  return async (version) => {
    let event = await frame();
    while (event.startsWith(":")) event = await frame();
    assert.match(event, /^event: page\.published$/m);
    const data = JSON.parse(/^data: (.+)$/m.exec(event)[1]);
    assert.equal(data.data.version.id, version);
    const id = /^id: (\d+)$/m.exec(event)[1];
    assert.equal(Number(id), data.seq);
    return id;
  };
}

// Delete only objects under this invocation's random prefix, including partial writes.
async function clearBlobs() {
  const bucket = new URL(s3.endpoint);
  bucket.pathname = `${bucket.pathname.replace(/\/$/, "")}/${uriEncode(s3.bucket)}`;
  async function send(method, url) {
    const headers = sign({
      method,
      url,
      headers: {},
      payloadHash: EMPTY_SHA256,
      region: s3.region,
      date: new Date(),
      credentials: s3.credentials,
    });
    delete headers.host;
    const res = await fetch(url, { method, headers, signal: AbortSignal.timeout(10_000) });
    assert(res.ok, `S3 cleanup ${method}: HTTP ${res.status}`);
    return res.text();
  }
  const prefix = `${s3.prefix}/`;
  const list = new URL(bucket);
  list.search = new URLSearchParams({
    "list-type": "2",
    "encoding-type": "url",
    prefix,
    "max-keys": "100",
  });
  for (let attempt = 0; attempt < 10; attempt++) {
    const xml = await send("GET", list);
    assert(xml.includes("<ListBucketResult"), "unexpected S3 list response");
    const keys = [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => decodeURIComponent(m[1]));
    if (!keys.length) return;
    for (const key of keys) {
      assert(key.startsWith(prefix), "S3 returned a key outside the smoke prefix");
      const relative = key.slice(prefix.length);
      const hash = relative.split("/")[2];
      assert(
        hash &&
          /^[a-f0-9]{64}$/.test(hash) &&
          relative === `${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash}`,
        "Unexpected object layout in smoke prefix",
      );
    }
    for (const key of keys) {
      const url = new URL(bucket);
      url.pathname += `/${uriEncode(key, true)}`;
      await send("DELETE", url);
    }
  }
  throw new Error("S3 cleanup still found objects after ten listing rounds");
}

async function run() {
  await admin.connect();
  cleanup.push(() => admin.end());
  await admin.query(`CREATE SCHEMA ${schema}`);
  cleanup.push(() => admin.query(`DROP SCHEMA ${schema} CASCADE`));
  cleanup.push(clearBlobs);
  const directory = await mkdtemp(join(tmpdir(), "awiki-scale-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  cleanup.push(async () => {
    proxy.closeAllConnections();
    await new Promise((ok) => proxy.close(ok));
  });
  cleanup.push(async () => {
    await Promise.all(children.map(stop));
  });
  const port = proxy.address().port;
  origin = `http://127.0.0.1:${port}`;
  contentOrigin = `http://localhost:${port}`;
  const password = await start("A", directory);
  await start("B", directory);
  for (const label of ["A", "B"])
    assert.equal((await (await route(label, "/api/v1/ready", 200)).json()).ok, true);
  console.log("PASS both replicas ready through the proxy");
  const login = await route("A", "/api/v1/auth/login", 200, {
    body: { handle: "smoke", password },
  });
  cookie = login.headers.get("set-cookie").split(";")[0];
  const html = `<h1>${schema}</h1>`;
  const pub = await (
    await route("B", "/api/v1/pages", 201, {
      body: { title: "Scale smoke", content: html, visibility: "private" },
    })
  ).json();
  const page = `/api/v1/pages/${pub.page.id}`;
  const body = await route("A", `${page}/content`, 200);
  assert.equal(await body.text(), html);
  const shell = await (await route("B", `/p/${pub.page.id}`, 200)).text();
  const pass = new URL(
    JSON.parse(/<script type="application\/json" id="awiki-shell">([^<]+)<\/script>/.exec(shell)[1])
      .content_url,
  );
  assert.equal(pass.origin, contentOrigin);
  const rendered = await route("A", pass.pathname + pass.search, 200, { content: true });
  assert((await rendered.text()).includes(html));
  console.log("PASS private publish on B, original S3 bytes and B-issued content pass served on A");
  const updates = await stream("B", `${page}/events`);
  const update = (label, base, content, status) =>
    route(label, `${page}/versions`, status, { body: { base_version: base, content } });
  const v2 = (await (await update("A", pub.version.id, "<h1>Second</h1>", 201)).json()).version.id;
  const cursor = await updates(v2);
  const stale = await (await update("B", pub.version.id, "<h1>Stale</h1>", 409)).json();
  assert.equal(stale.error.code, "conflict");
  assert.equal(stale.error.details.live.id, v2);
  console.log(
    "PASS publish on A reached SSE on B; stale write on B returned 409 with the live version",
  );
  await stop(children[1]);
  assert.deepEqual(
    replicas.map((r) => r.label),
    ["A"],
  );
  const v3 = (await (await update("A", v2, "<h1>Third</h1>", 201)).json()).version.id;
  const resumed = await stream("A", `${page}/events`, cursor);
  assert(Number(await resumed(v3)) > Number(cursor));
  console.log(
    "PASS after B stopped, the same proxy resumed from Last-Event-ID on A at the missed version",
  );
}

const errors = [];
try {
  await run();
} catch (err) {
  errors.push(err);
} finally {
  for (const close of cleanup.reverse()) {
    try {
      await close();
    } catch (err) {
      errors.push(err);
    }
  }
}
if (errors.length) throw new AggregateError(errors, "scale smoke failed");
console.log("Cleanup complete");
