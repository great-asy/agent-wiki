-- D53. A single in-order stream per subscription, backed by the events outbox.
CREATE TABLE webhooks (
  id TEXT NOT NULL PRIMARY KEY,
  space_id TEXT REFERENCES spaces(id) ON DELETE CASCADE,
  creator_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_id TEXT REFERENCES tokens(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  types TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  cursor_seq BIGINT NOT NULL CHECK (cursor_seq >= 0),
  pending_seq BIGINT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  first_attempt_at BIGINT,
  next_attempt_at BIGINT NOT NULL,
  lease_id TEXT,
  lease_until BIGINT,
  CHECK (pending_seq IS NULL OR pending_seq > cursor_seq),
  CHECK ((lease_id IS NULL) = (lease_until IS NULL))
);
CREATE INDEX webhooks_due ON webhooks(next_attempt_at, lease_until);
CREATE INDEX webhooks_scope ON webhooks(space_id, id);
