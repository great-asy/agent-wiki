import { createHash } from "node:crypto";
import pg from "pg";

/** LISTEN channels are database-wide and identifiers are limited to 63 bytes. */
export function eventChannel(schema: string): string {
  return `awiki_events_${createHash("sha256").update(schema).digest("hex").slice(0, 48)}`;
}

/** One dedicated session per database handle, started by the first waiter. */
export class PgEventListener {
  private client: pg.Client | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private callbacks = new Set<() => void>();
  private closed = false;
  ready = false;

  constructor(
    private readonly config: pg.ClientConfig,
    readonly channel: string,
  ) {}

  subscribe(wake: () => void) {
    this.callbacks.add(wake);
    if (!this.closed && !this.client && !this.retry) void this.connect();
    return () => this.callbacks.delete(wake);
  }

  private wake() {
    for (const callback of this.callbacks) callback();
  }

  private async connect() {
    const client = new pg.Client({ connectionTimeoutMillis: 5_000, ...this.config });
    this.client = client;
    const lost = () => {
      if (this.client !== client) return;
      this.client = undefined;
      this.ready = false;
      void client.end().catch(() => {});
      this.retry = setTimeout(() => {
        this.retry = undefined;
        if (this.callbacks.size && !this.closed) void this.connect();
      }, 1000);
      this.retry.unref();
      this.wake();
    };
    client.on("error", lost);
    client.on("end", lost);
    client.on("notification", (msg) => {
      if (msg.channel === this.channel && this.client === client) this.wake();
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${this.channel}`);
      if (this.client !== client) return;
      this.ready = true;
      // Catch commits made before LISTEN or while reconnecting.
      this.wake();
    } catch {
      lost();
    }
  }

  async close() {
    this.closed = true;
    clearTimeout(this.retry);
    const client = this.client;
    this.client = undefined;
    this.ready = false;
    this.callbacks.clear();
    await client?.end().catch(() => {});
  }
}
