/**
 * Resolving a conflicting merge proposal in a real browser (#234, §7.10, D55):
 * Bob forks Alice's page and proposes a version that conflicts with what Alice
 * published since; Alice opens the proposal from the page's ⋯ menu, resolves
 * each region (one side, or text she writes), and publishes the merge.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { createUser, hashPassword, transaction } from "../packages/server/dist/index.js";
import {
  loadStartConfig,
  type RunningServer,
  startServer,
} from "../packages/server/dist/start/index.js";

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  const { port } = srv.address() as { port: number };
  await new Promise<void>((ok) => srv.close(() => ok()));
  return port;
}

const PASSWORD = "correct horse battery";
let server: RunningServer;
let dataDir: string;
let app: string;

test.beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "awiki-e2e-merge-"));
  const [port, contentPort] = [await freePort(), await freePort()];
  const { config } = loadStartConfig({
    flags: {
      data: dataDir,
      publicUrl: `http://localhost:${port}`,
      contentUrl: `http://127.0.0.1:${contentPort}`,
      bootstrapAdmin: "admin",
    },
    env: {},
    cwd: "/",
  });
  server = await startServer(config, {});
  app = config.publicUrl;
  const passwordHash = await hashPassword(PASSWORD);
  await transaction(server.db, async (ctx) => {
    await createUser(ctx, { handle: "alice", displayName: "Alice", passwordHash });
    await createUser(ctx, { handle: "bob", displayName: "Bob", passwordHash });
  });
});

test.afterAll(async () => {
  await server?.close();
  await rm(dataDir, { recursive: true, force: true });
});

/** Screenshots of the resolver, kept for review: `test-results/merge-resolve/<name>.png`. */
const SHOTS = join(process.cwd(), "test-results", "merge-resolve");
const shot = async (page: Page, name: string) => {
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
  await page.locator(".awiki-more-menu").screenshot({ path: join(SHOTS, `${name}-menu.png`) });
  // The menu scrolls: the merged text preview on its own (scrolled into view).
  await page
    .getByRole("region", { name: "Merged text" })
    .screenshot({ path: join(SHOTS, `${name}-preview.png`) });
};

async function signedIn(browser: Browser, handle: string) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await page.goto(`${app}/login`);
  await page.getByLabel("Handle").fill(handle);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`${app}/`);
  /** A JSON API call as this person. */
  const api = async (method: string, path: string, data?: unknown, status = 200) => {
    const res = await page.request.fetch(`${app}/api/v1${path}`, {
      method,
      headers: { Origin: app },
      ...(data === undefined ? {} : { data }),
    });
    expect(res.status(), `${method} ${path}: ${await res.text()}`).toBe(status);
    return res.status() === 204 ? null : await res.json();
  };
  return { ctx, page, api };
}

const SOURCE = "<h1>Plan</h1>\n<p>one</p>\n<p>two</p>\n<p>three</p>\n<p>four</p>\n";
const FORKED = "<h1>Plan</h1>\n<p>one, fork</p>\n<p>two</p>\n<p>three, fork</p>\n<p>four</p>\n";
const TARGET = "<h1>Plan</h1>\n<p>one, target</p>\n<p>two</p>\n<p>three, target</p>\n<p>four</p>\n";

test("an editor resolves a conflicting proposal region by region and publishes it", async ({
  browser,
}) => {
  const alice = await signedIn(browser, "alice");
  const bob = await signedIn(browser, "bob");

  const made = await alice.api("POST", "/pages", { title: "Plan", content: SOURCE }, 201);
  const target = made.page.id as string;
  await alice.api("PUT", `/pages/${target}/grants/bob`, { scope: "read" });

  // Bob forks, edits his copy and proposes it.
  const fork = await bob.api("POST", `/pages/${target}/forks`, {}, 201);
  const forkId = fork.page.id as string;
  await bob.api(
    "POST",
    `/pages/${forkId}/versions`,
    { content: FORKED, base_version: fork.version.id },
    201,
  );
  const mp = await bob.api("POST", `/pages/${forkId}/merge-proposals`, { note: "Wording" }, 201);

  // Alice changes the same lines meanwhile.
  const v2 = await alice.api(
    "POST",
    `/pages/${target}/versions`,
    { content: TARGET, base_version: made.version.id },
    201,
  );

  const page = alice.page;
  await page.goto(`${app}/p/${target}`);
  await expect(page.frameLocator("iframe").locator("h1")).toHaveText("Plan");
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("button", { name: "Merge proposals" }).click();
  await page.getByRole("button", { name: /^Bob: v2 on v1/ }).click();
  await page.getByRole("button", { name: "Resolve conflicts" }).click();

  const one = page.getByRole("region", { name: "Conflict 1 of 2" });
  const two = page.getByRole("region", { name: "Conflict 2 of 2" });
  await expect(one).toContainText("<p>one, target</p>");
  await expect(one).toContainText("<p>one, fork</p>");
  await expect(two).toContainText("<p>three, fork</p>");
  // The whole merged text: clean runs apart from the (unresolved) conflicts.
  const preview = page.getByRole("region", { name: "Merged text" });
  await expect(preview.locator('[data-part="clean"]')).toHaveText([
    "<h1>Plan</h1>",
    "<p>two</p>",
    "<p>four</p>",
  ]);
  await expect(preview.locator('[data-part="conflict"][data-resolved="no"]')).toHaveCount(2);
  // Nothing of the fork but the head: not its address or id.
  await expect(page.locator(".awiki-more-menu")).not.toContainText(forkId);
  const publish = page.getByRole("button", { name: "Resolve 2 more to publish" });
  await expect(publish).toBeDisabled();
  await shot(page, "start");

  await one.getByRole("button", { name: "Take the proposal's" }).click();
  await expect(one).toContainText("taking the proposal's");
  await two.getByRole("button", { name: "Edit" }).click();
  await two.getByLabel("Text for conflict 2").fill("<p>three, settled</p>");
  await expect(preview.locator('[data-part="conflict"][data-resolved="yes"]')).toHaveCount(2);
  await expect(preview).toContainText("<p>three, settled</p>");
  await shot(page, "picked");
  await page.getByRole("button", { name: "Publish merge" }).click();
  await expect(page.locator(".awiki-more-menu")).toContainText("Accepted as version 3");

  const expected =
    "<h1>Plan</h1>\n<p>one, fork</p>\n<p>two</p>\n<p>three, settled</p>\n<p>four</p>\n";
  const body = await page.request.get(`${app}/api/v1/pages/${target}/content`);
  expect(await body.text()).toBe(expected);
  const shown = await alice.api("GET", `/pages/${target}`);
  expect(shown.page.live.number).toBe(3);
  const versions = await alice.api("GET", `/pages/${target}/versions`);
  const v3 = versions.items.find((v: { number: number }) => v.number === 3);
  expect(v3.base).toMatchObject({ id: v2.version.id });
  expect(v3.provenance).toMatchObject({ merge_proposal: mp.id, forced: false });
  expect(JSON.stringify(v3)).not.toContain(forkId);
  const closed = await alice.api("GET", `/merge-proposals/${mp.id}`);
  expect(closed).toMatchObject({ state: "accepted", result: { number: 3 } });

  await alice.ctx.close();
  await bob.ctx.close();
});

test("a resolution made on a live version that moved since is refused; comparing again starts over", async ({
  browser,
}) => {
  const alice = await signedIn(browser, "alice");
  const bob = await signedIn(browser, "bob");
  const made = await alice.api("POST", "/pages", { title: "Notes", content: SOURCE }, 201);
  const target = made.page.id as string;
  await alice.api("PUT", `/pages/${target}/grants/bob`, { scope: "read" });
  const fork = await bob.api("POST", `/pages/${target}/forks`, {}, 201);
  await bob.api(
    "POST",
    `/pages/${fork.page.id}/versions`,
    { content: FORKED, base_version: fork.version.id },
    201,
  );
  await bob.api("POST", `/pages/${fork.page.id}/merge-proposals`, {}, 201);
  const v2 = await alice.api(
    "POST",
    `/pages/${target}/versions`,
    { content: TARGET, base_version: made.version.id },
    201,
  );

  const page = alice.page;
  await page.goto(`${app}/p/${target}`);
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("button", { name: "Merge proposals" }).click();
  await page.getByRole("button", { name: /^Bob: v2/ }).click();
  await page.getByRole("button", { name: "Resolve conflicts" }).click();
  const one = page.getByRole("region", { name: "Conflict 1 of 2" });
  await one.getByRole("button", { name: "Keep this page's" }).click();
  await page
    .getByRole("region", { name: "Conflict 2 of 2" })
    .getByRole("button", { name: "Both" })
    .click();

  // Someone publishes the page while Alice resolves.
  await alice.api(
    "POST",
    `/pages/${target}/versions`,
    { content: `${TARGET}<p>later</p>\n`, base_version: v2.version.id },
    201,
  );
  await page.getByRole("button", { name: "Publish merge" }).click();
  await expect(page.locator(".awiki-more-menu")).toContainText("its live version is v3");
  const shown = await alice.api("GET", `/pages/${target}`);
  expect(shown.page.live.number).toBe(3);

  await page.getByRole("button", { name: "Compare again" }).click();
  await page.getByRole("button", { name: "Resolve conflicts" }).click();
  await expect(page.getByRole("button", { name: "Resolve 2 more to publish" })).toBeDisabled();
  await expect(page.getByRole("region", { name: "Conflict 1 of 2" })).toContainText("not resolved");
  await alice.ctx.close();
  await bob.ctx.close();
});

test("discarding a resolution sends nothing and leaves the proposal open", async ({ browser }) => {
  const alice = await signedIn(browser, "alice");
  const bob = await signedIn(browser, "bob");
  const made = await alice.api("POST", "/pages", { title: "Draft", content: SOURCE }, 201);
  const target = made.page.id as string;
  await alice.api("PUT", `/pages/${target}/grants/bob`, { scope: "read" });
  const fork = await bob.api("POST", `/pages/${target}/forks`, {}, 201);
  await bob.api(
    "POST",
    `/pages/${fork.page.id}/versions`,
    { content: FORKED, base_version: fork.version.id },
    201,
  );
  const mp = await bob.api("POST", `/pages/${fork.page.id}/merge-proposals`, {}, 201);
  await alice.api(
    "POST",
    `/pages/${target}/versions`,
    { content: TARGET, base_version: made.version.id },
    201,
  );

  const page = alice.page;
  const writes: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET" && r.url().includes("/api/v1/")) writes.push(r.url());
  });
  await page.goto(`${app}/p/${target}`);
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("button", { name: "Merge proposals" }).click();
  await page.getByRole("button", { name: /^Bob: v2/ }).click();
  await page.getByRole("button", { name: "Resolve conflicts" }).click();
  await page
    .getByRole("region", { name: "Conflict 1 of 2" })
    .getByRole("button", { name: "Take the proposal's" })
    .click();
  await page
    .getByRole("region", { name: "Conflict 2 of 2" })
    .getByRole("button", { name: "Both" })
    .click();
  await expect(page.getByRole("button", { name: "Publish merge" })).toBeEnabled();
  await page.getByRole("button", { name: "Discard and go back" }).click();
  await expect(page.getByRole("region", { name: "Conflict 1 of 2" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Resolve conflicts" })).toBeVisible();

  // Opening it again starts from nothing; nothing was written.
  await page.getByRole("button", { name: "Resolve conflicts" }).click();
  await expect(page.getByRole("button", { name: "Resolve 2 more to publish" })).toBeDisabled();
  expect(writes.filter((u) => u.includes("/merge-proposals/"))).toEqual([]);
  const shown = await alice.api("GET", `/pages/${target}`);
  expect(shown.page.live.number).toBe(2);
  expect(await alice.api("GET", `/merge-proposals/${mp.id}`)).toMatchObject({ state: "open" });
  await alice.ctx.close();
  await bob.ctx.close();
});
