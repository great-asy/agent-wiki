/**
 * `awiki proposal …` (§10, D55): propose a fork's version back to its source,
 * and review proposals made to a page you edit. Every write here is one of
 * the `/merge-proposals` routes (hard rule 1); pages go through `resolvePage`
 * (hard rule 3). Notes, titles, bodies and conflict text are written by
 * others: `--json` marks them with `untrustedField` and human output wraps
 * them (hard rule 8).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { AwikiError, isId, untrustedField, wrapUntrusted } from "@awiki/core";
import type { List, Page, Version } from "../api-types.js";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import type { ApiClient } from "../client.js";
import { type Ctx, clientFor, emit, type Output, serverFor } from "../context.js";
import { notSignedIn } from "../credentials.js";
import { pageOut, versionOut } from "../marked.js";
import { collectProvenance } from "../provenance.js";
import { bodyText, resolvePage, versionQuery } from "../target.js";
import { mergedFile, refuseConflictMarkers } from "./proposal-file.js";
import {
  type Comparison,
  compareOut,
  human,
  line,
  type Proposal,
  proposalOut,
  type Ref,
} from "./proposal-out.js";

export const PROPOSAL_FLAGS = {
  head: "string",
  note: "string",
  as: "string",
  state: "string",
  limit: "string",
  cursor: "string",
  compare: "boolean",
  rendered: "boolean",
  merged: "boolean",
  out: "string",
  assets: "string",
  base: "string",
  title: "string",
  file: "string",
} as const;

function proposalId(raw: string | undefined, action: string): string {
  if (!raw || !isId("merge_proposal", raw)) {
    throw new AwikiError("invalid_argument", `proposal ${action} needs a proposal id (mp_…).`, {
      hint: "`awiki proposal create` prints it; reviewers find it with `awiki proposal ls <page>`.",
      next: ["awiki proposal ls <page> --json"],
    });
  }
  return raw;
}

async function signedIn(ctx: Ctx, args: ParsedArgs): Promise<ApiClient> {
  const { server } = await serverFor(ctx, stringFlag(args, "server"));
  const client = await clientFor(ctx, server);
  if (!client.hasToken) throw notSignedIn(server);
  return client;
}

const nextFor = (p: Proposal): string[] =>
  p.state === "open"
    ? [
        `awiki proposal show ${p.id} --compare`,
        `awiki proposal accept ${p.id} --head ${p.head.id} --base <v>`,
      ]
    : [`awiki proposal show ${p.id}`];

function bad(message: string, field: string): AwikiError {
  return new AwikiError("invalid_argument", message, { details: { field, reason: "invalid" } });
}

/**
 * `--head`/`--base` as the server wants them, a version id: `v_…` as given, or
 * a number, which must be the current one (`current`). Another number is
 * stale, said the way the server says it (`stale_head`, `stale_base`).
 */
function versionFlag(
  raw: string | undefined,
  flag: "head" | "base",
  current: Ref,
  id: string,
): string {
  if (raw === undefined) throw bad(`--${flag} is required: the version you reviewed.`, flag);
  if (isId("version", raw)) return raw;
  const m = /^v?([1-9][0-9]{0,8})$/.exec(raw);
  if (!m) throw bad(`--${flag} must be a version id (v_…) or number.`, flag);
  if (Number(m[1]) === current.number) return current.id;
  const what = flag === "head" ? "the proposal's head" : "the target's live version";
  throw new AwikiError("conflict", `v${m[1]} is not ${what} any more: it is v${current.number}.`, {
    hint: "Compare again, then decide on what is there now.",
    next: [`awiki proposal show ${id} --compare`],
    details:
      flag === "head"
        ? { reason: "stale_head", proposal: { id, state: "open" }, head: current }
        : { reason: "stale_base", base: null, live: current },
  });
}

export async function proposal(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const [action, target] = args.positionals;
  switch (action) {
    case "create":
      return create(ctx, args, target);
    case "ls":
    case "list":
      return list(ctx, args, target);
    case "show":
      return show(ctx, args, proposalId(target, "show"));
    case "pull":
      return pull(ctx, args, proposalId(target, "pull"));
    case "update":
      return update(ctx, args, proposalId(target, "update"));
    case "accept":
      return accept(ctx, args, proposalId(target, "accept"));
    case "reject":
      return decide(ctx, args, proposalId(target, "reject"));
    case "withdraw":
      return withdraw(ctx, args, proposalId(target, "withdraw"));
    default:
      throw new AwikiError(
        "invalid_argument",
        "Say what to do: create, ls, show, pull, update, accept, reject or withdraw.",
        {
          next: ["awiki proposal --help"],
        },
      );
  }
}

async function create(ctx: Ctx, args: ParsedArgs, page: string | undefined): Promise<Output> {
  const t = await resolvePage(ctx, page, stringFlag(args, "server"));
  const body: Record<string, unknown> = {};
  const head = stringFlag(args, "head") ?? versionQuery(t, undefined);
  if (head !== undefined) body.head = head;
  const note = stringFlag(args, "note");
  if (note !== undefined) body.note = note;
  // One Idempotency-Key for every retry: a lost answer never proposes twice.
  const res = await t.client.request<Proposal>("POST", `/pages/${t.page}/merge-proposals`, {
    body,
    idempotent: true,
  });
  const p = res.body;
  return emit(
    ctx,
    {
      proposal: proposalOut(p),
      next: [`awiki proposal show ${p.id}`, `awiki proposal withdraw ${p.id}`],
    },
    `proposed ${line(p)}\nKeep the id: it is how you withdraw it later.`,
  );
}

async function list(ctx: Ctx, args: ParsedArgs, page: string | undefined): Promise<Output> {
  const t = await resolvePage(ctx, page, stringFlag(args, "server"));
  const as = stringFlag(args, "as");
  if (as !== undefined && as !== "target" && as !== "fork")
    throw bad("--as must be target or fork.", "as");
  const res = await t.client.request<List<Proposal>>("GET", `/pages/${t.page}/merge-proposals`, {
    query: {
      as,
      state: stringFlag(args, "state"),
      limit: stringFlag(args, "limit"),
      cursor: stringFlag(args, "cursor"),
    },
  });
  const { items, next_cursor } = res.body;
  return emit(
    ctx,
    { items: items.map(proposalOut), next_cursor },
    items.length ? items.map(line).join("\n") : "No proposals.",
  );
}

async function show(ctx: Ctx, args: ParsedArgs, id: string): Promise<Output> {
  const client = await signedIn(ctx, args);
  const p = (await client.request<Proposal>("GET", `/merge-proposals/${id}`)).body;
  if (!boolFlag(args, "compare")) {
    return emit(ctx, { proposal: proposalOut(p), next: nextFor(p) }, human(p));
  }
  const mode = boolFlag(args, "rendered") ? "markdown" : "text";
  const c = (
    await client.request<Comparison>("GET", `/merge-proposals/${id}/compare`, { query: { mode } })
  ).body;
  const src = `merge proposal ${id}`;
  // Named as the server's `merge_conflict` next names it: after the target's live kind.
  const merged =
    c.status === "conflict"
      ? mergedFile(
          (await client.request<{ page: Page }>("GET", `/pages/${p.target.id}`)).body.page.kind,
        )
      : "";
  const next =
    c.status === "conflict"
      ? [
          `awiki proposal pull ${id} --merged --out ${merged}`,
          `awiki proposal accept ${id} --head ${c.head.id} --base ${c.live.id} --file ${merged}`,
        ]
      : [
          `awiki proposal accept ${id} --head ${c.head.id} --base ${c.live.id}`,
          `awiki proposal reject ${id} --head ${c.head.id} --note "<why>"`,
        ];
  const text = [
    human(p),
    `${c.status}: head v${c.head.number} onto live v${c.live.number} (base v${c.base.number})`,
    ...(c.title.conflict ? ["the title changed on both sides: accept with --title"] : []),
    ...(c.conflicts.length ? [`${c.conflicts.length} conflict(s)`] : []),
    c.changes ? wrapUntrusted(c.changes, `${src} changes`) : "(no changes to the body)",
    ...next,
  ].join("\n");
  return emit(ctx, { proposal: proposalOut(p), comparison: compareOut(c), next }, text);
}

async function pull(ctx: Ctx, args: ParsedArgs, id: string): Promise<Output> {
  const client = await signedIn(ctx, args);
  const which = boolFlag(args, "merged") ? "merged" : "head";
  const res = await client.requestRaw("GET", `/merge-proposals/${id}/content`, {
    query: { which },
  });
  const text = await bodyText(res);
  const live = res.headers.get("x-awiki-live-version");
  const out = stringFlag(args, "out");
  const dir = stringFlag(args, "assets");
  const saved: string[] = [];
  if (dir !== undefined) {
    const p = (await client.request<Proposal>("GET", `/merge-proposals/${id}`)).body;
    await mkdir(resolve(ctx.io.cwd, dir), { recursive: true });
    for (const asset of p.head.assets ?? []) {
      // The id becomes a file name: take only what is an asset id, never a path.
      if (!isId("asset", asset)) {
        throw new AwikiError(
          "invalid_argument",
          `The server named an asset ${JSON.stringify(asset)}, which isn't an asset id.`,
          {
            hint: "Check that --server points at an awiki server.",
            details: { field: "assets", reason: "invalid" },
          },
        );
      }
      const a = await client.requestRaw("GET", `/merge-proposals/${id}/assets/${asset}`);
      await writeFile(join(resolve(ctx.io.cwd, dir), asset), new Uint8Array(await a.arrayBuffer()));
      saved.push(asset);
    }
  }
  if (out !== undefined) await writeFile(resolve(ctx.io.cwd, out), text);
  const src = `merge proposal ${id} ${which === "merged" ? "merge" : "head"}`;
  const json = {
    proposal: id,
    which,
    ...(live ? { live: { id: live } } : {}),
    ...(out !== undefined
      ? { file: resolve(ctx.io.cwd, out) }
      : { content: untrustedField(text, src) }),
    ...(dir !== undefined ? { assets: saved, assets_dir: resolve(ctx.io.cwd, dir) } : {}),
  };
  const humanText =
    out !== undefined
      ? `wrote ${which === "merged" ? "the merge" : "the head"} of ${id} to ${out}${live ? ` (live ${live})` : ""}${saved.length ? `, ${saved.length} asset(s) to ${dir}` : ""}`
      : wrapUntrusted(text, src);
  return emit(ctx, json, humanText);
}

async function update(ctx: Ctx, args: ParsedArgs, id: string): Promise<Output> {
  const client = await signedIn(ctx, args);
  const body: Record<string, unknown> = {};
  const head = stringFlag(args, "head");
  if (head !== undefined) body.head = head;
  const note = stringFlag(args, "note");
  if (note !== undefined) body.note = note;
  if (Object.keys(body).length === 0)
    throw bad("Say what to change: --head N, --note …, or both.", "head");
  const p = (
    await client.request<Proposal>("PATCH", `/merge-proposals/${id}`, { body, idempotent: true })
  ).body;
  return emit(ctx, { proposal: proposalOut(p), next: nextFor(p) }, `updated ${line(p)}`);
}

interface Accepted {
  proposal: Proposal;
  page: Page;
  version: Version;
  unchanged: boolean;
  missing_assets?: string[];
}

async function accept(ctx: Ctx, args: ParsedArgs, id: string): Promise<Output> {
  const client = await signedIn(ctx, args);
  const current = (await client.request<Proposal>("GET", `/merge-proposals/${id}`)).body;
  const target = (await client.request<{ page: Page }>("GET", `/pages/${current.target.id}`)).body
    .page;
  const body: Record<string, unknown> = {
    head: versionFlag(stringFlag(args, "head"), "head", current.head, id),
    base_version: versionFlag(stringFlag(args, "base"), "base", target.live, id),
    provenance: await collectProvenance({
      mode: "default",
      env: ctx.io.env,
      cwd: ctx.io.cwd,
      hostname: ctx.io.hostname,
      paths: ctx.paths,
      client: ctx.io.client,
    }),
  };
  // `--file`: your resolution, published as it is instead of the server's merge.
  const file = stringFlag(args, "file");
  if (file !== undefined) {
    const content = await readFile(resolve(ctx.io.cwd, file), "utf8").catch(() => {
      throw new AwikiError("invalid_argument", `Can't read ${file}.`, {
        hint: "--file takes the resolved body, e.g. from `awiki proposal pull <mp_> --merged --out <file>`.",
        details: { field: "file", reason: "unreadable" },
      });
    });
    // This proposal's markers with any version numbers: a file pulled before
    // live moved on still says `target v{old}`.
    refuseConflictMarkers(file, content, id);
    body.content = content;
  }
  const title = stringFlag(args, "title");
  if (title !== undefined) body.title = title;
  const note = stringFlag(args, "note");
  if (note !== undefined) body.closed_note = note;
  const r = (
    await client.request<Accepted>("POST", `/merge-proposals/${id}/accept`, {
      body,
      idempotent: true,
    })
  ).body;
  const missing = r.missing_assets ?? [];
  return emit(
    ctx,
    {
      proposal: proposalOut(r.proposal),
      page: pageOut(r.page),
      version: versionOut(r.version, r.page.address),
      unchanged: r.unchanged,
      ...(missing.length ? { missing_assets: missing } : {}),
      next: [`awiki pull ${r.page.id}`],
    },
    [
      r.unchanged
        ? `accepted ${id}: nothing to take, ${r.page.address} stays at v${r.version.number}`
        : `accepted ${id} as ${r.page.address} v${r.version.number}  ${r.page.url}`,
      ...(missing.length ? [`${missing.length} asset(s) not shown: ${missing.join(", ")}`] : []),
    ].join("\n"),
  );
}

async function decide(ctx: Ctx, args: ParsedArgs, id: string): Promise<Output> {
  const client = await signedIn(ctx, args);
  const current = (await client.request<Proposal>("GET", `/merge-proposals/${id}`)).body;
  const body: Record<string, unknown> = {
    head: versionFlag(stringFlag(args, "head"), "head", current.head, id),
  };
  const note = stringFlag(args, "note");
  if (note !== undefined) body.note = note;
  const p = (
    await client.request<Proposal>("POST", `/merge-proposals/${id}/reject`, {
      body,
      idempotent: true,
    })
  ).body;
  return emit(ctx, { proposal: proposalOut(p), next: nextFor(p) }, `rejected ${line(p)}`);
}

async function withdraw(ctx: Ctx, args: ParsedArgs, id: string): Promise<Output> {
  const client = await signedIn(ctx, args);
  const body: Record<string, unknown> = {};
  const note = stringFlag(args, "note");
  if (note !== undefined) body.note = note;
  const res = await client.request<Proposal | null>("POST", `/merge-proposals/${id}/withdraw`, {
    body,
    idempotent: true,
  });
  // 204: nothing is said about the proposal; if it was open and yours to withdraw, it is withdrawn.
  if (res.status === 204 || res.body === null) {
    return emit(
      ctx,
      { proposal: { id }, withdrawn: null, next: [] },
      `${id}: if it was open and you manage its fork, it is withdrawn now.`,
    );
  }
  const p = res.body;
  return emit(
    ctx,
    { proposal: proposalOut(p), withdrawn: true, next: nextFor(p) },
    `withdrew ${line(p)}`,
  );
}
