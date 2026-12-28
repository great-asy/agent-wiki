import { writeFile } from "node:fs/promises";
import { expect } from "vitest";
import type { Io } from "../../src/context.js";
import { run } from "../../src/run.js";
import { cli } from "./real-server.js";

/** Alice's Markdown page, forked by Bob, with one change on the fork (#233). */
export async function forked() {
  const [alice, bob] = [await cli("alice"), await cli("bob")];
  const file = alice.file("plan.md");
  await writeFile(file, "# Plan\n\none\n\ntwo\n\nthree\n");
  const src = await alice.j("publish", file);
  const target = src.page.id as string;
  await alice.j("grant", target, "@bob", "--scope", "read");
  const f = await bob.j("fork", target);
  const mine = bob.file("mine.md");
  await bob.j("pull", f.page.id, "--out", mine);
  await writeFile(mine, "# Plan\n\none\n\ntwo, better\n\nthree\n");
  await bob.j("publish", mine);
  return { alice, bob, target, fork: f.page.id as string, file, mine };
}

export type McpResult = {
  isError?: boolean;
  // biome-ignore lint/suspicious/noExplicitAny: a JSON-RPC answer
  structuredContent?: any;
  content: { text: string }[];
};

/** One `tools/call` to `awiki mcp` running with `io`. */
export async function mcp(io: Io, name: string, args: Record<string, unknown>): Promise<McpResult> {
  const out: { id?: number; result?: McpResult }[] = [];
  const res = await run(["mcp"], {
    ...io,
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
      yield JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      });
      for (let i = 0; i < 1000 && !out.some((o) => o.id === 1); i++)
        await new Promise((r) => setTimeout(r, 1));
    },
    print: (text) => {
      out.push(JSON.parse(text));
    },
  });
  expect(res.code).toBe(0);
  const reply = out.find((o) => o.id === 1)?.result;
  if (!reply) throw new Error("no MCP answer");
  return reply;
}
