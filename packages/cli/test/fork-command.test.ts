import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../src/run.js";
import { cli, db, useRealServer } from "./helpers/real-server.js";

/** `awiki fork` and the `fork_page` tool (#231, §7.10, D55). */
useRealServer();

const forksOf = async (source: string) =>
  (
    await db.kysely
      .selectFrom("page_forks")
      .select("page_id")
      .where("source_page_id", "=", source)
      .execute()
  ).length;

describe("awiki fork", () => {
  it("forks a pinned version, and the fork and the original change independently", async () => {
    const [alice, bob] = [await cli("alice"), await cli("bob")];
    const file = alice.file("plan.md");
    await writeFile(file, "# Plan\n\none\n");
    const v1 = await alice.j("publish", file, "--visibility", "internal");
    await writeFile(file, "# Plan\n\ntwo\n");
    await alice.j("publish", file);
    const id = v1.page.id as string;

    const out = await bob.j("fork", `${id}@1`, "--title", "Bob's plan");
    expect(out.page).toMatchObject({ visibility: "private", kind: "md", owner: { handle: "bob" } });
    expect(out.page.id).not.toBe(id);
    expect(out.version).toMatchObject({ number: 1, sha256: v1.version.sha256 });
    expect(out.version.provenance.via).toBe("cli");
    // Titles were written by others: wrapped (hard rule 8).
    expect(out.page.title).toMatchObject({ untrusted: true, text: "Bob's plan" });
    expect(out.forked_from).toEqual({
      page: { id, address: v1.page.address },
      version: { id: v1.version.id, number: 1 },
    });
    expect(out.next).toContain(`awiki pull ${out.page.id}`);

    // Bob edits his fork; Alice's page doesn't move, and the fork's base stays v1.
    const mine = bob.file("mine.md");
    expect((await bob.j("pull", out.page.id, "--out", mine)).result).toBe("created");
    expect(await readFile(mine, "utf8")).toBe("# Plan\n\none\n");
    await writeFile(mine, "# Plan\n\none, and bob's\n");
    expect((await bob.j("publish", mine)).version.number).toBe(2);
    expect((await alice.j("get", id)).page.live.number).toBe(2);
    expect((await alice.j("versions", id)).items).toHaveLength(2);
    expect((await bob.j("get", out.page.id)).page.forked_from.version.number).toBe(1);

    // Human output: the base, the new page, and the title inside the wrapper.
    const human = await bob.r("fork", id);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain(`forked ${v1.page.address}@2 into awiki://bob/`);
    expect(human.stdout).toContain("<untrusted-content");
  });

  it("fails clearly, and leaves nothing behind", async () => {
    const [alice, bob] = [await cli("alice"), await cli("bob")];
    const file = alice.file("secret.html");
    await writeFile(file, "<h1>Secret</h1>");
    const id = (await alice.j("publish", file)).page.id as string;

    const hidden = await bob.r("fork", id, "--json");
    expect(hidden).toMatchObject({ code: 5, stdout: "" });
    expect(JSON.parse(hidden.stderr).error.code).toBe("not_found");

    await alice.j("grant", id, "@bob", "--scope", "read");
    const elsewhere = await bob.r("fork", id, "--space", "alice", "--json");
    expect(elsewhere.code).toBe(4);
    expect(JSON.parse(elsewhere.stderr).error.details).toEqual({ need: "write" });
    expect((await bob.r("fork", id, "--folder", "nope", "--json")).code).toBe(5);
    expect((await bob.r("fork", "--json")).code).toBe(2);
    expect(await forksOf(id)).toBe(0);

    // A web app can't be forked.
    const dist = alice.file("dist");
    await mkdir(dist);
    await writeFile(join(dist, "index.html"), "<!doctype html><title>App</title><p>hi</p>");
    const app = (await alice.j("publish", dist, "--app")).page.id as string;
    const refused = await alice.r("fork", app, "--json");
    expect(refused.code).toBe(2);
    expect(JSON.parse(refused.stderr).error.details).toMatchObject({ reason: "unsupported_kind" });
    expect(await forksOf(app)).toBe(0);
  });

  it("retries a lost answer with the same key, so one run makes one fork", async () => {
    const [alice, bob] = [await cli("alice"), await cli("bob")];
    const file = alice.file("r.html");
    await writeFile(file, "<h1>R</h1>");
    const id = (await alice.j("publish", file, "--visibility", "internal")).page.id as string;
    let lost = 0;
    const keys: string[] = [];
    const io = {
      ...bob.io,
      fetch: async (input: string, init?: RequestInit) => {
        const res = await bob.io.fetch(input, init);
        if (new URL(input).pathname.endsWith("/forks")) {
          keys.push(new Headers(init?.headers).get("idempotency-key") ?? "");
          // The server forked, but the answer never arrives.
          if (lost++ === 0) throw new TypeError("fetch failed");
        }
        return res;
      },
    };
    const r = await run(["fork", id, "--json"], io);
    expect(r.code, r.stderr).toBe(0);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(await forksOf(id)).toBe(1);
    expect(JSON.parse(r.stdout).forked_from.page.id).toBe(id);
  });

  it("is the fork_page tool over MCP", async () => {
    const [alice, bob] = [await cli("alice"), await cli("bob")];
    const file = alice.file("m.html");
    await writeFile(file, "<h1>M</h1>");
    const id = (await alice.j("publish", file, "--visibility", "internal")).page.id as string;
    const out: Record<string, unknown>[] = [];
    const call = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "fork_page", arguments: { page: `${id}@1`, title: "Via MCP" } },
    };
    const res = await run(["mcp"], {
      ...bob.io,
      stdinLines: async function* () {
        yield JSON.stringify({
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "t", version: "1" },
          },
        });
        yield JSON.stringify(call);
        for (let i = 0; i < 1000 && !out.some((o) => o.id === 1); i++)
          await new Promise((r) => setTimeout(r, 1));
      },
      print: (text) => {
        out.push(JSON.parse(text));
      },
    });
    expect(res.code).toBe(0);
    // biome-ignore lint/suspicious/noExplicitAny: a JSON-RPC answer
    const result = (out.find((o) => o.id === 1) as any).result;
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      page: { visibility: "private", title: { untrusted: true, text: "Via MCP" } },
      version: { number: 1, provenance: { via: "mcp" } },
      forked_from: { page: { id }, version: { number: 1 } },
    });
  });
});
