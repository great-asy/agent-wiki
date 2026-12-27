import type { Db } from "../db/connect.js";
import type { Ctx } from "./context.js";

export interface Clock {
  now: () => number;
}

/** A Ctx on the plain connection, for reads. */
export function readCtx(db: Db, clock: Clock = { now: Date.now }): Ctx {
  return {
    q: db.kysely,
    dialect: db.dialect,
    now: clock.now,
    ...(db.eventListener && { eventChannel: db.eventListener.channel }),
  };
}

/**
 * Runs `fn` in one transaction (§4.4 step 5): every row a write touches, its
 * events and its idempotency row commit together or not at all.
 *
 * SQLite: Kysely serialises access to the single better-sqlite3 connection,
 * so transactions in this process run one at a time. Postgres: one pooled
 * connection for the duration, READ COMMITTED; writers that must not
 * interleave take row locks (see `appendVersion`).
 */
export function transaction<T>(
  db: Db,
  fn: (ctx: Ctx) => Promise<T>,
  clock: Clock = { now: Date.now },
): Promise<T> {
  return db.kysely.transaction().execute((trx) => fn({ ...readCtx(db, clock), q: trx }));
}
