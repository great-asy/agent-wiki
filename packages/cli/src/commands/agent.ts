/**
 * `awiki agent` (#226, §11.8, D58): register a named agent, the watcher that
 * people can pick on pages, and manage it; and list who can be asked on a
 * page. The watcher is the token: `register` and `bind` bind the token this
 * CLI runs with, and nothing else the CLI says about itself counts. Page
 * arguments go through `resolvePage` (hard rule 3). Agent names and display
 * names are chosen by other people: `--json` marks them untrusted, human
 * output wraps them (hard rule 8).
 *
 * Asking an agent, and watching for what it is asked, come with #228–#230.
 */
import { AwikiError, isId, wrapUntrusted } from "@awiki/core";
import {
  AGENT_KINDS,
  type AgentKind,
  type AgentOwnerView,
  type AgentRef,
  type List,
} from "../api-types.js";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import type { ApiClient } from "../client.js";
import { type Ctx, clientFor, emit, type Output, serverFor } from "../context.js";
import { notSignedIn } from "../credentials.js";
import { agentOwnerOut, agentRefOut } from "../marked.js";
import { resolvePage } from "../target.js";

export const AGENT_FLAGS = {
  "owner-only": "boolean",
  discoverable: "string",
  page: "string",
  kind: "string",
  limit: "string",
  cursor: "string",
} as const;

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const SUBCOMMANDS = [
  "register",
  "ls",
  "show",
  "rename",
  "set",
  "disable",
  "enable",
  "bind",
  "unbind",
] as const;

function nameArg(raw: string | undefined, field = "name"): string {
  if (!raw || !NAME.test(raw)) {
    throw new AwikiError(
      "invalid_argument",
      raw
        ? `"${raw}" is not an agent name.`
        : "Give the agent's name (or its id, ag_…, where one is taken).",
      {
        hint: "Names are 1–32 lower-case letters, digits and inner hyphens, like reviewer or docs-bot.",
        details: { field, reason: raw ? "pattern" : "missing" },
      },
    );
  }
  return raw;
}

async function signedIn(ctx: Ctx, args: ParsedArgs): Promise<ApiClient> {
  const { server } = await serverFor(ctx, stringFlag(args, "server"));
  const client = await clientFor(ctx, server);
  if (!client.hasToken) throw notSignedIn(server);
  return client;
}

/** One of my agents, by id or name; names are looked up in my own list only. */
async function findAgent(client: ApiClient, ref: string | undefined): Promise<AgentOwnerView> {
  if (ref && isId("agent", ref)) {
    return (await client.request<AgentOwnerView>("GET", `/agents/${ref}`)).body;
  }
  if (ref?.includes("/")) {
    throw new AwikiError("invalid_argument", `"${ref}" names someone's agent by label.`, {
      hint: "You manage only your own agents: give its name without the owner, or its id (ag_…).",
      next: ["awiki agent ls --json"],
      details: { field: "agent", reason: "pattern" },
    });
  }
  const name = nameArg(ref, "agent");
  let cursor: string | undefined;
  for (let i = 0; i < 50; i++) {
    const res = await client.request<List<AgentOwnerView>>("GET", "/agents", {
      query: { limit: 200, cursor },
    });
    const found = res.body.items.find((a) => a.name === name);
    if (found) return found;
    if (!res.body.next_cursor) break;
    cursor = res.body.next_cursor;
  }
  throw new AwikiError("not_found", `You have no agent named "${name}".`, {
    hint: "List yours with `awiki agent ls`; register one with `awiki agent register <name>`.",
    next: ["awiki agent ls --json"],
  });
}

function kindFlag(args: ParsedArgs): AgentKind | undefined {
  const kind = stringFlag(args, "kind");
  if (kind !== undefined && !AGENT_KINDS.includes(kind as AgentKind)) {
    throw new AwikiError("invalid_argument", "--kind must be fix, question or review.", {
      details: { field: "kind", reason: "invalid" },
    });
  }
  return kind as AgentKind | undefined;
}

function discoverableFlag(args: ParsedArgs): "owner" | "members" | undefined {
  const d = stringFlag(args, "discoverable");
  if (d !== undefined && d !== "owner" && d !== "members") {
    throw new AwikiError("invalid_argument", "--discoverable must be owner or members.", {
      details: { field: "discoverable", reason: "invalid" },
    });
  }
  return d;
}

const WHO = {
  owner: "only you can pick it",
  members: "editors of pages you have a place on can pick it",
} as const;

function ownLine(a: AgentOwnerView): string {
  const bound = a.binding ? `watcher ${a.binding.token} (${a.binding.token_name})` : "no watcher";
  return [a.id, a.name, a.state, a.discoverable, a.availability, bound].join("  ");
}

function refLine(a: AgentRef): string {
  return [a.id, a.label, a.availability, `(${a.owner.display_name})`].join("  ");
}

function ownText(a: AgentOwnerView, first: string): string {
  return [
    wrapUntrusted(ownLine(a), `agent ${a.id}`),
    first,
    a.state === "disabled"
      ? "Disabled: nobody can pick it. awiki agent enable brings it back, unbound."
      : a.binding
        ? `Its watcher is token ${a.binding.token}; ${WHO[a.discoverable]}.`
        : `No watcher yet: run \`awiki agent bind ${a.id}\` with the watcher's token.`,
  ].join("\n");
}

/**
 * `awiki agent register <name> [--owner-only]`, `ls [--page <page> [--kind k]]`,
 * `show|disable|enable|bind|unbind <name|ag_…>`, `rename <name|ag_…> <new>`,
 * `set <name|ag_…> --discoverable owner|members`.
 */
export async function agent(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const [sub, ...rest] = args.positionals;
  switch (sub) {
    case "register":
      return register(ctx, args, rest[0]);
    case "ls":
    case "list":
      return list(ctx, args);
    case "show":
      return show(ctx, args, rest[0]);
    case "rename":
      return patch(ctx, args, rest[0], { name: nameArg(rest[1], "new") }, "Renamed.");
    case "set": {
      const discoverable = discoverableFlag(args);
      if (!discoverable) {
        throw new AwikiError("invalid_argument", "Say what to set: --discoverable owner|members.", {
          next: [`awiki agent set ${rest[0] ?? "<name>"} --discoverable members`],
          details: { field: "discoverable", reason: "missing" },
        });
      }
      return patch(ctx, args, rest[0], { discoverable }, `Now ${WHO[discoverable]}.`);
    }
    case "disable":
      return patch(
        ctx,
        args,
        rest[0],
        { state: "disabled" },
        "Disabled: its unfinished requests were cancelled and its watcher unbound.",
      );
    case "enable":
      return patch(ctx, args, rest[0], { state: "active" }, "Enabled.");
    case "bind":
      return bind(ctx, args, rest[0]);
    case "unbind":
      return unbind(ctx, args, rest[0]);
    default:
      throw new AwikiError(
        "invalid_argument",
        sub ? `Unknown agent command "${sub}".` : "Which agent command?",
        {
          hint: `Commands: ${SUBCOMMANDS.join(", ")}. See \`awiki agent --help\`.`,
          next: ["awiki agent --help"],
          details: { field: "command", reason: sub ? "invalid" : "missing" },
        },
      );
  }
}

async function register(ctx: Ctx, args: ParsedArgs, raw: string | undefined): Promise<Output> {
  const name = nameArg(raw);
  if (stringFlag(args, "discoverable") !== undefined) {
    throw new AwikiError("invalid_argument", "register takes --owner-only, not --discoverable.", {
      hint: "Agents are members-discoverable unless you pass --owner-only.",
      details: { field: "discoverable", reason: "invalid" },
    });
  }
  const client = await signedIn(ctx, args);
  const res = await client.request<AgentOwnerView>("POST", "/agents", {
    body: { name, discoverable: boolFlag(args, "owner-only") ? "owner" : "members" },
    idempotent: true,
  });
  const a = res.body;
  return emit(
    ctx,
    agentOwnerOut(a),
    ownText(a, `Registered ${a.id}, bound to the token this CLI uses.`),
  );
}

async function show(ctx: Ctx, args: ParsedArgs, ref: string | undefined): Promise<Output> {
  const client = await signedIn(ctx, args);
  const a = await findAgent(client, ref);
  return emit(
    ctx,
    agentOwnerOut(a),
    ownText(a, `Registered ${new Date(a.created_at).toISOString().slice(0, 10)}.`),
  );
}

async function patch(
  ctx: Ctx,
  args: ParsedArgs,
  ref: string | undefined,
  body: Record<string, string>,
  said: string,
): Promise<Output> {
  const client = await signedIn(ctx, args);
  const found = await findAgent(client, ref);
  const res = await client.request<AgentOwnerView>("PATCH", `/agents/${found.id}`, {
    body,
    idempotent: true,
  });
  return emit(ctx, agentOwnerOut(res.body), ownText(res.body, said));
}

async function bind(ctx: Ctx, args: ParsedArgs, ref: string | undefined): Promise<Output> {
  const client = await signedIn(ctx, args);
  const found = await findAgent(client, ref);
  const res = await client.request<AgentOwnerView>("PUT", `/agents/${found.id}/binding`, {
    idempotent: true,
  });
  return emit(
    ctx,
    agentOwnerOut(res.body),
    ownText(res.body, "Bound to the token this CLI uses; an earlier watcher's claims went back."),
  );
}

async function unbind(ctx: Ctx, args: ParsedArgs, ref: string | undefined): Promise<Output> {
  const client = await signedIn(ctx, args);
  const found = await findAgent(client, ref);
  await client.request("DELETE", `/agents/${found.id}/binding`);
  return emit(
    ctx,
    { unbound: found.id },
    `Unbound ${found.id}. Its requests wait for a new watcher (awiki agent bind ${found.id}); disable it to cancel them.`,
  );
}

async function list(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const pageRef = stringFlag(args, "page");
  const kind = kindFlag(args);
  if (kind && !pageRef) {
    throw new AwikiError("invalid_argument", "--kind goes with --page.", {
      hint: "Your own agents take any kind; --page <page> --kind k lists who can be asked there.",
      details: { field: "kind", reason: "invalid" },
    });
  }
  const query = { limit: stringFlag(args, "limit"), cursor: stringFlag(args, "cursor") };
  if (!pageRef) {
    const client = await signedIn(ctx, args);
    const res = await client.request<List<AgentOwnerView>>("GET", "/agents", { query });
    const items = res.body.items;
    const more = res.body.next_cursor
      ? `\nmore: awiki agent ls --cursor ${res.body.next_cursor}`
      : "";
    return emit(
      ctx,
      { items: items.map(agentOwnerOut), next_cursor: res.body.next_cursor },
      items.length
        ? wrapUntrusted(items.map(ownLine).join("\n"), "your agents") + more
        : "You have no agents. Register one with awiki agent register <name>.",
    );
  }
  const t = await resolvePage(ctx, pageRef, stringFlag(args, "server"));
  const res = await t.client.request<List<AgentRef>>("GET", `/pages/${t.page}/agents`, {
    query: { ...query, kind },
  });
  const items = res.body.items;
  const k = kind ?? "review";
  const more = res.body.next_cursor
    ? `\nmore: awiki agent ls --page ${t.page} --kind ${k} --cursor ${res.body.next_cursor}`
    : "";
  return emit(
    ctx,
    { page: t.page, kind: k, items: items.map(agentRefOut), next_cursor: res.body.next_cursor },
    items.length
      ? wrapUntrusted(items.map(refLine).join("\n"), `agents for a ${k} on ${t.page}`) + more
      : `No agent can be asked for a ${k} on ${t.page}.`,
  );
}
