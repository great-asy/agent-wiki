/** Conditions of the hourly cleanup (cleanup.ts) that need more than a cutoff. */
import type { ExpressionBuilder } from "kysely";
import type { Database } from "../db/schema.js";
import { READ_FOLD_MARK_KEY } from "../store/read-stats.js";

type HandoffEb = ExpressionBuilder<Database, "handoffs">;

/**
 * A handoff finished at or before `cutoff`: done or failed (their last
 * update), expired (when it expired; `updated_at` moves when it is marked
 * expired), or still open on paper but past its expiry and lease (core
 * `effectiveState`).
 */
export function handoffFinishedBy(cutoff: number) {
  return (eb: HandoffEb) =>
    eb.or([
      eb.and([eb("state", "in", ["done", "failed"]), eb("updated_at", "<=", cutoff)]),
      eb.and([eb("state", "=", "expired"), eb("expires_at", "<=", cutoff)]),
      eb.and([
        eb("state", "in", ["pending", "claimed", "working"]),
        eb("expires_at", "<=", cutoff),
        eb.or([eb("lease_until", "is", null), eb("lease_until", "<=", cutoff)]),
      ]),
    ]);
}

type JobEb = ExpressionBuilder<Database, "jobs">;

/** Finished jobs past their days. Never the read fold's `through` marker, which is state, not a job. */
export function jobFinishedBy(doneCutoff: number, failedCutoff: number) {
  return (eb: JobEb) =>
    eb.and([
      eb("key", "!=", READ_FOLD_MARK_KEY),
      eb.or([
        eb.and([eb("state", "=", "done"), eb("updated_at", "<=", doneCutoff)]),
        eb.and([eb("state", "=", "failed"), eb("updated_at", "<=", failedCutoff)]),
      ]),
    ]);
}
