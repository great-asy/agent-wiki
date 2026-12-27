/** One page of knowledge-base changes (§13.5). Only a completed scan has a checkpoint. */
export interface KbUpsert {
  type: "upsert";
  page: string;
  version: { id: string; number: number };
  address: string;
  url: string;
  title: string;
  updated_at: number;
  rendition_revision: string;
}

export type KbChange = KbUpsert | { type: "remove"; page: string };

export type KbChanges = { items: KbChange[] } & (
  | { next_cursor: string; checkpoint: null }
  | { next_cursor: null; checkpoint: string }
);

export type KbChangesQuery = { scope: string; since?: string; cursor?: string; limit?: number };
