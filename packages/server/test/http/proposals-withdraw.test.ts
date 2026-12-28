import { newId } from "@awiki/core";
import {
  createQueryId,
  type KyselyPlugin,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  type QueryResult,
  type RootOperationNode,
  type UnknownRow,
} from "kysely";
import { describe, expect, it } from "vitest";
import { withdrawProposal } from "../../src/proposals/write.js";
import type { Writer } from "../../src/publish.js";
import { transaction } from "../../src/store/tx.js";
import { ENGINES } from "../store/harness.js";
import { useProposals } from "./proposals-helpers.js";
import type { SharingPerson } from "./sharing-helpers.js";

// D55, "What is left: timing": a withdrawal answered 204 does the same work
// whatever the id names, so its latency can't tell whether a proposal exists.
// This records the statements each path runs and compares them.

class Recorder implements KyselyPlugin {
  nodes: RootOperationNode[] = [];
  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    this.nodes.push(args.node);
    return args.node;
  }
  async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return args.result;
  }
}

for (const engine of ENGINES) {
  describe(`withdrawing a merge proposal runs the same statements on every path on ${engine.name}`, () => {
    const fx = useProposals(engine);
    const { a, ok, person, proposed, reject, proposalRow } = fx;

    const writer = (p: SharingPerson): Writer => ({
      actor: { kind: "user", userId: p.id, role: "member", token: null, unlocked: [] },
      tokenId: null,
      via: "api",
    });

    /** The SQL (parameters left out) `who` withdrawing `id` runs, and its answer. */
    async function statements(who: SharingPerson, id: string) {
      const rec = new Recorder();
      const db = a.db();
      const out = await transaction(db, (ctx) =>
        withdrawProposal({ ...ctx, q: ctx.q.withPlugin(rec) }, writer(who), id, {}),
      );
      const sql = rec.nodes.map(
        (n) => db.kysely.getExecutor().compileQuery(n, createQueryId()).sql,
      );
      return { status: out.answer.status, sql };
    }

    it("looks up, loads two pages' access and runs one conditional update, for any id", async () => {
      const outsider = await person();
      const open = await proposed();
      const decided = await proposed();
      ok(await reject(decided.alice, decided.mp, { head: decided.head.id }));
      // Bob loses the target: he no longer sees either proposal, but manages both forks.
      for (const p of [open, decided])
        ok(await p.alice.as("DELETE", `/api/v1/pages/${p.target}/grants/${p.bob.handle}`), 204);

      const paths = [
        await statements(outsider, newId("merge_proposal")), // never used
        await statements(outsider, "mp_nope"), // malformed
        await statements(outsider, "not even an id"),
        await statements(outsider, open.mp), // exists, open
        await statements(outsider, decided.mp), // exists, rejected
        await statements(decided.bob, decided.mp), // the fork's manager, not open
        await statements(open.bob, newId("merge_proposal")),
      ];
      for (const p of paths) {
        expect(p.status).toBe(204);
        expect(p.sql).toEqual(paths[0]?.sql);
      }
      const [select, access, update] = paths[0]?.sql ?? [];
      expect(paths[0]?.sql).toHaveLength(3);
      expect(select).toMatch(/^select .* from "?(\w+"?\.)?"?merge_proposals"? where "?id"? = /i);
      expect(access).toMatch(/"?pages"?\."?id"? in \([$?]\d*, [$?]\d*\)/i);
      expect(update).toMatch(/^update "?(\w+"?\.)?"?merge_proposals"?/i);
      // Its WHERE ends with the bound constant (`<withdraws> = 1`), so the
      // statement is the same whether or not it withdraws.
      expect(update).toMatch(/ where "id" = [$?]\d* and "state" = [$?]\d* and [$?]\d* = 1$/);
      // No row lock before the update: only a call that withdraws can wait on one.
      for (const s of [select, access]) expect(s).not.toMatch(/for update/i);

      // The one call that withdraws runs the same three, then writes its event.
      const withdrawing = await statements(open.bob, open.mp);
      expect(withdrawing.status).toBe(204);
      expect(withdrawing.sql.slice(0, 3)).toEqual(paths[0]?.sql);
      expect((await proposalRow(open.mp))?.state).toBe("withdrawn");
      expect((await proposalRow(decided.mp))?.state).toBe("rejected");
    });
  });
}
