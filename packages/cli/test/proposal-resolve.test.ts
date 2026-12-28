import { readFile, rm, writeFile } from "node:fs/promises";
import { proposalMarkerLabels, resolveMerge, splitMerge } from "@awiki/core";
import { describe, expect, it } from "vitest";
import { PROPOSAL_HELP } from "../src/help-proposal.js";
import { PROPOSAL_TOOLS } from "../src/mcp/tools-proposals.js";
import { forked } from "./helpers/proposals.js";
import { call, tokenFor, useRealServer } from "./helpers/real-server.js";

/**
 * Resolving a conflicting proposal with the CLI (#234, D55): cancelling by not
 * accepting changes nothing, and `pull --merged`, editing the file and `accept
 * --file` publish what the reader's picks publish.
 */
useRealServer();

/** Bob's proposal of "two, better"; Alice published "two, worse" since: one region. */
async function conflicting() {
  const s = await forked();
  const made = (await s.bob.j("proposal", "create", s.fork)).proposal;
  await writeFile(s.file, "# Plan\n\none\n\ntwo, worse\n\nthree\n");
  await s.alice.j("publish", s.file);
  return { ...s, id: made.id as string };
}

/** A JSON GET as `handle`, over the app the CLI talks to. */
async function get(handle: string, path: string) {
  const res = await call(`/api/v1${path}`, {
    headers: { authorization: `Bearer ${await tokenFor(handle)}` },
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

/** What the reader would publish for `picks` (Resolve.tsx), from compare and the merge. */
async function readerBody(id: string, picks: ("ours" | "theirs")[]) {
  const cmp = JSON.parse((await get("alice", `/merge-proposals/${id}/compare`)).text);
  const merged = await get("alice", `/merge-proposals/${id}/content?which=merged`);
  const parts = splitMerge(
    merged.text,
    cmp.conflicts.map((r: Record<string, { lines: string[] }>) => ({
      ours: r.live?.lines ?? [],
      base: r.base?.lines ?? [],
      theirs: r.head?.lines ?? [],
    })),
    {
      labels: proposalMarkerLabels(id, {
        live: cmp.live.number,
        base: cmp.base.number,
        head: cmp.head.number,
      }),
    },
  );
  return resolveMerge(parts ?? [], picks) as string;
}

describe("resolving a conflicting proposal with the CLI", () => {
  it("cancels by not accepting: pulling, editing and deleting the file change nothing", async () => {
    const s = await conflicting();
    const before = await s.alice.j("proposal", "show", s.id, "--compare");
    expect(before.comparison.status).toBe("conflict");
    const versions = async () => (await get("alice", `/pages/${s.target}/versions`)).text;
    const listed = await versions();
    const content = (await s.alice.r("content", s.target, "--raw")).stdout;

    const file = s.alice.file("merged.md");
    await s.alice.j("proposal", "pull", s.id, "--merged", "--out", file);
    await writeFile(file, (await readFile(file, "utf8")).replace(/^[<|=>]{7}.*\n/gm, ""));
    await rm(file);

    const after = await s.alice.j("proposal", "show", s.id, "--compare");
    expect(after.proposal).toMatchObject({ state: "open", result: null });
    expect(after.proposal.head.id).toBe(before.proposal.head.id);
    expect(after.comparison.live.id).toBe(before.comparison.live.id);
    expect(after.comparison.status).toBe("conflict");
    expect(await versions()).toBe(listed);
    expect((await s.alice.r("content", s.target, "--raw")).stdout).toBe(content);
  });

  it("publishes by an edited --file what the reader's picks publish", async () => {
    const s = await conflicting();
    const shown = await s.alice.j("proposal", "show", s.id, "--compare");
    const { head, live } = shown.comparison;
    // The reader keeps the proposal's side of the one region.
    const expected = await readerBody(s.id, ["theirs"]);
    expect(expected).toBe("# Plan\n\none\n\ntwo, better\n\nthree\n");

    const file = s.alice.file("merged.md");
    await s.alice.j("proposal", "pull", s.id, "--merged", "--out", file);
    // By hand: keep the lines after =======, drop the rest of each block.
    const edited = (await readFile(file, "utf8")).replace(
      /^<{7} [^\n]*\n[\s\S]*?^={7}\n([\s\S]*?)^>{7} [^\n]*\n/gm,
      "$1",
    );
    await writeFile(file, edited);
    const out = await s.alice.j(
      "proposal",
      "accept",
      s.id,
      "--head",
      head.id,
      "--base",
      live.id,
      "--file",
      file,
    );
    expect(out).toMatchObject({ unchanged: false, proposal: { state: "accepted" } });
    expect(out.version.base).toMatchObject({ id: live.id });
    expect(out.version.provenance).toMatchObject({
      via: "cli",
      forced: false,
      merge_proposal: { untrusted: true, text: s.id },
    });
    expect((await s.alice.r("content", s.target, "--raw")).stdout).toBe(expected);
  });

  it("says how to resolve and how to cancel in --help and the MCP tools", async () => {
    const help = PROPOSAL_HELP.proposal ?? "";
    expect(help).toContain("Resolving a conflict, step by step:");
    expect(help).toContain("To cancel, don't accept");
    expect(help).toContain("the file can simply be deleted");
    const s = await forked();
    expect((await s.bob.r("proposal", "--help")).stdout).toContain("To cancel, don't accept");
    const about = (name: string) => PROPOSAL_TOOLS.find((t) => t.name === name)?.about ?? "";
    expect(about("pull_proposal")).toContain("to cancel, don't accept");
    expect(about("accept_proposal")).toContain("not accepting cancels");
  });
});
