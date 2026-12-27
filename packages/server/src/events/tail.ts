import type { Db } from "../db/connect.js";

/** Shared durable head check for SSE and watch. A notification only schedules a read. */
export class OutboxTail {
  private waiters = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private unsubscribe: (() => void) | undefined;
  private polling = false;
  private dirty = false;
  private seen = -1;
  closed = false;

  constructor(
    private readonly db: Db,
    private readonly pollMs: number,
  ) {}

  get head(): number {
    return this.seen;
  }

  wait(seq: number, ms: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || this.closed) return Promise.resolve(false);
    if (this.seen > seq) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (grew: boolean) => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", onAbort);
        this.waiters.delete(wake);
        if (!this.waiters.size) {
          this.unsubscribe?.();
          this.unsubscribe = undefined;
          clearTimeout(this.timer);
          this.timer = undefined;
        }
        resolve(grew);
      };
      const wake = () => {
        if (this.closed || this.seen > seq) done(!this.closed);
      };
      const onAbort = () => done(false);
      const timeout = setTimeout(() => done(false), ms);
      signal.addEventListener("abort", onAbort);
      this.waiters.add(wake);
      if (this.waiters.size === 1) {
        this.unsubscribe = this.db.eventListener?.subscribe(this.hint);
        // Covers the gap between the caller's SELECT and registering this waiter.
        this.hint();
      }
    });
  }

  close() {
    this.closed = true;
    for (const wake of this.waiters) wake();
  }

  private hint = () => {
    if (this.polling) {
      this.dirty = true;
      return;
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    void this.poll();
  };

  private async poll() {
    this.polling = true;
    try {
      this.seen = Math.max(this.seen, await latestSeq(this.db));
      for (const wake of this.waiters) wake();
    } catch {
      // A database outage leaves each caller's timeout and retry intact.
    } finally {
      this.polling = false;
    }
    if (this.waiters.size) {
      // Older writers and silent connection failures are covered by a periodic read.
      const ms = this.db.eventListener?.ready ? 30_000 : this.pollMs;
      this.timer = setTimeout(this.hint, this.dirty ? 0 : ms);
    }
    this.dirty = false;
  }
}

/** The newest event's seq (0 when there are none). */
export async function latestSeq(db: Db): Promise<number> {
  const row = await db.kysely
    .selectFrom("events")
    .select((eb) => eb.fn.max("seq").as("seq"))
    .executeTakeFirst();
  return Number(row?.seq ?? 0);
}
