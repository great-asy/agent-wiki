/** Management responses never contain a destination path, query or signing secret (D53). */
export interface Webhook {
  id: string;
  space: { id: string; name: string } | null;
  creator: string;
  origin: string;
  types: string[];
  created_at: number;
}

export interface CreateWebhook {
  space?: string;
  url: string;
  types: string[];
}

export interface CreatedWebhook {
  webhook: Webhook;
  secret: string;
}

export interface WebhookList {
  items: Webhook[];
  next_cursor: string | null;
}
