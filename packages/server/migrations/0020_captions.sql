-- D51: a derived set per version, independent of the renderer's immutable cache.
CREATE TABLE rendition_captions (
  version_id TEXT NOT NULL PRIMARY KEY REFERENCES versions (id) ON DELETE CASCADE,
  provider   TEXT NOT NULL,  -- fingerprint of endpoint, model and prompt revision
  revision   TEXT NOT NULL,  -- digest of the ordered entries
  entries    TEXT NOT NULL,  -- JSON array of RenditionImageCaption
  created_at BIGINT NOT NULL
);
