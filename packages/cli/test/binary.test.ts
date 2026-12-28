import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createUser, hashPassword, transaction } from "@awiki/server";
import { loadStartConfig, type RunningServer, startServer } from "@awiki/server/start";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freePorts } from "./helpers/ports.js";

/**
 * The built `awiki` binary against a listening server (AGENTS.md: CLI tests
 * run the built binary and assert on `--json`). The in-process tests cover
 * each command's cases; this checks the real entry point: argv, stdout,
 * stderr JSON and exit codes, for the read and page management commands.
 */
const BIN = join(dirname(fileURLToPath(import.meta.url)), "../dist/bin.js");
const PASSWORD = "correct horse battery";

let server: RunningServer;
let url: string;

beforeAll(async () => {
  if (!existsSync(BIN)) return;
  const data = await mkdtemp(join(tmpdir(), "awiki-bin-"));
  const [port, contentPort] = await freePorts();
  url = `http://127.0.0.1:${port}`;
  const { config } = loadStartConfig({
    flags: {
      data,
      port: String(port),
      contentPort: String(contentPort),
      publicUrl: url,
      contentUrl: `http://localhost:${contentPort}`,
    },
    env: {},
    cwd: data,
  });
  server = await startServer(config, {});
  const passwordHash = await hashPassword(PASSWORD);
  await transaction(server.db, async (ctx) => {
    await createUser(ctx, { handle: "alice", displayName: "Alice", passwordHash });
    await createUser(ctx, { handle: "bob", displayName: "Bob", passwordHash });
  });
}, 30_000);

afterAll(async () => {
  await server?.close();
});

async function tokenFor(handle: string): Promise<string> {
  const login = await fetch(`${url}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: url },
    body: JSON.stringify({ handle, password: PASSWORD }),
  });
  expect(login.status).toBe(200);
  const cookie = /awiki_session=[^;]*/.exec(login.headers.get("set-cookie") ?? "")?.[0] ?? "";
  const res = await fetch(`${url}/api/v1/tokens`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: url, cookie },
    body: JSON.stringify({ name: "bin" }),
  });
  return ((await res.json()) as { secret: string }).secret;
}

/** A CLI home for `handle`, and a runner for the built binary inside it. */
async function home(handle: string) {
  const dir = await mkdtemp(join(tmpdir(), "awiki-bin-home-"));
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_STATE_HOME: join(dir, "state"),
  };
  const awiki = (...argv: string[]) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((ok) => {
      const child = spawn(process.execPath, [BIN, ...argv], { cwd: dir, env });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => {
        stdout += String(d);
      });
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
      child.on("close", (code) => ok({ code, stdout, stderr }));
    });
  const j = async (...argv: string[]) => {
    const r = await awiki(...argv, "--json");
    if (r.code !== 0) throw new Error(`awiki ${argv.join(" ")}: exit ${r.code} ${r.stderr}`);
    return JSON.parse(r.stdout);
  };
  expect((await awiki("login", url, "--token", await tokenFor(handle), "--json")).code).toBe(0);
  return { dir, awiki, j };
}

describe.skipIf(!existsSync(BIN))("built awiki binary", () => {
  it("registers, lists and removes an administrative webhook", async () => {
    const alice = await home("alice");
    const created = await alice.j(
      "webhook",
      "create",
      "https://hooks.example.org/private?token=receiver",
      "--space",
      "alice",
      "--types",
      "page.created,comment.created",
    );
    expect(created.secret).toMatch(/^[a-zA-Z0-9_-]{43}$/);
    const list = await alice.j("webhook", "ls", "--space", "alice");
    expect(list.items).toContainEqual(created.webhook);
    expect(JSON.stringify(list)).not.toContain(created.secret);
    expect(JSON.stringify(list)).not.toContain("private");
    const help = await alice.awiki("webhook", "--help");
    expect(help.stdout).toContain("awiki webhook create");
    expect(await alice.j("webhook", "rm", created.webhook.id)).toEqual({
      id: created.webhook.id,
      deleted: true,
    });
    expect((await alice.j("webhook", "ls", "--space", "alice")).items).toEqual([]);
  });

  it("publishes, reads, shares and manages a page end to end", async () => {
    const a = await home("alice");
    const b = await home("bob");
    await writeFile(join(a.dir, "plan.md"), "# Plan\n\n## Steps\n\none\n");
    const pub = await a.j("publish", "plan.md");
    const id = pub.page.id as string;

    expect((await a.j("get", "./plan.md")).page.title).toMatchObject({
      untrusted: true,
      text: "Plan",
    });
    expect((await a.j("read", id, "--section", "Steps")).markdown.text).toContain("one");
    expect((await a.awiki("content", id, "--raw")).stdout).toBe("# Plan\n\n## Steps\n\none\n");

    // Bob can't see it: typed error on stderr, nothing on stdout, exit 5.
    const hidden = await b.awiki("get", id, "--json");
    expect(hidden).toMatchObject({ code: 5, stdout: "" });
    expect(JSON.parse(hidden.stderr).error.code).toBe("not_found");

    await a.j("grant", id, "@bob", "--scope", "edit");
    expect((await b.j("pull", id)).result).toBe("created");
    await writeFile(join(b.dir, `${pub.page.slug}.md`), "# Plan\n\n## Steps\n\none\ntwo\n");
    expect((await b.j("publish", `${pub.page.slug}.md`)).version.number).toBe(2);
    expect((await a.j("pull", "./plan.md")).result).toBe("updated");
    expect(await readFile(join(a.dir, "plan.md"), "utf8")).toContain("two");

    // Bob may edit but not manage.
    const denied = await b.awiki("delete", id, "--yes", "--json");
    expect(denied.code).toBe(4);
    expect(JSON.parse(denied.stderr).error.details.need).toBe("manage");

    expect((await a.j("share", id, "--visibility", "internal")).page.visibility).toBe("internal");
    expect((await a.j("mv", id, "--slug", "the-plan")).page.slug).toBe("the-plan");
    expect((await a.j("resolve", `awiki://alice/${pub.page.slug}`)).via_alias).toBe(true);

    const noYes = await a.awiki("delete", id);
    expect(noYes.code).toBe(2);
    expect((await a.j("delete", id, "--yes")).next).toEqual([`awiki restore ${id}`]);
    const gone = await a.awiki("read", id, "--json");
    expect(gone.code).toBe(5);
    expect(JSON.parse(gone.stderr).error.code).toBe("gone");
    expect((await a.j("restore", id)).page.deleted_at).toBeNull();
  }, 60_000);

  it("forks a pinned older version, and both sides change on their own (#231)", async () => {
    const a = await home("alice");
    const b = await home("bob");
    await writeFile(join(a.dir, "brief.md"), "# Brief\n\none\n");
    const v1 = await a.j("publish", "brief.md");
    await writeFile(join(a.dir, "brief.md"), "# Brief\n\ntwo\n");
    expect((await a.j("publish", "brief.md")).version.number).toBe(2);
    const id = v1.page.id as string;

    // Private to Alice: Bob is told it doesn't exist, and nothing is made.
    const hidden = await b.awiki("fork", `${id}@1`, "--json");
    expect(hidden).toMatchObject({ code: 5, stdout: "" });
    expect(JSON.parse(hidden.stderr).error.code).toBe("not_found");

    await a.j("grant", id, "@bob", "--scope", "read");
    // A space Bob can't create in.
    const denied = await b.awiki("fork", id, "--space", "alice", "--json");
    expect(denied.code).toBe(4);
    expect(JSON.parse(denied.stderr).error.details.need).toBe("write");

    const f = await b.j("fork", `${id}@1`);
    expect(f.page).toMatchObject({ visibility: "private", owner: { handle: "bob" } });
    expect(f.version).toMatchObject({ number: 1, sha256: v1.version.sha256 });
    expect(f.forked_from).toEqual({
      page: { id, address: v1.page.address },
      version: { id: v1.version.id, number: 1 },
    });

    expect((await b.j("pull", f.page.id, "--out", "mine.md")).result).toBe("created");
    expect(await readFile(join(b.dir, "mine.md"), "utf8")).toBe("# Brief\n\none\n");
    await writeFile(join(b.dir, "mine.md"), "# Brief\n\none, bob's\n");
    expect((await b.j("publish", "mine.md")).version.number).toBe(2);
    await writeFile(join(a.dir, "brief.md"), "# Brief\n\nthree\n");
    expect((await a.j("publish", "brief.md")).version.number).toBe(3);
    expect((await a.awiki("content", id, "--raw")).stdout).toBe("# Brief\n\nthree\n");
    expect((await b.awiki("content", f.page.id, "--raw")).stdout).toBe("# Brief\n\none, bob's\n");

    // The lineage shows only while Bob can read the original.
    expect((await b.j("get", f.page.id)).page.forked_from.version.number).toBe(1);
    await a.j("ungrant", id, "@bob");
    expect((await b.j("get", f.page.id)).page.forked_from).toBeNull();
    expect((await b.awiki("fork", "--help")).stdout).toContain(
      "Usage: awiki fork <page>[@version]",
    );
  }, 60_000);

  it("proposes a fork for merge, and the owner reviews and accepts it (#233)", async () => {
    const a = await home("alice");
    const b = await home("bob");
    await writeFile(join(a.dir, "doc.md"), "# Doc\n\none\n\ntwo\n\nthree\n");
    const id = (await a.j("publish", "doc.md")).page.id as string;
    await a.j("grant", id, "@bob", "--scope", "read");
    const f = await b.j("fork", id);
    await b.j("pull", f.page.id, "--out", "mine.md");
    await writeFile(join(b.dir, "mine.md"), "# Doc\n\none\n\ntwo\n\nthree, bob's\n");
    await b.j("publish", "mine.md");
    await writeFile(join(a.dir, "doc.md"), "# Doc\n\none, alice's\n\ntwo\n\nthree\n");
    await a.j("publish", "doc.md");

    const made = await b.j("proposal", "create", f.page.id, "--note", "please merge");
    const mp = made.proposal.id as string;
    expect(made.proposal).toMatchObject({ state: "open", head: { number: 2 } });
    // Bob sees his proposal but can't decide it: he only reads the target.
    const self = await b.awiki("proposal", "accept", mp, "--head", "2", "--base", "2", "--json");
    expect(self.code).toBe(4);
    expect(JSON.parse(self.stderr).error.details.need).toBe("edit");

    const cmp = await a.j("proposal", "show", mp, "--compare");
    expect(cmp.comparison).toMatchObject({
      status: "clean",
      base: { number: 1 },
      live: { number: 2 },
    });
    const ok = await a.j(
      "proposal",
      "accept",
      mp,
      "--head",
      cmp.comparison.head.id,
      "--base",
      cmp.comparison.live.id,
    );
    expect(ok.version).toMatchObject({ number: 3, provenance: { merge_proposal: { text: mp } } });
    expect((await a.awiki("content", id, "--raw")).stdout).toBe(
      "# Doc\n\none, alice's\n\ntwo\n\nthree, bob's\n",
    );
    expect((await b.j("proposal", "show", mp)).proposal).toMatchObject({
      state: "accepted",
      result: { number: 3 },
    });
    // Withdrawing a closed proposal Bob still manages: a 409 with the state.
    const late = await b.awiki("proposal", "withdraw", mp, "--json");
    expect(late.code).toBe(6);
    expect(JSON.parse(late.stderr).error.details.reason).toBe("proposal_state");
  }, 60_000);
});
