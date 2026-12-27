import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createToken, createUser, transaction } from "@awiki/server";
import { loadStartConfig, type RunningServer, startServer } from "@awiki/server/start";
import { afterAll, beforeAll, expect } from "vitest";
import { freePorts } from "./ports.js";

const BIN = fileURLToPath(new URL("../../dist/bin.js", import.meta.url));

/** A listening server and isolated CLI homes for mount and incremental-sync scenarios. */
export function useKbBinary(serverEnv: () => Record<string, string> = () => ({})) {
  let server: RunningServer;
  let root: string;
  let url: string;
  let sequence = 0;
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "awiki-kb-bin-")));
    const [port, contentPort] = await freePorts();
    url = `http://127.0.0.1:${port}`;
    const env = serverEnv();
    const { config } = loadStartConfig({
      flags: {
        data: join(root, "data"),
        port: String(port),
        contentPort: String(contentPort),
        publicUrl: url,
        contentUrl: `http://localhost:${contentPort}`,
      },
      env,
      cwd: root,
    });
    server = await startServer(config, env);
  }, 30_000);
  afterAll(async () => {
    await server?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function actor() {
    const home = await mkdtemp(join(root, "home-"));
    const handle = `reader-${++sequence}`;
    const { secret: token } = await transaction(server.db, async (ctx) => {
      const { user } = await createUser(ctx, { handle, displayName: handle });
      return createToken(ctx, {
        userId: user.id,
        name: "mount-test",
        scopes: ["read", "write", "share"],
      });
    });
    const env = {
      HOME: home,
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_STATE_HOME: join(home, "state"),
      PATH: process.env.PATH,
      TMPDIR: tmpdir(),
      AWIKI_URL: url,
      AWIKI_TOKEN: token,
    };
    function start(...args: string[]) {
      return spawn(process.execPath, [BIN, ...args, "--json"], {
        cwd: home,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    }
    function run(...args: string[]) {
      return new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = start(...args);
          let stdout = "",
            stderr = "";
          child.stdout.setEncoding("utf8").on("data", (s) => {
            stdout += s;
          });
          child.stderr.setEncoding("utf8").on("data", (s) => {
            stderr += s;
          });
          child.once("error", reject);
          child.once("close", (code) => resolve({ code, stdout, stderr }));
        },
      );
    }
    async function json(...args: string[]) {
      const res = await run(...args);
      expect(res.code, res.stderr).toBe(0);
      return JSON.parse(res.stdout);
    }
    async function request(method: string, path: string, body?: unknown) {
      const res = await fetch(`${url}/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      expect(res.ok, text).toBe(true);
      return text.length ? JSON.parse(text) : null;
    }
    return { home, handle, token, url, run, start, json, request };
  }
  return { actor };
}
