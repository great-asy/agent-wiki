import { publicPost } from "../browser/public-fetch.js";
import type { Db } from "../db/connect.js";
import { type Clock, transaction } from "../store/tx.js";
import { advance, claim, release, WINDOW } from "./delivery.js";

interface Options {
  db: Db;
  passKey: Uint8Array;
  clock?: Clock;
  post?: typeof publicPost;
  log?: (message: string) => void;
}

const SECOND = 1000;
const HOUR = 3600 * SECOND;

export class WebhookWorker {
  private readonly stop = new AbortController();
  private readonly clock: Clock;
  private timer?: ReturnType<typeof setTimeout>;
  private running: Promise<boolean> | undefined;

  constructor(private readonly options: Options) {
    this.clock = options.clock ?? { now: Date.now };
  }

  start() {
    if (this.timer || this.stop.signal.aborted) return;
    const run = async () => {
      const progress = await this.tick().catch(() => {
        // Never log an underlying transport or database error with a receiver URL.
        this.options.log?.("webhooks: delivery pass failed");
        return false;
      });
      if (!this.stop.signal.aborted) this.timer = setTimeout(run, progress ? 0 : SECOND);
    };
    this.timer = setTimeout(run, 0);
  }

  async close() {
    this.stop.abort();
    clearTimeout(this.timer);
    await this.running;
  }

  tick(): Promise<boolean> {
    if (this.stop.signal.aborted) return Promise.resolve(false);
    this.running ??= this.batch().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async batch() {
    const now = this.clock.now();
    const hooks = await this.options.db.kysely
      .selectFrom("webhooks")
      .select("id")
      .where("next_attempt_at", "<=", now)
      .where((eb) => eb.or([eb("lease_until", "is", null), eb("lease_until", "<=", now)]))
      .where((eb) =>
        eb.exists(
          eb.selectFrom("events").select("seq").whereRef("events.seq", ">", "webhooks.cursor_seq"),
        ),
      )
      .orderBy("next_attempt_at")
      .orderBy("id")
      .limit(8)
      .execute();
    const results = await Promise.allSettled(hooks.map(({ id }) => this.deliver(id)));
    for (const r of results) if (r.status === "rejected") throw r.reason;
    return results.some((r) => r.status === "fulfilled" && r.value);
  }

  private async deliver(id: string) {
    const { db, passKey, post = publicPost, log } = this.options;
    const item = await transaction(db, (tx) => claim(tx, id, passKey), this.clock);
    if (!item) return false;
    if (item.expired) {
      log?.(`webhooks: expired delivery ${item.expired}`);
      return true;
    }
    if (!item.lease) return true;
    const signal = this.stop.signal;
    let status = 0;
    try {
      signal.throwIfAborted();
      status = await post(item.url, item.body, item.headers, signal);
    } catch {
      // Transport errors, timeouts and rejected DNS answers do not acknowledge a delivery.
    }
    const now = this.clock.now();
    const acknowledged = status >= 200 && status < 300;
    const delay = Math.min(HOUR, SECOND * 2 ** Math.min(item.attempts, 12));
    const next = acknowledged
      ? advance(item.seq, now)
      : signal.aborted
        ? release
        : {
            ...release,
            attempts: item.attempts + 1,
            next_attempt_at: Math.min(item.first + WINDOW, now + delay),
          };
    // A late response cannot acknowledge an event reclaimed after a crash.
    await db.kysely
      .updateTable("webhooks")
      .set(next)
      .where("id", "=", id)
      .where("lease_id", "=", item.lease)
      .where("pending_seq", "=", item.seq)
      .execute();
    return true;
  }
}
