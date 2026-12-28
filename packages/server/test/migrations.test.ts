import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Applies the migrations to a fresh SQLite database and, when
 * AWIKI_TEST_PG_URL is set (CI), to a fresh Postgres schema, then checks the
 * constraints the design relies on and that both engines agree on the shape.
 * The real runner lands with `awiki server`; this only proves the SQL.
 */

type Dialect = "sqlite" | "pg";
const DIR = join(import.meta.dirname, "..", "migrations");

function migrationFiles(dialect: Dialect): string[] {
  const files = readdirSync(DIR).filter((f) => f.endsWith(".sql"));
  const own = (f: string) => !/\.(sqlite|pg)\.sql$/.test(f) || f.endsWith(`.${dialect}.sql`);
  // Portable file before the dialect file of the same number.
  const rank = (f: string) => `${f.slice(0, 4)}-${/\.(sqlite|pg)\.sql$/.test(f) ? 1 : 0}-${f}`;
  return files.filter(own).sort((a, b) => rank(a).localeCompare(rank(b)));
}

describe("migration files", () => {
  const all = readdirSync(DIR).filter((f) => f.endsWith(".sql"));

  it("are named NNNN_name[.sqlite|.pg].sql", () => {
    for (const f of all) expect(f).toMatch(/^\d{4}_[a-z0-9_]+(\.sqlite|\.pg)?\.sql$/);
  });

  it("come in sqlite/pg pairs when dialect-specific", () => {
    for (const f of all.filter((f) => f.endsWith(".sqlite.sql"))) {
      expect(all).toContain(f.replace(/\.sqlite\.sql$/, ".pg.sql"));
    }
    for (const f of all.filter((f) => f.endsWith(".pg.sql"))) {
      expect(all).toContain(f.replace(/\.pg\.sql$/, ".sqlite.sql"));
    }
  });
});

/** Minimal portable fixtures: one user, their personal space, one page with v1. */
const T = 1_766_000_000_000; // ms timestamps must not fit in 32 bits
const TDAY = Math.floor(T / 86_400_000); // T's UTC day number (D54)
const SEED = [
  `INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('usr_alice0000000', 'alice', 'Alice', 'member', ${T})`,
  `INSERT INTO spaces (id, name, title, kind, owner_id, created_at) VALUES ('sp_alice00000000', 'alice', 'Alice', 'personal', 'usr_alice0000000', ${T})`,
  `INSERT INTO blobs (sha256, size, created_at) VALUES ('${"a".repeat(64)}', 5, ${T})`,
  // The §7.3 create transaction: page at live_number 0, then v1, then the live pointer.
  `INSERT INTO pages (id, space_id, slug, title, kind, owner_id, visibility, created_at, updated_at) VALUES ('pg_page00000000', 'sp_alice00000000', 'q4', 'Q4', 'html', 'usr_alice0000000', 'private', ${T}, ${T})`,
  `INSERT INTO versions (id, page_id, number, kind, title, body_sha256, body_size, author_id, created_at) VALUES ('v_v1v1v1v1v1v1', 'pg_page00000000', 1, 'html', 'Q4', '${"a".repeat(64)}', 5, 'usr_alice0000000', ${T})`,
  `UPDATE pages SET live_version_id = 'v_v1v1v1v1v1v1', live_number = 1 WHERE id = 'pg_page00000000'`,
  // A second page with its own v1, for cross-page checks.
  `INSERT INTO pages (id, space_id, slug, title, kind, owner_id, visibility, created_at, updated_at) VALUES ('pg_other0000000', 'sp_alice00000000', 'other', 'Other', 'html', 'usr_alice0000000', 'private', ${T}, ${T})`,
  `INSERT INTO versions (id, page_id, number, kind, title, body_sha256, body_size, author_id, created_at) VALUES ('v_o1o1o1o1o1o1', 'pg_other0000000', 1, 'html', 'Other', '${"a".repeat(64)}', 5, 'usr_alice0000000', ${T})`,
  // v2 based on v1 of the same page: accepted.
  `INSERT INTO versions (id, page_id, number, kind, title, body_sha256, body_size, author_id, base_version_id, created_at) VALUES ('v_v2v2v2v2v2v2', 'pg_page00000000', 2, 'html', 'Q4', '${"a".repeat(64)}', 5, 'usr_alice0000000', 'v_v1v1v1v1v1v1', ${T})`,
  `INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('usr_olivia', 'olivia', 'Olivia', 'member', ${T})`,
  `INSERT INTO oidc_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example', 'one', 'usr_olivia', ${T})`,
  // D55: pg_other is a fork of pg_page at v1, with one open and one accepted proposal back.
  // pg_third is a page that is nobody's source.
  `INSERT INTO pages (id, space_id, slug, title, kind, owner_id, visibility, created_at, updated_at) VALUES ('pg_third0000000', 'sp_alice00000000', 'third', 'Third', 'html', 'usr_alice0000000', 'private', ${T}, ${T})`,
  `INSERT INTO page_forks (page_id, source_page_id, source_version_id, created_by, created_at) VALUES ('pg_other0000000', 'pg_page00000000', 'v_v1v1v1v1v1v1', 'usr_alice0000000', ${T})`,
  `INSERT INTO merge_proposals (id, fork_page_id, target_page_id, head_version_id, state, proposed_by, created_at, updated_at) VALUES ('mp_open0000000', 'pg_other0000000', 'pg_page00000000', 'v_o1o1o1o1o1o1', 'open', 'usr_alice0000000', ${T}, ${T})`,
  `INSERT INTO merge_proposals (id, fork_page_id, target_page_id, head_version_id, state, proposed_by, closed_by, closed_at, result_version_id, created_at, updated_at) VALUES ('mp_done0000000', 'pg_other0000000', 'pg_page00000000', 'v_o1o1o1o1o1o1', 'accepted', 'usr_alice0000000', 'usr_alice0000000', ${T}, 'v_v2v2v2v2v2v2', ${T}, ${T})`,
  // D56: two threads on pg_page anchored on v1, a reply, an open suggestion and an accepted one.
  `INSERT INTO comments (id, page_id, thread_id, parent_id, author_id, body, anchor, anchor_version_id, state, created_at) VALUES ('cm_root0000001', 'pg_page00000000', 'cm_root0000001', NULL, 'usr_olivia', 'why', '{"type":"text","quote":{"exact":"Q4"}}', 'v_v1v1v1v1v1v1', 'open', ${T})`,
  `INSERT INTO comments (id, page_id, thread_id, parent_id, author_id, body, anchor, anchor_version_id, state, created_at) VALUES ('cm_root0000002', 'pg_page00000000', 'cm_root0000002', NULL, 'usr_olivia', '', '{"type":"text","quote":{"exact":"Q4"}}', 'v_v1v1v1v1v1v1', 'resolved', ${T})`,
  // A third root without a suggestion, so each rejected insert below fails for its own reason only.
  `INSERT INTO comments (id, page_id, thread_id, parent_id, author_id, body, anchor, anchor_version_id, state, created_at) VALUES ('cm_root0000003', 'pg_page00000000', 'cm_root0000003', NULL, 'usr_olivia', '', '{"type":"text","quote":{"exact":"Q4"}}', 'v_v1v1v1v1v1v1', 'open', ${T})`,
  `INSERT INTO comments (id, page_id, thread_id, parent_id, author_id, body, created_at) VALUES ('cm_reply000001', 'pg_page00000000', 'cm_root0000001', 'cm_root0000001', 'usr_alice0000000', 'ok', ${T})`,
  `INSERT INTO suggestions (id, page_id, thread_id, version_id, source_start, source_end, replacement, state, created_by, created_at, updated_at) VALUES ('sg_open0000000', 'pg_page00000000', 'cm_root0000001', 'v_v1v1v1v1v1v1', 0, 2, 'Q1', 'open', 'usr_olivia', ${T}, ${T})`,
  `INSERT INTO suggestions (id, page_id, thread_id, version_id, source_start, source_end, replacement, state, created_by, decided_by, decided_at, result_version_id, created_at, updated_at) VALUES ('sg_done0000000', 'pg_page00000000', 'cm_root0000002', 'v_v1v1v1v1v1v1', 0, 2, 'Q1', 'accepted', 'usr_olivia', 'usr_alice0000000', ${T}, 'v_v2v2v2v2v2v2', ${T}, ${T})`,
  // Allowed: withdrawn by deleting its root (replacement cleared), and accepted on a confirmed target.
  `INSERT INTO comments (id, page_id, thread_id, parent_id, author_id, body, anchor, anchor_version_id, state, created_at) VALUES ('cm_root0000004', 'pg_page00000000', 'cm_root0000004', NULL, 'usr_olivia', '', '{"type":"text","quote":{"exact":"Q4"}}', 'v_v1v1v1v1v1v1', 'resolved', ${T})`,
  `INSERT INTO suggestions (id, page_id, thread_id, version_id, source_start, source_end, replacement, state, created_by, decided_by, decided_at, created_at, updated_at) VALUES ('sg_gone0000000', 'pg_page00000000', 'cm_root0000004', 'v_v1v1v1v1v1v1', 0, 2, NULL, 'withdrawn', 'usr_olivia', 'usr_alice0000000', ${T}, ${T}, ${T})`,
  `INSERT INTO comments (id, page_id, thread_id, parent_id, author_id, body, anchor, anchor_version_id, state, created_at) VALUES ('cm_root0000005', 'pg_page00000000', 'cm_root0000005', NULL, 'usr_olivia', '', '{"type":"text","quote":{"exact":"Q4"}}', 'v_v1v1v1v1v1v1', 'resolved', ${T})`,
  `INSERT INTO suggestions (id, page_id, thread_id, version_id, source_start, source_end, replacement, state, created_by, decided_by, decided_at, result_version_id, target_version_id, target_start, target_end, target_text, created_at, updated_at) VALUES ('sg_moved000000', 'pg_page00000000', 'cm_root0000005', 'v_v1v1v1v1v1v1', 0, 2, 'Q1', 'accepted', 'usr_olivia', 'usr_alice0000000', ${T}, 'v_v2v2v2v2v2v2', 'v_v2v2v2v2v2v2', 3, 5, 'Q3', ${T}, ${T})`,
  // The limits count characters, not bytes: 2,000 two-byte characters fit.
  `UPDATE suggestions SET replacement = '${"é".repeat(2000)}' WHERE id = 'sg_open0000000'`,
  // An approved, unconsumed CLI login.
  `INSERT INTO cli_logins (poll_hash, code, requested_scopes, user_id, scopes, created_at, expires_at, approved_at) VALUES ('${"c".repeat(64)}', 'ABCD-EFGH', '["read","write"]', 'usr_alice0000000', '["read"]', ${T}, ${T + 600_000}, ${T})`,
];

/** Statements that must each be rejected by a constraint. */
const REJECTED: Record<string, string> = {
  "same OIDC identity on another account": `INSERT INTO oidc_identities VALUES ('https://id.example', 'one', 'usr_alice0000000', ${T})`,
  "second OIDC identity on the same account": `INSERT INTO oidc_identities VALUES ('https://other.example', 'one', 'usr_olivia', ${T})`,
  "expired OIDC login at creation": `INSERT INTO oidc_logins VALUES ('s','b','https://id.example','app','n','v','/',${T},${T})`,
  "image captions without a version": `INSERT INTO rendition_captions (version_id, provider, revision, entries, created_at) VALUES ('v_missing00000', 'p', 'r', '[]', ${T})`,
  "KB checkpoint expires before creation": `INSERT INTO kb_checkpoints (checkpoint_hash, user_id, credential_id, scope, manifest, created_at, expires_at) VALUES ('hash', 'usr_alice0000000', 'tk_example', 'alice', '{}', ${T}, ${T - 1})`,
  "webhook pending sequence behind the cursor": `INSERT INTO webhooks (id, creator_id, url, types, created_at, cursor_seq, pending_seq, next_attempt_at) VALUES ('wh_bad', 'usr_alice0000000', 'https://example.org', '[]', ${T}, 5, 4, ${T})`,
  "webhook lease without an expiry": `INSERT INTO webhooks (id, creator_id, url, types, created_at, cursor_seq, lease_id, next_attempt_at) VALUES ('wh_lease', 'usr_alice0000000', 'https://example.org', '[]', ${T}, 0, 'lease', ${T})`,
  "read record for a missing page (D54)": `INSERT INTO page_readers (page_id, day, user_id) VALUES ('pg_nopage0000000', ${TDAY}, 'usr_alice0000000')`,
  "read record for a missing user (D54)": `INSERT INTO page_readers (page_id, day, user_id) VALUES ('pg_page00000000', ${TDAY}, 'usr_nobody000000')`,
  "read record on a negative day (D54)": `INSERT INTO page_readers (page_id, day, user_id) VALUES ('pg_page00000000', -1, 'usr_alice0000000')`,
  // One read per person per page per UTC day: a second row for the same day is refused.
  "two read records for one person, page and day (D54)": `INSERT INTO page_readers (page_id, day, user_id) VALUES ('pg_page00000000', ${TDAY}, 'usr_alice0000000'), ('pg_page00000000', ${TDAY}, 'usr_alice0000000')`,
  "daily reads on a negative day (D54)": `INSERT INTO page_reads (page_id, day, readers) VALUES ('pg_page00000000', -1, 1)`,
  "daily reads with no reader (D54)": `INSERT INTO page_reads (page_id, day, readers) VALUES ('pg_page00000000', ${TDAY}, 0)`,
  "daily reads for a missing page (D54)": `INSERT INTO page_reads (page_id, day, readers) VALUES ('pg_nopage0000000', ${TDAY}, 1)`,
  "page forked from itself (D55)": `INSERT INTO page_forks (page_id, source_page_id, source_version_id, created_by, created_at) VALUES ('pg_page00000000', 'pg_page00000000', 'v_v1v1v1v1v1v1', 'usr_alice0000000', ${T})`,
  "fork base that isn't a version of the source (D55)": `INSERT INTO page_forks (page_id, source_page_id, source_version_id, created_by, created_at) VALUES ('pg_page00000000', 'pg_other0000000', 'v_v1v1v1v1v1v1', 'usr_alice0000000', ${T})`,
  "fork of a missing page (D55)": `INSERT INTO page_forks (page_id, source_page_id, source_version_id, created_by, created_at) VALUES ('pg_page00000000', 'pg_nopage0000000', 'v_v1v1v1v1v1v1', 'usr_alice0000000', ${T})`,
  "a second source for one fork (D55)": `INSERT INTO page_forks (page_id, source_page_id, source_version_id, created_by, created_at) VALUES ('pg_other0000000', 'pg_page00000000', 'v_v2v2v2v2v2v2', 'usr_alice0000000', ${T})`,
  "proposal head that isn't a version of the fork (D55)": `INSERT INTO merge_proposals (id, fork_page_id, target_page_id, head_version_id, state, proposed_by, closed_by, closed_at, created_at, updated_at) VALUES ('mp_badhead00000', 'pg_other0000000', 'pg_page00000000', 'v_v1v1v1v1v1v1', 'rejected', 'usr_alice0000000', 'usr_alice0000000', ${T}, ${T}, ${T})`,
  "a second open proposal from one fork (D55)": `INSERT INTO merge_proposals (id, fork_page_id, target_page_id, head_version_id, state, proposed_by, created_at, updated_at) VALUES ('mp_open0000001', 'pg_other0000000', 'pg_page00000000', 'v_o1o1o1o1o1o1', 'open', 'usr_alice0000000', ${T}, ${T})`,
  "proposal from a page to itself (D55)": `INSERT INTO merge_proposals (id, fork_page_id, target_page_id, head_version_id, state, proposed_by, created_at, updated_at) VALUES ('mp_self00000000', 'pg_page00000000', 'pg_page00000000', 'v_v1v1v1v1v1v1', 'open', 'usr_alice0000000', ${T}, ${T})`,
  "unknown proposal state (D55)": `INSERT INTO merge_proposals (id, fork_page_id, target_page_id, head_version_id, state, proposed_by, closed_by, closed_at, created_at, updated_at) VALUES ('mp_state0000000', 'pg_other0000000', 'pg_page00000000', 'v_o1o1o1o1o1o1', 'merged', 'usr_alice0000000', 'usr_alice0000000', ${T}, ${T}, ${T})`,
  "accepted proposal without a result (D55)": `INSERT INTO merge_proposals (id, fork_page_id, target_page_id, head_version_id, state, proposed_by, closed_by, closed_at, created_at, updated_at) VALUES ('mp_nores0000000', 'pg_other0000000', 'pg_page00000000', 'v_o1o1o1o1o1o1', 'accepted', 'usr_alice0000000', 'usr_alice0000000', ${T}, ${T}, ${T})`,
  "proposal result that isn't a version of the target (D55)": `INSERT INTO merge_proposals (id, fork_page_id, target_page_id, head_version_id, state, proposed_by, closed_by, closed_at, result_version_id, created_at, updated_at) VALUES ('mp_badres000000', 'pg_other0000000', 'pg_page00000000', 'v_o1o1o1o1o1o1', 'accepted', 'usr_alice0000000', 'usr_alice0000000', ${T}, 'v_o1o1o1o1o1o1', ${T}, ${T})`,
  "rejected proposal with a result (D55)": `INSERT INTO merge_proposals (id, fork_page_id, target_page_id, head_version_id, state, proposed_by, closed_by, closed_at, result_version_id, created_at, updated_at) VALUES ('mp_rejres000000', 'pg_other0000000', 'pg_page00000000', 'v_o1o1o1o1o1o1', 'rejected', 'usr_alice0000000', 'usr_alice0000000', ${T}, 'v_v2v2v2v2v2v2', ${T}, ${T})`,
  "closed proposal without a time (D55)": `INSERT INTO merge_proposals (id, fork_page_id, target_page_id, head_version_id, state, proposed_by, closed_by, created_at, updated_at) VALUES ('mp_notime000000', 'pg_other0000000', 'pg_page00000000', 'v_o1o1o1o1o1o1', 'withdrawn', 'usr_alice0000000', 'usr_alice0000000', ${T}, ${T})`,
  "closed proposal without who closed it (D55)": `INSERT INTO merge_proposals (id, fork_page_id, target_page_id, head_version_id, state, proposed_by, closed_at, created_at, updated_at) VALUES ('mp_nobody000000', 'pg_other0000000', 'pg_page00000000', 'v_o1o1o1o1o1o1', 'withdrawn', 'usr_alice0000000', ${T}, ${T}, ${T})`,
  "proposal updated before it was made (D55)": `INSERT INTO merge_proposals (id, fork_page_id, target_page_id, head_version_id, state, proposed_by, closed_by, closed_at, created_at, updated_at) VALUES ('mp_early0000000', 'pg_other0000000', 'pg_page00000000', 'v_o1o1o1o1o1o1', 'rejected', 'usr_alice0000000', 'usr_alice0000000', ${T}, ${T}, ${T - 1})`,
  // pg_page isn't a fork (no page_forks row names it), so it can't propose to anything.
  "proposal from a page that isn't a fork (D55)": `INSERT INTO merge_proposals (id, fork_page_id, target_page_id, head_version_id, state, proposed_by, created_at, updated_at) VALUES ('mp_nofork000000', 'pg_page00000000', 'pg_other0000000', 'v_v1v1v1v1v1v1', 'open', 'usr_alice0000000', ${T}, ${T})`,
  // pg_other is a fork of pg_page, not of pg_third: a proposal goes to the fork's own source only.
  "proposal to a page that isn't the fork's source (D55)": `INSERT INTO merge_proposals (id, fork_page_id, target_page_id, head_version_id, state, proposed_by, closed_by, closed_at, created_at, updated_at) VALUES ('mp_elsewhere000', 'pg_other0000000', 'pg_third0000000', 'v_o1o1o1o1o1o1', 'rejected', 'usr_alice0000000', 'usr_alice0000000', ${T}, ${T}, ${T})`,
  "a second suggestion on one thread (D56)": `INSERT INTO suggestions (id, page_id, thread_id, version_id, source_start, source_end, replacement, state, created_by, created_at, updated_at) VALUES ('sg_again000000', 'pg_page00000000', 'cm_root0000001', 'v_v1v1v1v1v1v1', 0, 2, 'Q2', 'open', 'usr_olivia', ${T}, ${T})`,
  // Replies have no anchor version, so the composite foreign key matches roots only.
  "suggestion on a reply (D56)": `INSERT INTO suggestions (id, page_id, thread_id, version_id, source_start, source_end, replacement, state, created_by, created_at, updated_at) VALUES ('sg_reply000000', 'pg_page00000000', 'cm_reply000001', 'v_v1v1v1v1v1v1', 0, 2, 'Q2', 'open', 'usr_olivia', ${T}, ${T})`,
  "suggestion on a version its thread isn't anchored on (D56)": `INSERT INTO suggestions (id, page_id, thread_id, version_id, source_start, source_end, replacement, state, created_by, created_at, updated_at) VALUES ('sg_otherv00000', 'pg_page00000000', 'cm_root0000003', 'v_v2v2v2v2v2v2', 0, 2, 'Q2', 'open', 'usr_olivia', ${T}, ${T})`,
  "suggestion on a version of another page (D56)": `INSERT INTO suggestions (id, page_id, thread_id, version_id, source_start, source_end, replacement, state, created_by, created_at, updated_at) VALUES ('sg_xpage000000', 'pg_page00000000', 'cm_root0000003', 'v_o1o1o1o1o1o1', 0, 2, 'Q2', 'open', 'usr_olivia', ${T}, ${T})`,
  "suggestion on another page's thread (D56)": `INSERT INTO suggestions (id, page_id, thread_id, version_id, source_start, source_end, replacement, state, created_by, created_at, updated_at) VALUES ('sg_xthread0000', 'pg_other0000000', 'cm_root0000003', 'v_o1o1o1o1o1o1', 0, 2, 'Q2', 'open', 'usr_olivia', ${T}, ${T})`,
  "unknown suggestion state (D56)": `INSERT INTO suggestions (id, page_id, thread_id, version_id, source_start, source_end, replacement, state, created_by, decided_by, decided_at, created_at, updated_at) VALUES ('sg_state000000', 'pg_page00000000', 'cm_root0000003', 'v_v1v1v1v1v1v1', 0, 2, 'Q2', 'rejected', 'usr_olivia', 'usr_alice0000000', ${T}, ${T}, ${T})`,
  "empty source span (D56)": `UPDATE suggestions SET source_end = source_start WHERE id = 'sg_open0000000'`,
  "negative source span (D56)": `UPDATE suggestions SET source_start = -1 WHERE id = 'sg_open0000000'`,
  "open suggestion with a decision time (D56)": `UPDATE suggestions SET decided_at = ${T}, decided_by = 'usr_alice0000000' WHERE id = 'sg_open0000000'`,
  "open suggestion with a decision note (D56)": `UPDATE suggestions SET decision_note = 'no' WHERE id = 'sg_open0000000'`,
  "decided suggestion without who decided (D56)": `UPDATE suggestions SET state = 'declined', decided_at = ${T}, decision_note = 'no' WHERE id = 'sg_open0000000'`,
  "accepted suggestion without a result (D56)": `UPDATE suggestions SET state = 'accepted', decided_at = ${T}, decided_by = 'usr_alice0000000' WHERE id = 'sg_open0000000'`,
  "declined suggestion with a result (D56)": `UPDATE suggestions SET state = 'declined', decision_note = 'no' WHERE id = 'sg_done0000000'`,
  "suggestion result on another page (D56)": `UPDATE suggestions SET result_version_id = 'v_o1o1o1o1o1o1' WHERE id = 'sg_done0000000'`,
  "suggestion updated before it was made (D56)": `UPDATE suggestions SET updated_at = ${T - 1} WHERE id = 'sg_open0000000'`,
  "open suggestion without a replacement (D56)": `UPDATE suggestions SET replacement = NULL WHERE id = 'sg_open0000000'`,
  "declined suggestion without a reason (D56)": `UPDATE suggestions SET state = 'declined', decided_at = ${T}, decided_by = 'usr_alice0000000' WHERE id = 'sg_open0000000'`,
  "declined suggestion with a blank reason (D56)": `UPDATE suggestions SET state = 'declined', decided_at = ${T}, decided_by = 'usr_alice0000000', decision_note = '  ' WHERE id = 'sg_open0000000'`,
  "declined suggestion with a reason of tabs and line feeds (D56)": `UPDATE suggestions SET state = 'declined', decided_at = ${T}, decided_by = 'usr_alice0000000', decision_note = ' \t\n\t' WHERE id = 'sg_open0000000'`,
  "replacement over 2,000 characters (D56)": `UPDATE suggestions SET replacement = '${"x".repeat(2001)}' WHERE id = 'sg_open0000000'`,
  "decision note over 500 characters (D56)": `UPDATE suggestions SET decision_note = '${"x".repeat(501)}' WHERE id = 'sg_done0000000'`,
  "replaced target text without a confirmed target (D56)": `UPDATE suggestions SET target_text = 'Q3' WHERE id = 'sg_done0000000'`,
  "confirmed target on an open suggestion (D56)": `UPDATE suggestions SET target_version_id = 'v_v2v2v2v2v2v2', target_start = 0, target_end = 2 WHERE id = 'sg_open0000000'`,
  "confirmed target without its span (D56)": `UPDATE suggestions SET target_version_id = 'v_v2v2v2v2v2v2' WHERE id = 'sg_done0000000'`,
  "confirmed target span without its version (D56)": `UPDATE suggestions SET target_start = 0, target_end = 2 WHERE id = 'sg_done0000000'`,
  "empty confirmed target span (D56)": `UPDATE suggestions SET target_version_id = 'v_v2v2v2v2v2v2', target_start = 2, target_end = 2 WHERE id = 'sg_done0000000'`,
  "confirmed target on another page's version (D56)": `UPDATE suggestions SET target_version_id = 'v_o1o1o1o1o1o1', target_start = 0, target_end = 2 WHERE id = 'sg_done0000000'`,
  "version number reused (I1)": `INSERT INTO versions (id, page_id, number, kind, title, body_sha256, body_size, author_id, created_at) VALUES ('v_dupdupdupdup', 'pg_page00000000', 1, 'html', 'Q4', '${"a".repeat(64)}', 5, 'usr_alice0000000', ${T})`,
  "version body not in blobs (I3)": `INSERT INTO versions (id, page_id, number, kind, title, body_sha256, body_size, author_id, created_at) VALUES ('v_noblobnoblob', 'pg_page00000000', 2, 'html', 'Q4', '${"b".repeat(64)}', 5, 'usr_alice0000000', ${T})`,
  "password page without hash (I4)": `INSERT INTO pages (id, space_id, slug, title, kind, owner_id, visibility, created_at, updated_at) VALUES ('pg_pw0000000000', 'sp_alice00000000', 'pw', 'Pw', 'html', 'usr_alice0000000', 'password', ${T}, ${T})`,
  "hash on a non-password page (I4)": `INSERT INTO pages (id, space_id, slug, title, kind, owner_id, visibility, password_hash, created_at, updated_at) VALUES ('pg_pw0000000001', 'sp_alice00000000', 'pw', 'Pw', 'html', 'usr_alice0000000', 'public', 'x', ${T}, ${T})`,
  "second personal space (I7)": `INSERT INTO spaces (id, name, title, kind, owner_id, created_at) VALUES ('sp_alice00000001', 'alice2', 'Alice', 'personal', 'usr_alice0000000', ${T})`,
  "duplicate slug in a space": `INSERT INTO pages (id, space_id, slug, title, kind, owner_id, visibility, created_at, updated_at) VALUES ('pg_dup0000000000', 'sp_alice00000000', 'q4', 'Q4', 'html', 'usr_alice0000000', 'private', ${T}, ${T})`,
  "unknown visibility": `INSERT INTO pages (id, space_id, slug, title, kind, owner_id, visibility, created_at, updated_at) VALUES ('pg_vis0000000000', 'sp_alice00000000', 'v', 'V', 'html', 'usr_alice0000000', 'secret', ${T}, ${T})`,
  "unknown grant scope": `INSERT INTO grants (page_id, user_id, scope, granted_by, created_at) VALUES ('pg_page00000000', 'usr_alice0000000', 'manage', 'usr_alice0000000', ${T})`,
  "grant for a missing user": `INSERT INTO grants (page_id, user_id, scope, granted_by, created_at) VALUES ('pg_page00000000', 'usr_nobody000000', 'read', 'usr_alice0000000', ${T})`,
  "NULL user id": `INSERT INTO users (id, handle, display_name, created_at) VALUES (NULL, 'nobody', 'Nobody', ${T})`,
  "NULL blob sha256": `INSERT INTO blobs (sha256, size, created_at) VALUES (NULL, 1, ${T})`,
  "NULL poll hash": `INSERT INTO cli_logins (poll_hash, code, requested_scopes, created_at, expires_at) VALUES (NULL, 'ZZZZ-ZZZZ', '[]', ${T}, ${T})`,
  "base version from another page": `INSERT INTO versions (id, page_id, number, kind, title, body_sha256, body_size, author_id, base_version_id, created_at) VALUES ('v_xpagexpagexp', 'pg_page00000000', 3, 'html', 'Q4', '${"a".repeat(64)}', 5, 'usr_alice0000000', 'v_o1o1o1o1o1o1', ${T})`,
  "live number without a live version": `UPDATE pages SET live_number = 1 WHERE id = 'pg_other0000000'`,
  "live version with live number 0": `UPDATE pages SET live_version_id = 'v_o1o1o1o1o1o1' WHERE id = 'pg_other0000000'`,
  "CLI login both approved and denied": `UPDATE cli_logins SET denied_at = ${T}`,
  "CLI login approved without scopes": `UPDATE cli_logins SET scopes = NULL`,
  "CLI login consumed without a token": `UPDATE cli_logins SET consumed_at = ${T}`,
  "handle reused": `INSERT INTO users (id, handle, display_name, created_at) VALUES ('usr_alice0000001', 'alice', 'Alice 2', ${T})`,
};

/** Foreign-key columns that page purge deletes through, each leading its own index (0015, #162; 0016). */
const FK_INDEXES: Record<string, [table: string, column: string]> = {
  comments_parent: ["comments", "parent_id"],
  comments_anchor_version: ["comments", "anchor_version_id"],
  handoffs_page: ["handoffs", "page_id"],
  handoffs_result_version: ["handoffs", "result_version_id"],
  search_chunks_version: ["search_chunks", "version_id"],
  search_pages_version: ["search_pages", "version_id"],
  page_vectors_version: ["page_vectors", "version_id"],
  version_assets_asset: ["version_assets", "asset_id"],
  page_forks_source_version: ["page_forks", "source_version_id"],
  merge_proposals_head: ["merge_proposals", "head_version_id"],
  merge_proposals_result: ["merge_proposals", "result_version_id"],
  suggestions_thread: ["suggestions", "thread_id"],
  suggestions_version: ["suggestions", "version_id"],
  suggestions_result: ["suggestions", "result_version_id"],
  suggestions_target: ["suggestions", "target_version_id"],
};

/** table → sorted "column" or "column NOT NULL" entries. */
type Columns = Record<string, string[]>;

describe("migrations on SQLite", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");

  beforeAll(() => {
    for (const f of migrationFiles("sqlite")) db.exec(readFileSync(join(DIR, f), "utf8"));
    for (const s of SEED) db.exec(s);
  });
  afterAll(() => db.close());

  it("keeps ms timestamps exact", () => {
    const row = db.prepare("SELECT created_at FROM users").get() as { created_at: number };
    expect(typeof row.created_at).toBe("number");
    expect(row.created_at).toBe(T);
  });

  it.each(Object.entries(REJECTED))("rejects %s", (_name, sql) => {
    expect(() => db.exec(sql)).toThrow();
  });

  it("gives events increasing sequence numbers", () => {
    for (const id of ["ev_aaaaaaaaaaaa", "ev_bbbbbbbbbbbb"]) {
      db.exec(
        `INSERT INTO events (id, type, payload, created_at) VALUES ('${id}', 'page.published', '{}', ${T})`,
      );
    }
    const rows = db.prepare("SELECT seq FROM events ORDER BY id").all() as { seq: number }[];
    expect(rows.map((r) => r.seq)).toEqual([1, 2]);
  });

  it.each(Object.entries(FK_INDEXES))("indexes %s on its foreign key", (name, [table, column]) => {
    const owner = db
      .prepare("SELECT tbl_name FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get(name) as { tbl_name: string } | undefined;
    expect(owner?.tbl_name).toBe(table);
    const cols = db.prepare(`PRAGMA index_info(${name})`).all() as { name: string }[];
    expect(cols.map((c) => c.name)).toEqual([column]);
  });
});

/** All but `search_fts` and its shadow tables: SQLite's full-text index is a table, Postgres's isn't. */
function sqliteColumns(): Columns {
  const db = new DatabaseSync(":memory:");
  for (const f of migrationFiles("sqlite")) db.exec(readFileSync(join(DIR, f), "utf8"));
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'search_fts%'",
    )
    .all() as { name: string }[];
  const out: Columns = {};
  for (const { name } of tables) {
    const cols = db.prepare(`PRAGMA table_info(${name})`).all() as {
      name: string;
      notnull: number;
      pk: number;
    }[];
    // An INTEGER PRIMARY KEY is the rowid and can never be NULL, whatever notnull says.
    out[name] = cols.map((c) => `${c.name}${c.notnull ? " NOT NULL" : ""}`).sort();
  }
  db.close();
  return out;
}

const PG_URL = process.env.AWIKI_TEST_PG_URL;

/**
 * node-postgres returns int8 (BIGINT) as a string by default; SQLite returns a
 * number. The server's Postgres connection must install this parser so both
 * engines give the API integers (README "Portable subset").
 */
const INT8_OID = 20;
function getTypeParser(oid: number, format?: "text" | "binary") {
  if (oid === INT8_OID) {
    return (v: string) => {
      const n = Number(v);
      if (!Number.isSafeInteger(n)) throw new Error(`int8 ${v} is not a safe integer`);
      return n;
    };
  }
  return pg.types.getTypeParser(oid, format);
}

describe.skipIf(!PG_URL)("migrations on Postgres", () => {
  const client = new pg.Client({ connectionString: PG_URL, types: { getTypeParser } });
  const schema = `awiki_test_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

  beforeAll(async () => {
    await client.connect();
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    for (const f of migrationFiles("pg")) await client.query(readFileSync(join(DIR, f), "utf8"));
    for (const s of SEED) await client.query(s);
  });
  afterAll(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.end();
  });

  it("reads BIGINT back as exact numbers with the int8 parser", async () => {
    const { rows } = await client.query("SELECT users.created_at, blobs.size FROM users, blobs");
    expect(rows[0]).toEqual({ created_at: T, size: 5 });
  });

  it.each(Object.entries(REJECTED))("rejects %s", async (_name, sql) => {
    await expect(client.query(sql)).rejects.toThrow();
  });

  it.each(Object.entries(FK_INDEXES))(
    "indexes %s on its foreign key",
    async (name, [table, column]) => {
      const { rows } = await client.query(
        `SELECT t.relname AS table, array_agg(a.attname ORDER BY k.ord)::text[] AS columns
         FROM pg_index x
         JOIN pg_class i ON i.oid = x.indexrelid
         JOIN pg_class t ON t.oid = x.indrelid
         JOIN pg_namespace n ON n.oid = i.relnamespace
         CROSS JOIN LATERAL unnest(x.indkey) WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
         WHERE n.nspname = $1 AND i.relname = $2
         GROUP BY t.relname`,
        [schema, name],
      );
      expect(rows).toEqual([{ table, columns: [column] }]);
    },
  );

  it("enables row level security on every table (D29)", async () => {
    const { rows } = await client.query(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relkind = 'r' AND NOT c.relrowsecurity`,
      [schema],
    );
    expect(rows.map((r) => r.relname)).toEqual([]);
  });

  it("denies rows to roles other than the owner, but not to the owner", async () => {
    const role = `${schema}_api`;
    await client.query(`CREATE ROLE ${role} NOLOGIN`);
    try {
      await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
      await client.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${role}`);
      await client.query(`SET ROLE ${role}`);
      const asApi = await client.query("SELECT count(*)::int AS n FROM users");
      await client.query("RESET ROLE");
      const asOwner = await client.query("SELECT count(*)::int AS n FROM users");
      expect(asApi.rows[0].n).toBe(0);
      expect(asOwner.rows[0].n).toBe(2); // Alice and Olivia
    } finally {
      await client.query("RESET ROLE");
      await client.query(`DROP OWNED BY ${role}`);
      await client.query(`DROP ROLE ${role}`);
    }
  });

  it("has the same tables, columns and nullability as SQLite", async () => {
    const { rows } = await client.query(
      "SELECT table_name, column_name, is_nullable FROM information_schema.columns WHERE table_schema = $1",
      [schema],
    );
    const cols: Columns = {};
    for (const r of rows) {
      const col = `${r.column_name}${r.is_nullable === "NO" ? " NOT NULL" : ""}`;
      cols[r.table_name] = [...(cols[r.table_name] ?? []), col];
    }
    for (const k of Object.keys(cols)) cols[k]?.sort();
    expect(cols).toEqual(sqliteColumns());
  });
});
