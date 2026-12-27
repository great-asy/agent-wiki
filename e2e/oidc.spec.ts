/** D52. The provider authenticates a person. Only explicit approval gives the CLI a token. */
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { freePorts } from "../packages/cli/test/helpers/ports.js";
import {
  loadStartConfig,
  type RunningServer,
  startServer,
} from "../packages/server/dist/start/index.js";
import { startOidcProvider } from "../packages/server/test/helpers/oidc-provider.js";

const bin = fileURLToPath(new URL("../packages/cli/dist/bin.js", import.meta.url));

test("OIDC-only login returns to the real CLI approval page and rejects unverified identities", async ({
  page,
}) => {
  const home = await mkdtemp(join(tmpdir(), "awiki-oidc-"));
  const provider = await startOidcProvider();
  let server: RunningServer | undefined;
  try {
    const [port, contentPort] = await freePorts();
    const app = `http://localhost:${port}`;
    const env = { ...provider.env, AWIKI_SIGNUP: "oidc-only", AWIKI_CHROMIUM: "off" };
    const { config } = loadStartConfig({
      flags: {
        data: join(home, "server"),
        publicUrl: app,
        contentUrl: `http://127.0.0.1:${contentPort}`,
      },
      env,
      cwd: home,
    });
    server = await startServer(config, env);
    const options = {
      cwd: home,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: join(home, "config"),
        XDG_STATE_HOME: join(home, "state"),
      },
    };
    const login = spawn(process.execPath, [bin, "login", app, "--no-browser", "--json"], options);
    const closed = once(login, "close");
    let stdout = "";
    let stderr = "";
    login.stdout.setEncoding("utf8").on("data", (text) => {
      stdout += text;
    });
    login.stderr.setEncoding("utf8").on("data", (text) => {
      stderr += text;
    });
    try {
      await expect.poll(() => stderr).toContain(`${app}/login/cli?code=`);
      const url = stderr.match(/Open (\S+) and check/)?.[1];
      expect(url).toBeTruthy();
      await page.goto(url as string);
      await expect(page.getByLabel("Password")).toHaveCount(0);
      await page.getByRole("link", { name: "Continue with OpenID Connect" }).click();
      await expect(page).toHaveURL(url as string);
      await expect(page.getByRole("heading", { name: "Approve a CLI login" })).toBeVisible();
      const me = async () => (await page.request.get(`${app}/api/v1/me`)).json();
      const browser = await me();
      expect(browser).toMatchObject({ kind: "user", role: "member" });
      expect(login.exitCode).toBeNull();
      await page.getByRole("checkbox", { name: /^share/ }).uncheck();
      await page.getByRole("button", { name: "Approve" }).click();
      await expect(page.getByRole("heading", { name: "Approved" })).toBeVisible();
      await expect.poll(() => login.exitCode, { timeout: 15_000 }).toBe(0);
      await closed;
      expect(JSON.parse(stdout)).toMatchObject({
        user: { id: browser.user.id },
        scopes: ["read", "write", "comment"],
      });
      expect(stdout + stderr).not.toContain(env.AWIKI_OIDC_CLIENT_SECRET);
      const logout = await page.request.post(`${app}/api/v1/auth/logout`, {
        headers: { Origin: app },
      });
      expect(logout.status()).toBe(204);
      expect(await me()).toEqual({ kind: "anonymous" });
      const saved = await promisify(execFile)(process.execPath, [bin, "whoami", "--json"], options);
      expect(JSON.parse(saved.stdout)).toMatchObject({ user: { id: browser.user.id } });

      for (const [email, verified, status] of [
        ["other@example.org", false, 401],
        ["other@outside.example", true, 403],
      ] as const) {
        provider.claims = { sub: "rejected", email, email_verified: verified };
        const rejected = await page.goto(`${app}/login/oidc`);
        expect(rejected?.status()).toBe(status);
        expect(await me()).toEqual({ kind: "anonymous" });
        await expect(page.locator("body")).not.toContainText(email);
      }
    } finally {
      if (login.exitCode === null) login.kill();
      await closed;
    }
  } finally {
    await server?.close();
    await provider.close();
    await rm(home, { recursive: true, force: true });
  }
});
