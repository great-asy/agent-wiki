import { describe, expect, it } from "vitest";
import { makeUser } from "../store/fixtures.js";
import { ENGINES } from "../store/harness.js";
import { ORIGIN, useApp } from "./app.js";

type Item = { page: { id: string }; score: number; reasons: { type: string; detail: string }[] };

for (const engine of ENGINES) {
  describe(`related pages on ${engine.name}`, () => {
    const t = useApp(engine);

    async function person() {
      const u = await t.user();
      const cookie = await t.signIn(u.handle);
      const send = (method: string, path: string, body?: unknown) =>
        t.call(method, `/api/v1${path}`, { cookie, origin: ORIGIN, body });
      return {
        ...u,
        send,
        async publish(title: string, content: string, o: Record<string, unknown> = {}) {
          const body = { title, content, kind: "md", visibility: "internal", ...o };
          const res = await send("POST", "/pages", body);
          if (res.status !== 201) throw new Error(res.text);
          t.clock.advance(1000);
          return res.json.page.id as string;
        },
        async related(id: string, limit = 10): Promise<Item[]> {
          await t.indexed();
          const res = await send("GET", `/pages/${id}/related?limit=${limit}`);
          if (res.status !== 200) throw new Error(res.text);
          return res.json.items;
        },
      };
    }
    const types = (i?: Item) => i?.reasons.map((r) => r.type);

    const dayMs = 86_400_000;
    const coRead = { type: "co_read", detail: "read together within 7 days" };

    async function record(page: string, daysAgo: number, users: string[]) {
      const day = Math.floor(t.clock.now() / dayMs) - daysAgo;
      const rows = users.map((user_id) => ({
        page_id: page,
        day,
        user_id,
        reads: 1,
        last_at: day * dayMs,
      }));
      await t.db().kysely.insertInto("page_readers").values(rows).execute();
    }

    async function readers(n: number) {
      const ids: string[] = [];
      for (let i = 0; i < n; i++) ids.push((await makeUser(t.db(), t.clock)).user.id);
      return ids;
    }

    it("counts distinct people in either order and gives everyone the same fixed reason", async () => {
      const owner = await person();
      const other = await person();
      const a = await owner.publish("Cedar", "alpha");
      const b = await other.publish("Oak", "delta");
      const five = await readers(5);
      await record(a, 10, five);
      await record(a, 9, five);
      await record(b, 4, five);
      await record(b, 15, five);
      await record(a, 10, [owner.user.id]);
      await record(b, 3, [owner.user.id]); // Seven days apart is an eight-day window.
      expect(await owner.related(a)).toEqual([]);
      expect(await other.related(b)).toEqual([]);

      await record(b, 16, [owner.user.id]);
      const first = await owner.related(a);
      expect(first).toMatchObject([{ page: { id: b }, reasons: [coRead] }]);
      expect((await other.related(a))[0]?.reasons).toEqual([coRead]);
      expect(await other.related(b)).toMatchObject([{ page: { id: a }, reasons: [coRead] }]);
      const more = await readers(2);
      await record(a, 3, more);
      await record(b, 3, more);
      expect(await owner.related(a)).toEqual(first);
    });

    it("uses only the last 30 finished UTC days even when cleanup is behind", async () => {
      const owner = await person();
      const a = await owner.publish("Lime", "epsilon");
      const b = await owner.publish("Elm", "zeta");
      const six = await readers(6);
      await record(a, 31, six);
      await record(b, 30, six);
      await record(a, 1, six);
      await record(b, 0, six);
      expect(await owner.related(a)).toEqual([]);
      expect(await owner.related(b)).toEqual([]);
      await record(a, 30, six);
      expect((await owner.related(a))[0]?.reasons).toContainEqual(coRead);
      t.clock.advance(dayMs);
      expect((await owner.related(a))[0]?.reasons).toContainEqual(coRead);
      t.clock.advance(29 * dayMs);
      expect(await owner.related(a)).toEqual([]);
    });

    it("drops inaccessible co-reads before ranking and limiting, including after a revoke", async () => {
      const owner = await person();
      const viewer = await person();
      const a = await owner.publish("Pear", "theta");
      const b = await owner.publish("Pine", "iota");
      const c = await owner.publish("Private", `see /p/${a}`, { visibility: "private" });
      const six = await readers(6);
      await record(a, 8, six);
      await record(b, 2, six);
      const before = await viewer.related(a, 1);
      expect(before).toMatchObject([
        { page: { id: b }, reasons: [coRead, { type: "owner" }, { type: "space" }] },
      ]);
      await record(c, 8, six);
      expect(await viewer.related(a, 1)).toEqual(before);
      const grant = `/pages/${c}/grants/${viewer.handle}`;
      expect((await owner.send("PUT", grant, { scope: "read" })).status).toBe(200);
      const top = await viewer.related(a, 1);
      expect(top[0]?.page.id).toBe(c);
      expect(top[0]?.reasons).toContainEqual(coRead);
      expect((await owner.send("DELETE", grant)).status).toBe(204);
      expect(await viewer.related(a)).toEqual(before);
      expect((await viewer.send("GET", `/pages/${c}/related`)).status).toBe(404);
    });

    it("follows links between pages, both ways, and shared outside links", async () => {
      const a = await person();
      const issue = { rel: "issue", url: "https://x.example/1" };
      const target = await a.publish("Target", "one", { links: [issue] });
      const byId = await a.publish("By id", `see [it](http://localhost:7420/p/${target})`);
      const slug = (await a.send("GET", `/pages/${target}`)).json.page.address;
      const byAddress = await a.publish("By address", `see [it](${slug})`);
      const twin = await a.publish("Twin", "two", { links: [{ ...issue, rel: "task" }] });
      await a.publish("Nothing in common", "three");
      const items = await a.related(target);
      expect(items.map((i) => i.page.id).sort()).toEqual([byId, byAddress, twin].sort());
      expect(types(items.find((i) => i.page.id === byAddress))).toEqual([
        "linked_from",
        "owner",
        "space",
      ]);
      expect(items.find((i) => i.page.id === twin)?.reasons[0]).toEqual({
        type: "shared_link",
        detail: "https://x.example/1",
      });
      expect((await a.related(byId))[0]?.reasons[0]).toEqual({
        type: "links_to",
        detail: "Target",
      });
    });

    it("compares uncommon words, Chinese ones too", async () => {
      const a = await person();
      for (let i = 0; i < 6; i++) await a.publish(`Noise ${i}`, `the weekly notes number ${i}`);
      const one = await a.publish("缓存击穿复盘", "缓存 击穿 热点 redis singleflight 的复盘");
      const two = await a.publish("Redis 热点治理", "热点 缓存 用 redis 和 singleflight 限流");
      const items = await a.related(one);
      expect(items.map((i) => i.page.id)).toEqual([two]);
      expect(items[0]?.reasons[0]?.type).toBe("terms");
      expect(items[0]?.reasons[0]?.detail).toContain("singleflight");
    });

    it("counts a shared folder only for people who can see it", async () => {
      const a = await person();
      const b = await person();
      const folder = (await a.send("POST", `/spaces/${a.handle}/folders`, { name: "Secret plan" }))
        .json.id;
      const one = await a.publish("F1", "x", { folder });
      const two = await a.publish("F2", "y", { folder });
      expect((await a.related(one))[0]).toMatchObject({
        page: { id: two },
        reasons: [{ type: "folder", detail: "Secret plan" }, { type: "owner" }, { type: "space" }],
      });
      expect(await b.related(one)).toEqual([]);
    });

    it("filters before limiting and restores the same ranking after revocation without read data", async () => {
      const owner = await person();
      const viewer = await person();
      const links = [{ rel: "issue", url: "https://x.example/no-reads" }];
      const source = await owner.publish("Source", "alpha", { links });
      const visible = await owner.publish("Visible", "beta", { links });
      const before = await viewer.related(source, 1);
      expect(before.map((item) => item.page.id)).toEqual([visible]);

      // The private page has both a shared link and a direct reference to the source.
      const hidden = await owner.publish("Private candidate", `see /p/${source}`, {
        visibility: "private",
        links,
      });
      expect(await viewer.related(source, 1)).toEqual(before);
      const grant = `/pages/${hidden}/grants/${viewer.handle}`;
      expect((await owner.send("PUT", grant, { scope: "read" })).status).toBe(200);
      const granted = await viewer.related(source, 1);
      expect(granted.map((item) => item.page.id)).toEqual([hidden]);
      expect(granted[0]?.score).toBeGreaterThan(before[0]?.score ?? 0);
      expect((await owner.send("DELETE", grant)).status).toBe(204);
      expect(await viewer.related(source, 1)).toEqual(before);
    });

    it("leaves out pages the caller can't read, and hides the page itself from others", async () => {
      const a = await person();
      const b = await person();
      const words = "axolotl habitat salinity thermocline sampling";
      const open = await a.publish("Open", words);
      const secret = await a.publish("Secret", `${words} /p/${open}`, { visibility: "private" });
      expect((await a.related(open)).map((i) => i.page.id)).toEqual([secret]);
      expect(await b.related(open)).toEqual([]);
      expect((await b.send("GET", `/pages/${secret}/related`)).status).toBe(404);
      expect((await a.send("GET", `/pages/${open}/related?limit=99`)).status).toBe(400);
    });
  });
}
