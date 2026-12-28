/**
 * Merge proposal routes (§7.10, D55, api/openapi.yaml › forks): propose, list,
 * show, move the head, accept, reject and withdraw; the head's comparison,
 * content and assets are `proposals-head.ts`. Who may do what is
 * `core/permissions-forks.ts`; the work is in `../proposals/`.
 */
import {
  type Actor,
  API_PREFIX,
  AwikiError,
  accessLevel,
  canSeeForkSource,
  isId,
  MERGE_PROPOSAL_CLOSED_NOTE_MAX,
  MERGE_PROPOSAL_NOTE_MAX,
  MERGE_PROPOSAL_STATES,
  type MergeProposalState,
  proposalViewDenial,
  readDenial,
  type VersionRef,
} from "@awiki/core";
import type { Context, Hono } from "hono";
import type { MergeProposalsTable } from "../db/schema.js";
import { requireUser } from "../http/auth.js";
import { encodeCursor, pageQuery } from "../http/body.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { idempotentWrite } from "../http/idempotent.js";
import { pageJson, versionJson } from "../http/page-json.js";
import { denialError, notFound, parseVersionSelector } from "../http/pages.js";
import { parseProvenance, writerOf } from "../http/publish-body.js";
import { acceptProposal, prepareAccept } from "../proposals/accept.js";
import { onlyFields, optionalText, versionIdField } from "../proposals/errors.js";
import {
  type LoadedProposal,
  proposalJson,
  stateConflict,
  viewProposal,
} from "../proposals/load.js";
import {
  createProposal,
  rejectProposal,
  updateProposal,
  withdrawProposal,
} from "../proposals/write.js";
import type { Ctx } from "../store/context.js";
import { loadPageAccess, pageAccessMap } from "../store/pages.js";
import { readCtx } from "../store/tx.js";
import { MAX_REQUEST_BYTES, rawJson } from "./pages.js";
import { proposalHeadRoutes } from "./proposals-head.js";

/** A JSON object body that may be left out (`{}` then). */
async function optionalBody(
  c: Context<AppEnv>,
): Promise<{ raw: string; body: Record<string, unknown> }> {
  const length = Number(c.req.header("Content-Length") ?? "0");
  const empty = length <= MAX_REQUEST_BYTES && (await c.req.text()).trim() === "";
  return empty ? { raw: "", body: {} } : rawJson(c);
}

function headSelector(value: unknown): VersionRef | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new AwikiError("invalid_argument", "`head` must be a version like `3`, `v3` or `v_…`.", {
      details: { field: "head", reason: "pattern" },
    });
  }
  return parseVersionSelector(value, "head");
}

const note = (v: unknown) => optionalText(v, "note", MERGE_PROPOSAL_NOTE_MAX);
const closedNote = (v: unknown, field = "note") =>
  optionalText(v, field, MERGE_PROPOSAL_CLOSED_NOTE_MAX);

interface ListCursor {
  t: number;
  i: string;
}

export function proposalRoutes(app: Hono<AppEnv>, deps: AppDeps): void {
  const P = API_PREFIX;
  const read = () => readCtx(deps.db, deps.clock);

  /** One proposal as its caller may see it, for every route that answers with one. */
  const json = (ctx: Ctx, actor: Actor, loaded: LoadedProposal) => proposalJson(ctx, actor, loaded);

  // Lists ------------------------------------------------------------------------

  app.get(`${P}/pages/:page_id/merge-proposals`, async (c) => {
    const ctx = read();
    const { actor } = c.get("auth");
    const pageId = c.req.param("page_id");
    const as = c.req.query("as") ?? "target";
    if (as !== "target" && as !== "fork") {
      throw new AwikiError("invalid_argument", "`as` must be target or fork.", {
        details: { field: "as", reason: "invalid" },
      });
    }
    const state = c.req.query("state");
    if (state !== undefined && !(MERGE_PROPOSAL_STATES as readonly string[]).includes(state)) {
      throw new AwikiError(
        "invalid_argument",
        `\`state\` must be one of ${MERGE_PROPOSAL_STATES.join(", ")}.`,
        {
          details: { field: "state", reason: "invalid" },
        },
      );
    }
    const { limit, cursor } = pageQuery<ListCursor>(c);
    const loaded = isId("page", pageId) ? await loadPageAccess(ctx, actor, pageId) : null;
    if (!loaded) throw notFound(pageId);
    const denial = readDenial(actor, loaded.access);
    if (denial) throw denialError(denial, loaded.page);
    const level = accessLevel(actor, loaded.access);
    const need = as === "target" ? level === "edit" || level === "manage" : level === "manage";
    if (!need) {
      throw new AwikiError(
        "forbidden",
        `You can't list the merge proposals ${as === "target" ? "to" : "from"} ${pageId}.`,
        {
          hint:
            as === "target"
              ? "Proposals to a page are shown to its editors."
              : "Proposals from a fork are shown to its managers.",
          details: { need: as === "target" ? "edit" : "manage" },
        },
      );
    }
    if (as === "fork") {
      const lineage = await ctx.q
        .selectFrom("page_forks")
        .select("source_page_id")
        .where("page_id", "=", pageId)
        .executeTakeFirst();
      const source = lineage ? await loadPageAccess(ctx, actor, lineage.source_page_id) : null;
      // Exactly as for a page that isn't a fork.
      if (!canSeeForkSource(actor, source?.access ?? null))
        return c.json({ items: [], next_cursor: null });
    }
    const items: unknown[] = [];
    let last: ListCursor | undefined = cursor;
    let included: ListCursor | undefined;
    // Filtered by `proposalViewDenial` before the page is cut (hard rule 6).
    for (;;) {
      let q = ctx.q
        .selectFrom("merge_proposals")
        .selectAll()
        .where(as === "target" ? "target_page_id" : "fork_page_id", "=", pageId);
      if (state) q = q.where("state", "=", state as MergeProposalState);
      if (last) {
        const l = last;
        q = q.where((eb) =>
          eb.or([
            eb("created_at", "<", l.t),
            eb.and([eb("created_at", "=", l.t), eb("id", "<", l.i)]),
          ]),
        );
      }
      const rows: MergeProposalsTable[] = await q
        .orderBy("created_at", "desc")
        .orderBy("id", "desc")
        .limit(limit + 1)
        .execute();
      const access = await pageAccessMap(
        ctx,
        actor,
        rows.flatMap((r) => [r.target_page_id, r.fork_page_id]),
      );
      for (const row of rows) {
        const target = access.get(row.target_page_id);
        const fork = access.get(row.fork_page_id) ?? null;
        last = { t: row.created_at, i: row.id };
        if (!target || proposalViewDenial(actor, target, fork) !== null) continue;
        if (items.length === limit) return c.json({ items, next_cursor: encodeCursor(included) });
        const t = { page: await pageRow(ctx, row.target_page_id), access: target };
        const f = fork ? { page: await pageRow(ctx, row.fork_page_id), access: fork } : null;
        items.push(await json(ctx, actor, { row, target: t, fork: f }));
        included = last;
      }
      if (rows.length <= limit) return c.json({ items, next_cursor: null });
    }
  });

  // Propose ----------------------------------------------------------------------

  app.post(`${P}/pages/:page_id/merge-proposals`, async (c) => {
    const auth = requireUser(c);
    const forkId = c.req.param("page_id");
    const { raw, body } = await optionalBody(c);
    onlyFields(body, ["head", "note"]);
    const head = headSelector(body.head);
    const input = { ...(head ? { head } : {}), ...optional("note", note(body.note)) };
    const writer = writerOf(auth, {});
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: `POST /pages/${forkId}/merge-proposals`, rawBody: raw },
      async (tx) => {
        if (!isId("page", forkId)) throw notFound(forkId);
        const row = await createProposal(tx, writer, forkId, input);
        const loaded = await viewProposal(tx, auth.actor, row.id);
        return { status: 201, body: await json(tx, auth.actor, loaded) };
      },
    );
  });

  // One proposal -----------------------------------------------------------------

  app.get(`${P}/merge-proposals/:id`, async (c) => {
    const ctx = read();
    const { actor } = c.get("auth");
    const loaded = await viewProposal(ctx, actor, c.req.param("id"));
    return c.json(await json(ctx, actor, loaded));
  });

  app.patch(`${P}/merge-proposals/:id`, async (c) => {
    const auth = requireUser(c);
    const id = c.req.param("id");
    const { raw, body } = await rawJson(c);
    onlyFields(body, ["head", "note"]);
    const head = headSelector(body.head);
    const n = note(body.note);
    if (head === undefined && n === undefined) {
      throw new AwikiError("invalid_argument", "Send `head`, `note` or both.", {
        details: { field: "body", reason: "missing" },
      });
    }
    const writer = writerOf(auth, {});
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: `PATCH /merge-proposals/${id}`, rawBody: raw },
      async (tx) => {
        const loaded = await updateProposal(tx, writer, id, {
          ...(head ? { head } : {}),
          ...optional("note", n),
        });
        return { status: 200, body: await json(tx, auth.actor, loaded) };
      },
    );
  });

  // The head, while open: compare, content, assets.
  proposalHeadRoutes(app, deps);

  // Decide -------------------------------------------------------------------------

  app.post(`${P}/merge-proposals/:id/accept`, async (c) => {
    const auth = requireUser(c);
    const id = c.req.param("id");
    const { raw, body } = await rawJson(c);
    onlyFields(body, [
      "head",
      "base_version",
      "content",
      "title",
      "note",
      "closed_note",
      "provenance",
    ]);
    let content: string | undefined;
    if (body.content !== undefined && body.content !== null) {
      if (typeof body.content !== "string") {
        throw new AwikiError("invalid_argument", "`content` must be the resolved body, a string.", {
          details: { field: "content", reason: "invalid" },
        });
      }
      content = body.content;
    }
    const head = versionIdField(body.head, "head");
    const baseVersion = versionIdField(body.base_version, "base_version");
    let title: string | undefined;
    if (body.title !== undefined && body.title !== null) {
      const chars = typeof body.title === "string" ? Array.from(body.title).length : 0;
      if (typeof body.title !== "string" || chars < 1 || chars > 500) {
        throw new AwikiError("invalid_argument", "`title` must be a string of 1–500 characters.", {
          details: { field: "title", reason: "invalid" },
        });
      }
      title = body.title;
    }
    const versionNote = optionalText(body.note, "note", 200);
    const closed = closedNote(body.closed_note, "closed_note");
    const provenance = parseProvenance(body.provenance);
    const writer = writerOf(auth, provenance);
    const input = {
      head,
      baseVersion,
      provenance,
      ...optional("content", content),
      ...optional("title", title),
      ...optional("note", versionNote),
      ...optional("closedNote", closed),
    };
    // The body is stored before the transaction, as for a publish.
    const stored = await prepareAccept(read(), deps.blobs, writer, id, input);
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: `POST /merge-proposals/${id}/accept`, rawBody: raw },
      async (tx) => {
        const out = await acceptProposal(tx, deps.blobs, writer, id, input, stored);
        const access = out.loaded.target.access;
        return {
          status: out.unchanged ? 200 : 201,
          body: {
            proposal: await json(tx, auth.actor, out.loaded),
            page: await pageJson(tx, deps.config, auth.actor, out.page, access),
            version: await versionJson(tx, out.version, { actor: auth.actor, access }),
            unchanged: out.unchanged,
            ...(out.missingAssets.length > 0 ? { missing_assets: out.missingAssets } : {}),
          },
        };
      },
    );
  });

  app.post(`${P}/merge-proposals/:id/reject`, async (c) => {
    const auth = requireUser(c);
    const id = c.req.param("id");
    const { raw, body } = await rawJson(c);
    onlyFields(body, ["head", "note"]);
    const head = versionIdField(body.head, "head");
    const n = closedNote(body.note);
    const writer = writerOf(auth, {});
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: `POST /merge-proposals/${id}/reject`, rawBody: raw },
      async (tx) => {
        const loaded = await rejectProposal(tx, writer, id, { head, ...optional("note", n) });
        return { status: 200, body: await json(tx, auth.actor, loaded) };
      },
    );
  });

  app.post(`${P}/merge-proposals/:id/withdraw`, async (c) => {
    const auth = requireUser(c);
    const id = c.req.param("id");
    const { raw, body } = await optionalBody(c);
    onlyFields(body, ["note"]);
    const n = closedNote(body.note);
    const writer = writerOf(auth, {});
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: `POST /merge-proposals/${id}/withdraw`, rawBody: raw },
      async (tx) => {
        const { answer, row } = await withdrawProposal(tx, writer, id, optional("note", n));
        switch (answer.status) {
          // Only callers who see the proposal get here, so loading it in full says nothing more.
          case 200:
            return {
              status: 200,
              body: await json(tx, auth.actor, await viewProposal(tx, auth.actor, id)),
            };
          case 409:
            if (!row) throw new Error("withdraw: 409 without its proposal");
            throw await stateConflict(tx, row);
          case 403:
            throw withdrawForbidden(id, answer.denial);
          case 401:
            throw new AwikiError("unauthenticated", "Sign in first.", {
              details: { reason: "missing" },
            });
          default:
            // Nothing about the proposal is said, whatever the id names (D55).
            return { status: 204, body: null };
        }
      },
    );
  });
}

function withdrawForbidden(id: string, denial: { code: string; need?: string; reason?: string }) {
  if (denial.reason === "scope") {
    return new AwikiError("forbidden", `This token lacks the \`${denial.need}\` scope.`, {
      hint: `Create a token that includes ${denial.need} (\`awiki token create --scopes …\`), or sign in with \`awiki login <url>\`.`,
      details: { need: denial.need, reason: "scope" },
    });
  }
  return new AwikiError("forbidden", `Only managers of the fork can withdraw ${id}.`, {
    hint: "Reject it instead if you edit the target page.",
    details: { need: "manage" },
  });
}

const optional = <K extends string, V>(k: K, v: V | undefined) =>
  (v === undefined ? {} : { [k]: v }) as Partial<Record<K, V>>;

const pageRow = (ctx: Ctx, id: string) =>
  ctx.q.selectFrom("pages").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
