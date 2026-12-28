import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import type { Engine } from "../store/harness.js";
import { SHARING_CONFIG, type SharingPerson, useSharing } from "./sharing-helpers.js";

/** People, pages and counts for the fork tests (#231, §7.10, D55). */

// A stand-in for the reader build, so `/p/:id` serves its shell page.
const SHELL = mkdtempSync(join(tmpdir(), "awiki-fork-shell-"));
mkdirSync(join(SHELL, ".vite"));
writeFileSync(
  join(SHELL, ".vite", "manifest.json"),
  JSON.stringify({ "src/shell/main.tsx": { file: "assets/main.js", isEntry: true } }),
);

export const shellInput = (html: string) => {
  const m = /<script type="application\/json" id="awiki-shell">([^<]*)<\/script>/.exec(html);
  if (!m) throw new Error("no shell input");
  return JSON.parse(m[1] as string);
};

export function useForks(engine: Engine) {
  const s = useSharing(engine, { ...SHARING_CONFIG, shellDir: SHELL });
  const { a } = s;
  const db = () => a.db().kysely;

  type Res = Awaited<ReturnType<SharingPerson["as"]>>;
  const ok = (res: Res, status = 200) => {
    expect(res.status, res.text).toBe(status);
    return res.json;
  };

  async function publish(p: SharingPerson, content: string, o: Record<string, unknown> = {}) {
    return ok(await p.as("POST", "/api/v1/pages", { content, ...o }), 201) as {
      page: { id: string; address: string };
      version: { id: string; number: number; sha256: string };
    };
  }
  async function publishAgain(p: SharingPerson, page: string, content: string, o = {}) {
    const live = ok(await p.as("GET", `/api/v1/pages/${page}`)).page.live.id;
    return ok(
      await p.as("POST", `/api/v1/pages/${page}/versions`, { content, base_version: live, ...o }),
      201,
    );
  }
  const grant = async (p: SharingPerson, page: string, to: SharingPerson, scope = "read") =>
    ok(await p.as("PUT", `/api/v1/pages/${page}/grants/${to.handle}`, { scope }));
  const fork = (p: SharingPerson, page: string, body?: unknown, headers?: Record<string, string>) =>
    p.as("POST", `/api/v1/pages/${page}/forks`, body, headers);
  const getPage = async (p: SharingPerson | null, page: string) =>
    p ? p.as("GET", `/api/v1/pages/${page}`) : a.call("GET", `/api/v1/pages/${page}`);
  const count = async (table: "pages" | "page_forks", col: string, v: string) =>
    Number(
      (
        await db()
          .selectFrom(table)
          .select((eb) => eb.fn.countAll().as("n"))
          .where(col as never, "=", v as never)
          .executeTakeFirstOrThrow()
      ).n,
    );
  const owned = (p: SharingPerson) => count("pages", "owner_id", p.id);
  const forksOf = (source: string) => count("page_forks", "source_page_id", source);

  return { ...s, db, ok, publish, publishAgain, grant, fork, getPage, count, owned, forksOf };
}
