import type { Kysely, KyselyPlugin } from "kysely";
import { describe, expect, it } from "vitest";
import type { Database } from "../../src/db/schema.js";
import { ENGINES, uniq } from "../store/harness.js";
import { useForks } from "./forks-helpers.js";

// `forked_from` in lists (#231, D55): one lineage lookup per list, and the
// sources' access decided together, not a few queries per page.

/** Records every query's tree while `fn` runs against the app's database. */
async function queriesDuring(
  db: { kysely: Kysely<Database> },
  fn: () => Promise<unknown>,
): Promise<string[]> {
  const seen: string[] = [];
  const plugin: KyselyPlugin = {
    transformQuery: ({ node }) => {
      seen.push(JSON.stringify(node));
      return node;
    },
    transformResult: async ({ result }) => result,
  };
  const original = db.kysely;
  db.kysely = original.withPlugin(plugin);
  try {
    await fn();
  } finally {
    db.kysely = original;
  }
  return seen;
}

const touches = (table: string) => (q: string) => q.includes(`"name":"${table}"`);

for (const engine of ENGINES) {
  describe(`forks in lists on ${engine.name}`, () => {
    const fx = useForks(engine);
    const { a, person, ok, publish, grant, fork } = fx;

    it("looks lineage up once per list, whatever the number of forks", async () => {
      const alice = await person();
      const bob = await person();
      const sources = [];
      for (let i = 0; i < 4; i++) sources.push(await publish(alice, `<p>source ${i}</p>`));
      // Bob can read two sources; the other two he forked and then lost.
      const forks = [];
      for (const [i, s] of sources.entries()) {
        await grant(alice, s.page.id, bob);
        forks.push(ok(await fork(bob, s.page.id), 201));
        if (i >= 2) {
          ok(await alice.as("DELETE", `/api/v1/pages/${s.page.id}/grants/${bob.handle}`), 204);
        }
      }
      await publish(bob, "<p>not a fork</p>");

      let listed: { items: { id: string; forked_from: { page: { id: string } } | null }[] } = {
        items: [],
      };
      const queries = await queriesDuring(a.db() as never, async () => {
        listed = ok(await bob.as("GET", `/api/v1/pages?owner=${bob.handle}`));
      });
      expect(listed.items).toHaveLength(5);
      const from = new Map(listed.items.map((p) => [p.id, p.forked_from?.page.id ?? null]));
      for (const [i, f] of forks.entries()) {
        expect(from.get(f.page.id)).toBe(i < 2 ? (sources[i]?.page.id ?? "?") : null);
      }
      expect(queries.filter(touches("page_forks"))).toHaveLength(1);
      // The sources' access: one query for all four, not one each.
      const sourceAccess = queries.filter(
        (q) => touches("grants")(q) && sources.some((s) => q.includes(s.page.id)),
      );
      expect(sourceAccess).toHaveLength(1);
    });

    it("looks lineage up once per search group", async () => {
      const alice = await person();
      const bob = await person();
      const word = uniq("zebra").split("-")[0] as string;
      for (let i = 0; i < 3; i++) {
        const s = await publish(alice, `<h1>${word} ${i}</h1>`, { visibility: "internal" });
        ok(await fork(bob, s.page.id), 201);
      }
      await a.indexed();
      let found: { title: { items: { page: { forked_from: unknown } }[] } } = {
        title: { items: [] },
      };
      const queries = await queriesDuring(a.db() as never, async () => {
        found = ok(await bob.as("GET", `/api/v1/search?q=${word}`));
      });
      expect(found.title.items.length).toBeGreaterThanOrEqual(3);
      // Title, body (and semantic when on): one lineage query each at most.
      expect(queries.filter(touches("page_forks")).length).toBeLessThanOrEqual(3);
    });
  });
}
