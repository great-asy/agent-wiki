import { readFile, rm, writeFile } from "node:fs/promises";
import { proposalMarkerLabels, proposalMarkerLines, resolveMerge, splitMerge } from "@awiki/core";
import { describe, expect, it } from "vitest";
import { PROPOSAL_HELP } from "../src/help-proposal.js";
import { PROPOSAL_TOOLS } from "../src/mcp/tools-proposals.js";
import { forked } from "./helpers/proposals.js";
import { call, cli, tokenFor, useRealServer } from "./helpers/real-server.js";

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

  it("publishes a page's own marker-like lines, and refuses only this merge's left behind", async () => {
    // Alice's page is about merging: it has marker-like lines of its own.
    const [alice, bob] = [await cli("alice"), await cli("bob")];
    const own = "<<<<<<< x\n=======\n>>>>>>> y\n";
    const file = alice.file("about.md");
    await writeFile(file, `# Merging\n\n${own}\none\n\ntwo\n`);
    const target = (await alice.j("publish", file)).page.id as string;
    await alice.j("grant", target, "@bob", "--scope", "read");
    const fork = (await bob.j("fork", target)).page.id as string;
    const mine = bob.file("about.md");
    await bob.j("pull", fork, "--out", mine);
    await writeFile(mine, `# Merging\n\n${own}\none\n\ntwo, better\n`);
    await bob.j("publish", mine);
    const id = (await bob.j("proposal", "create", fork)).proposal.id as string;
    await writeFile(file, `# Merging\n\n${own}\none\n\ntwo, worse\n`);
    await alice.j("publish", file);

    const { comparison: c } = await alice.j("proposal", "show", id, "--compare");
    expect(c.status).toBe("conflict");
    const labels = proposalMarkerLabels(id, {
      live: c.live.number,
      base: c.base.number,
      head: c.head.number,
    });
    const merged = alice.file("merged.md");
    await alice.j("proposal", "pull", id, "--merged", "--out", merged);
    const text = await readFile(merged, "utf8");
    const accept = () =>
      alice.r(
        "proposal",
        "accept",
        id,
        "--head",
        c.head.id,
        "--base",
        c.live.id,
        "--file",
        merged,
        "--json",
      );
    // Only <<<<<<<, ======= and >>>>>>> of this merge deleted: its ||||||| base line is left.
    const ours = `<<<<<<< ${labels.ours}\n`;
    const theirs = `>>>>>>> ${labels.theirs}\n`;
    const half = text
      .replace(ours, "")
      .replace(/^=======\n(?=two, better)/m, "")
      .replace(theirs, "");
    expect(half).toContain(`||||||| ${labels.base}\n`);
    await writeFile(merged, half);
    const refused = await accept();
    expect(refused.code).toBe(2);
    expect(JSON.parse(refused.stderr).error.details).toEqual({
      field: "file",
      reason: "conflict_markers",
    });
    // The reader refuses the same body by the same rule.
    expect(proposalMarkerLines(half, id)).not.toEqual([]);

    // Resolved by hand, keeping the proposal's side: the page's own lines stay and publish.
    const block = new RegExp(`^${ours}[\\s\\S]*?^=======\\n([\\s\\S]*?)^${theirs}`, "m");
    const resolved = text.replace(block, "$1");
    expect(resolved).toBe(`# Merging\n\n${own}\none\n\ntwo, better\n`);
    // What the reader would publish for the same pick, and it lets it through as well.
    expect(await readerBody(id, ["theirs"])).toBe(resolved);
    expect(proposalMarkerLines(resolved, id)).toEqual([]);
    await writeFile(merged, resolved);
    const out = await accept();
    expect(out.code, out.stderr).toBe(0);
    expect((await alice.r("content", target, "--raw")).stdout).toBe(resolved);
  });

  it("refuses this proposal's marker left from before live moved on, onto the new live", async () => {
    const s = await conflicting();
    const merged = s.alice.file("merged.md");
    await s.alice.j("proposal", "pull", s.id, "--merged", "--out", merged);
    const old = (await s.alice.j("proposal", "show", s.id, "--compare")).comparison.live;
    // Only the base section and the proposal's side resolved; the old target label is left.
    const left = (await readFile(merged, "utf8"))
      .replace(/^\|{7} base v\d+\n[\s\S]*?^=======\n/m, "")
      .replace(/^>{7} proposal .*\n/m, "");
    expect(left).toContain(`<<<<<<< target v${old.number}\n`);
    await writeFile(merged, left);
    // Live moves on; the accept names the new live version, so the server would take it.
    await writeFile(s.file, "# Plan\n\none\n\ntwo, worse\n\nthree, too\n");
    await s.alice.j("publish", s.file);
    const now = (await s.alice.j("proposal", "show", s.id, "--compare")).comparison;
    expect(now.live.number).toBe(old.number + 1);
    const versions = (await get("alice", `/pages/${s.target}/versions`)).text;
    const refused = await s.alice.r(
      "proposal",
      "accept",
      s.id,
      "--head",
      now.head.id,
      "--base",
      String(now.live.number),
      "--file",
      merged,
      "--json",
    );
    expect(refused.code).toBe(2);
    expect(JSON.parse(refused.stderr).error.details).toEqual({
      field: "file",
      reason: "conflict_markers",
    });
    expect((await get("alice", `/pages/${s.target}/versions`)).text).toBe(versions);
    // The reader refuses the same body by the same rule.
    expect(proposalMarkerLines(left, s.id)).not.toEqual([]);
  });

  it("publishes another proposal's marker line, which is no marker of this merge", async () => {
    const s = await conflicting();
    const shown = (await s.alice.j("proposal", "show", s.id, "--compare")).comparison;
    const merged = s.alice.file("merged.md");
    const body = "# Plan\n\none\n\ntwo, both\n>>>>>>> proposal mp_other v2\n\nthree\n";
    await writeFile(merged, body);
    const out = await s.alice.r(
      "proposal",
      "accept",
      s.id,
      "--head",
      shown.head.id,
      "--base",
      shown.live.id,
      "--file",
      merged,
      "--json",
    );
    expect(out.code, out.stderr).toBe(0);
    expect((await s.alice.r("content", s.target, "--raw")).stdout).toBe(body);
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
