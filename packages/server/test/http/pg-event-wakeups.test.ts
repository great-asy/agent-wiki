import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { eventChannel } from "../../src/events/pg-listener.js";
import { latestSeq, OutboxTail } from "../../src/events/tail.js";
import { appendEvent, openPostgres, transaction } from "../../src/index.js";
import { ENGINES, PG_URL } from "../store/harness.js";
import { ORIGIN, useApp } from "./app.js";

const engine = ENGINES.find((e) => e.name === "pg");
const main = fileURLToPath(new URL("../../dist/main.js", import.meta.url));
const P = "/api/v1";

if (engine && PG_URL) {
  const url = PG_URL;
  describe("Postgres cross-process outbox", () => {
    const writer = useApp(engine);
    const cleanup: Array<() => Promise<unknown>> = [];
    afterEach(async () => {
      for (const close of cleanup.splice(0).reverse()) await close();
    });

    async function startReplica() {
      const dir = await mkdtemp(join(tmpdir(), "awiki-events-"));
      cleanup.push(() => rm(dir, { recursive: true, force: true }));
      const direct = new URL(url);
      direct.searchParams.set("application_name", "awiki-events-direct");
      const child = spawn(process.execPath, [main], {
        env: {
          ...process.env,
          AWIKI_DATABASE_URL: url,
          AWIKI_DATABASE_DIRECT_URL: direct.href,
          AWIKI_DATABASE_SCHEMA: writer.db().schema as string,
          AWIKI_DATA: dir,
          AWIKI_PORT: "0",
          AWIKI_CONTENT_PORT: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let errors = "";
      child.stderr.on("data", (chunk) => {
        errors += chunk;
      });
      const exited = once(child, "exit");
      const stop = async () => {
        child.kill("SIGTERM");
        expect(await exited).toEqual([0, null]);
      };
      cleanup.push(stop);
      for await (const line of createInterface({ input: child.stdout })) {
        const address = /\(listening (http:[^)]+)\)/.exec(line)?.[1];
        if (address) return { address, stop };
      }
      throw new Error(`replica exited before listening: ${errors}`);
    }

    it("delivers a publish, resumes after replica restart, wakes watch and closes on remote access loss", async () => {
      writer.clock.t = Date.now();
      const owner = await writer.user();
      const viewer = await writer.user();
      const cookie = await writer.signIn(owner.handle);
      const viewerCookie = await writer.signIn(viewer.handle);
      const write = (method: string, path: string, body?: unknown) =>
        writer.call(method, P + path, { cookie, origin: ORIGIN, body });
      const pub = await write("POST", "/pages", {
        title: "Private notes",
        content: "one",
        visibility: "private",
      });
      expect(pub.status, pub.text).toBe(201);
      const page = pub.json.page.id;
      const grant = `/pages/${page}/grants/${viewer.handle}`;
      expect((await write("PUT", grant, { scope: "read" })).status).toBe(200);
      const path = `${P}/pages/${page}/events`;
      let base = pub.json.version.id;
      const publish = async (content: string) => {
        const v = await write("POST", `/pages/${page}/versions`, { base_version: base, content });
        expect(v.status, v.text).toBe(201);
        base = v.json.version.id;
      };
      const token = await writer.token(cookie, { name: "watch", scopes: ["read", "comment"] });
      const db = new pg.Client({ connectionString: url });
      await db.connect();
      cleanup.push(() => db.end());
      const channel = eventChannel(writer.db().schema as string);
      const listenerPid = async () =>
        Number(
          (
            await db.query(
              "select pid from pg_stat_activity where application_name = 'awiki-events-direct' and state = 'idle' and query = $1",
              [`LISTEN ${channel}`],
            )
          ).rows[0]?.pid ?? 0,
        );
      const open = async (address: string, after?: string) => {
        const res = await fetch(address + path, {
          headers: {
            Accept: "text/event-stream",
            Cookie: viewerCookie,
            ...(after && { "Last-Event-ID": after }),
          },
          signal: AbortSignal.timeout(15_000),
        });
        expect(res.status).toBe(200);
        if (!res.body) throw new Error("empty SSE response");
        const reader = res.body.getReader();
        cleanup.push(() => reader.cancel().catch(() => {}));
        let text = "";
        return async (pattern: RegExp) => {
          while (!pattern.test(text)) {
            const { done, value } = await reader.read();
            if (done) break;
            text += new TextDecoder().decode(value);
          }
          expect(text).toMatch(pattern);
          return text;
        };
      };
      const first = await startReplica();
      const firstRead = await open(first.address);
      await expect.poll(listenerPid).toBeGreaterThan(0);
      const hints: string[] = [];
      db.on("notification", (msg) => hints.push(msg.payload ?? ""));
      await db.query(`LISTEN ${channel}`);
      const beforeRollback = await latestSeq(writer.db());
      await expect(
        transaction(writer.db(), async (ctx) => {
          await appendEvent(ctx, { type: "page.updated", pageId: page, payload: {} });
          throw new Error("roll back this write");
        }),
      ).rejects.toThrow("roll back this write");
      expect(await latestSeq(writer.db())).toBe(beforeRollback);
      await publish("two");
      const event = await firstRead(/event: page\.published/);
      const cursor = /^id: (\d+)$/m.exec(event)?.[1];
      expect(cursor).toBeTruthy();
      await expect.poll(() => hints.length).toBe(1);
      expect(hints).toEqual([""]);
      await first.stop();
      await publish("three");
      const second = await startReplica();
      const read = await open(second.address, cursor);
      const replay = await read(/event: page\.published/);
      expect(replay).toContain(base);
      expect(replay).not.toContain(`id: ${cursor}\n`);
      await expect.poll(listenerPid).toBeGreaterThan(0);
      const oldPid = await listenerPid();
      await db.query("select pg_terminate_backend($1)", [oldPid]);
      await publish("four");
      expect(await read(/event: page\.published[\s\S]*event: page\.published/)).toContain(base);
      // The listener waits one second before opening the replacement connection.
      await expect
        .poll(
          async () => {
            const pid = await listenerPid();
            return pid !== oldPid && pid > 0;
          },
          { timeout: 5_000 },
        )
        .toBe(true);

      const thread = await write("POST", `/pages/${page}/comments`, { body: "fix spelling" });
      expect(thread.status).toBe(201);
      const watch = fetch(`${second.address}${P}/handoffs/watch`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token.secret}`, "Content-Type": "application/json" },
        body: JSON.stringify({ timeout: 10, page }),
        signal: AbortSignal.timeout(12_000),
      });
      await delay(150);
      const handoff = await write("POST", `/comments/${thread.json.id}/handoffs`, {});
      expect(handoff.status).toBe(201);
      const watched = await Promise.race([watch, delay(1500).then(() => null)]);
      expect(watched?.status).toBe(200);
      expect(await watched?.json()).toMatchObject({ id: handoff.json.id, state: "claimed" });
      expect((await write("DELETE", grant)).status).toBe(204);
      await publish("hidden");
      const closed = await read(/event: stream\.closed/);
      expect(closed).toContain('"reason":"not_found"');
      expect(closed).not.toContain(base);
    }, 30_000);

    it("polls the durable table when the direct endpoint is unavailable", async () => {
      const db = openPostgres({
        url,
        directUrl: "postgres://localhost:1/unavailable",
        schema: writer.db().schema as string,
      });
      const tail = new OutboxTail(db, 20);
      cleanup.push(() => db.close());
      const seq = await latestSeq(db);
      const waiting = tail.wait(seq, 2000, new AbortController().signal);
      await delay(100);
      await transaction(writer.db(), (ctx) =>
        appendEvent(ctx, { type: "page.updated", payload: {} }),
      );
      expect(await waiting).toBe(true);
      expect(tail.head).toBeGreaterThan(seq);
      expect(db.eventListener?.ready).toBe(false);
      tail.close();
    });
  });
} else {
  it.skip("cross-process LISTEN/NOTIFY requires AWIKI_TEST_PG_URL", () => {});
}
