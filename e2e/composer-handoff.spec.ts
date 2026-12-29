/**
 * Sending a highlighted comment to the author's agent from the composer
 * (#225, §11.5): the reviewer selects a passage, chooses "Author's agent" in
 * the @ picker and sends once; the agent's `awiki watch` gets the quote and
 * the comment, and the thread follows it through to a linked "Fixed in v2".
 * The built CLI does the same with `comment --quote --body --handoff`.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, type FrameLocator, test } from "@playwright/test";
import {
  loadStartConfig,
  type RunningServer,
  startServer,
} from "../packages/server/dist/start/index.js";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../packages/cli/dist/bin.js", import.meta.url));

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  const { port } = srv.address() as { port: number };
  await new Promise<void>((ok) => srv.close(() => ok()));
  return port;
}

/** Selects `text` inside the element with `id` in the sandboxed page. */
async function select(frame: FrameLocator, id: string, text: string) {
  await frame.locator(`#${id}`).evaluate((p, quote) => {
    const node = p.firstChild as Text;
    const start = node.data.indexOf(quote);
    const r = document.createRange();
    r.setStart(node, start);
    r.setEnd(node, start + quote.length);
    const sel = getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  }, text);
}

let server: RunningServer;
let dataDir: string;
let app: string;

test.beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "awiki-e2e-"));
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
});

test.afterAll(async () => {
  await server?.close();
  await rm(dataDir, { recursive: true, force: true });
});

test("composer handoff: one send makes a comment and a handoff, through to Fixed in v2", async ({
  page: tab,
}) => {
  await tab.setViewportSize({ width: 1280, height: 800 });
  await tab.goto(`${app}/`);
  await tab.fill("input[name=handle]", "admin");
  await tab.fill("input[name=password]", server.bootstrapPassword as string);
  await tab.click("button[type=submit]");
  await expect(tab.getByRole("heading", { name: "All pages" })).toBeVisible();
  const tok = await tab.request.post(`${app}/api/v1/tokens`, {
    headers: { Origin: app },
    data: { name: "agent" },
  });
  const secret = ((await tok.json()) as { secret: string }).secret;

  const home = await mkdtemp(join(tmpdir(), "awiki-e2e-cli-"));
  const env = {
    ...process.env,
    AWIKI_URL: app,
    AWIKI_TOKEN: secret,
    AWIKI_AGENT_SESSION: "sess-e2e",
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_STATE_HOME: join(home, "state"),
  };
  const awiki = async (...args: string[]) =>
    JSON.parse((await run(process.execPath, [CLI, ...args, "--json"], { env, cwd: home })).stdout);
  /** `awiki watch` with nothing waiting: exit 8. */
  const nothingWaiting = async () => {
    const r = await run(process.execPath, [CLI, "watch", "--once", "--timeout", "0", "--json"], {
      env,
      cwd: home,
    }).catch((e: { code?: number }) => e);
    expect((r as { code?: number }).code).toBe(8);
  };
  const file = join(home, "report.html");
  await writeFile(
    file,
    "<h1>Latency</h1><p id=stat>p99 dropped by 18%</p><p id=unit>Measured in ms</p>",
  );
  const id = (await awiki("publish", file, "--title", "Latency")).page.id as string;

  await tab.goto(`${app}/p/${id}`);
  const frame = tab.frameLocator("iframe");
  await expect(frame.locator("#stat")).toBeVisible();

  // Typing @Agent without choosing a recipient is only a comment.
  await select(frame, "unit", "Measured in ms");
  await tab.locator(".awiki-select-comment").click();
  await tab.locator(".awiki-draft textarea").fill("@Agent which clock?");
  await expect(tab.locator(".awiki-draft button[type=submit]")).toHaveText("Comment");
  await tab.locator(".awiki-draft button[type=submit]").click();
  await expect(tab.locator(".awiki-thread", { hasText: "@Agent which clock?" })).toBeVisible();
  await nothingWaiting();

  // Select, @ → Author's agent (from the keyboard), see recipient and quote, send once.
  await select(frame, "stat", "p99 dropped by 18%");
  await tab.locator(".awiki-select-comment").click();
  const draft = tab.locator(".awiki-draft");
  await draft.getByRole("button", { name: "Send to…" }).focus();
  await tab.keyboard.press("Enter");
  await expect(draft.getByRole("menuitem", { name: /Author's agent/ })).toBeFocused();
  await tab.keyboard.press("Enter");
  await expect(draft.locator(".awiki-recipient")).toContainText(
    "To Author's agent, with “p99 dropped by 18%”",
  );
  await draft.locator("textarea").fill("Is this p95 or p99?");
  const send = draft.getByRole("button", { name: "Comment and send to author's agent" });
  await send.click();
  const thread = tab.locator(".awiki-thread", { hasText: "Is this p95 or p99?" });
  const status = thread.locator(".awiki-handoff");
  // Nobody is watching yet: it waits.
  await expect(status).toHaveText(/Handed to @admin's agent\. Waiting for it to pick this up\./);
  await expect(tab.locator(".awiki-thread", { hasText: "Is this p95 or p99?" })).toHaveCount(1);
  if (process.env.AWIKI_E2E_SHOTS)
    await tab.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/composer-handoff-pending.png` });

  // The agent's watcher gets the quote and the comment; the thread follows live.
  const got = await awiki("watch", "--once", "--timeout", "10");
  const ho = got.handoff.id as string;
  expect(got.thread.body.text).toBe("Is this p95 or p99?");
  expect(got.thread.anchor_text.text).toContain("p99 dropped by 18%");
  await expect(status).toHaveText(/picked this up/, { timeout: 2_000 });
  await awiki("handoff", "working", ho, "--note", "Labelling the unit.");
  await expect(status).toHaveText(/Agent is working on this… Labelling the unit\./, {
    timeout: 2_000,
  });

  await writeFile(
    file,
    "<h1>Latency</h1><p id=stat>p99 (ms) dropped by 18%</p><p id=unit>Measured in ms</p>",
  );
  expect((await awiki("publish", file)).version.number).toBe(2);
  await awiki("handoff", "done", ho, "--version", "2");
  await expect(tab.locator(".awiki-version")).toHaveText("v2", { timeout: 2_000 });
  await tab.getByRole("tab", { name: /Resolved/ }).click();
  const done = tab.locator(".awiki-thread.resolved", { hasText: "Is this p95 or p99?" });
  await expect(done.locator(".awiki-handoff")).toHaveText(/Fixed in v2\./);
  await expect(done.locator(".awiki-handoff a")).toHaveAttribute("href", `/p/${id}@2`);

  // The built CLI: the same comment and handoff in one command.
  await tab.getByRole("tab", { name: /Open/ }).click();
  const c = await awiki(
    "comment",
    id,
    "--quote",
    "p99 (ms) dropped by 18%",
    "--body",
    "Which percentile again?",
    "--handoff",
  );
  expect(c.handoff).toEqual({ id: expect.stringMatching(/^ho_/), state: "pending" });
  const cliThread = tab.locator(".awiki-thread", { hasText: "Which percentile again?" });
  await expect(cliThread.locator(".awiki-handoff")).toHaveText(/Waiting for it to pick this up/, {
    timeout: 2_000,
  });
  const second = await awiki("watch", "--once", "--timeout", "10");
  expect(second.handoff.id).toBe(c.handoff.id);
  expect(second.thread.body.text).toBe("Which percentile again?");
  expect(second.thread.anchor_text.text).toContain("p99 (ms) dropped by 18%");
  await nothingWaiting();

  await rm(home, { recursive: true, force: true });
});
