// §20.5. Real outbox and loopback receiver. Only the clock and final socket
// destination differ from production. No requests leave this machine.
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createApp,
  createToken,
  createUser,
  DiskBlobStore,
  migrate,
  openSqlite,
  transaction,
} from "../packages/server/dist/index.js";
import { WebhookWorker } from "../packages/server/dist/webhooks/worker.js";

const dir = await mkdtemp(join(tmpdir(), "awiki-hook-"));
const path = join(dir, "events.sqlite");
const passKey = randomBytes(32);
const start = Date.now();
let now = start;
const clock = { now: () => now };
const outage = 60 * 60 * 1000;
const attempts = [];
const receiver = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const status = now < start + outage ? 503 : 204;
  attempts.push({ body: Buffer.concat(chunks), headers: req.headers, status });
  res.writeHead(status).end();
});
const destination = "https://hooks.example.org/receiver";
async function post(url, body, headers, signal) {
  assert.equal(url, destination);
  const result = await fetch(`http://127.0.0.1:${receiver.address().port}`, {
    method: "POST",
    body,
    headers,
    signal,
  });
  return result.status;
}

let db = openSqlite(path);
let worker = new WebhookWorker({ db, passKey, clock, post });
try {
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  await migrate(db);
  const config = {
    publicUrl: "http://localhost:7420",
    contentUrl: "http://127.0.0.1:7421",
    passKey,
  };
  const app = createApp({ db, clock, config, blobs: new DiskBlobStore(join(dir, "blobs")) });
  const token = await transaction(
    db,
    async (tx) => {
      const { user } = await createUser(tx, { handle: "owner", displayName: "Owner" });
      return createToken(tx, { userId: user.id, name: "smoke", scopes: ["read", "write"] });
    },
    clock,
  );
  const call = async (route, body) => {
    const r = await app.request(`/api/v1/${route}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token.secret}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(r.status, 201, route);
    return r.json();
  };
  const { webhook, secret } = await call("webhooks", {
    space: "owner",
    url: destination,
    types: ["page.created"],
  });
  const pages = [];
  for (let i = 0; i < 4; i++) {
    const { page } = await call("pages", {
      kind: "md",
      content: `# Private title ${i}\n\nPrivate text`,
      slug: `post-${i}`,
      visibility: "private",
    });
    pages.push(page.id);
    if (!i) await worker.tick();
  }
  const hook = () =>
    db.kysely
      .selectFrom("webhooks")
      .selectAll()
      .where("id", "=", webhook.id)
      .executeTakeFirstOrThrow();
  const cursor = (await hook()).cursor_seq;
  const retryUntil = async (end) => {
    for (let n = 0; n < 30; n++) {
      const row = await hook();
      assert.equal(row.cursor_seq, cursor);
      assert(row.next_attempt_at > now);
      if (row.next_attempt_at >= end) return;
      now = row.next_attempt_at;
      await worker.tick();
    }
    assert.fail("Unbounded retry loop");
  };
  await retryUntil(start + outage / 2);
  await worker.close();
  await db.close();
  now = start + outage / 2;
  db = openSqlite(path);
  worker = new WebhookWorker({ db, passKey, clock, post });
  await retryUntil(start + outage);
  const failed = attempts.length;
  assert(failed > 1);
  now = (await hook()).next_attempt_at;
  assert(now >= start + outage);
  for (let i = 0; i < pages.length; i++) assert(await worker.tick());
  assert.equal(await worker.tick(), false);

  const accepted = [];
  for (const { body, headers, status } of attempts) {
    const event = JSON.parse(body);
    const mac = createHmac("sha256", secret).update(body).digest("hex");
    assert.equal(headers["x-awiki-signature"], `sha256=${mac}`);
    assert.equal(headers["x-awiki-event"], "page.created");
    assert.equal(headers["x-awiki-delivery"], `${webhook.id}.${event.id}`);
    assert.doesNotMatch(body.toString(), /Private title|Private text/);
    if (status === 204) accepted.push(event.page);
    else assert.deepEqual(body, attempts[failed].body);
  }
  assert.deepEqual(accepted, pages);
  console.log(
    `PASS 1 simulated hour of 503s, ${failed} failures, database reopened halfway, ${accepted.length}/${pages.length} events acknowledged in order`,
  );
  console.log(
    "PASS every signature and delivery id matched, identical retry bytes, no titles or page text",
  );
} finally {
  await worker.close();
  await db.close();
  receiver.closeAllConnections();
  receiver.close();
  await rm(dir, { recursive: true, force: true });
}
