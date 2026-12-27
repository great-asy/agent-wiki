-- Completed KB scans (D50). Each manifest maps previously returned page ids to
-- fingerprints. No page FK: after purge the next sync still needs the old id.
CREATE TABLE kb_checkpoints (
  checkpoint_hash  TEXT NOT NULL PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users (id),
  credential_id    TEXT NOT NULL,  -- token or session id, never the secret
  scope            TEXT NOT NULL,  -- space name or folder id
  manifest         TEXT NOT NULL,  -- JSON, no titles or page content
  created_at       BIGINT NOT NULL,
  expires_at       BIGINT NOT NULL CHECK (expires_at > created_at)
);
CREATE INDEX kb_checkpoints_owner ON kb_checkpoints (user_id, credential_id, scope, created_at);
CREATE INDEX kb_checkpoints_expiry ON kb_checkpoints (expires_at);
