-- 0025_suggestions: version-bound suggested edits on comment threads (§11.8, §12.12, D56).
--
-- A suggestion asks a page's editors to replace one quoted span of one version
-- (the original version) with other text. It is attached to a comment thread:
-- the thread's root carries the anchor (a text quote) and its
-- `anchor_version_id` is the original version, the thread's replies are the
-- discussion, and handoffs and reactions work as on any thread. One suggestion
-- per thread, on roots only (the foreign key to `comments (page_id, id,
-- anchor_version_id)` matches roots only: replies have no anchor version).
--
-- `source_start` / `source_end` are where the quote was found in the original
-- version's stored body when the suggestion was made (UTF-16 code units, as JS
-- string offsets). Versions are immutable (hard rule 5), so the span never
-- moves. Accepting applies the replacement at that span of the original body
-- and three-way merges the result onto the live version (`merge3`, D15): the
-- original version is the merge base. `replacement` is stored as written
-- (≤ 2,000 characters, no line breaks); for HTML pages it is escaped as text
-- when applied, so a suggestion never adds markup (D56). It is untrusted.
--
-- `state` is `open` until an editor accepts or declines it, or its author
-- withdraws it (deleting the thread's root withdraws it too). Closed states are
-- final. `result_version_id` is the version accepting made (or kept, when the
-- live version already had the change), a version of the same page.
--
-- Nothing here grants access: a suggestion is seen by whoever can read the
-- page, as its thread is. Purging the page deletes its suggestions before its
-- comments and versions (§18.4). Accepted versions keep
-- `provenance.suggestion` as an opaque id, which then answers 404.

-- What the composite foreign key below points at: a root's id with the version
-- it was anchored on. `id` alone is already unique.
CREATE UNIQUE INDEX comments_root_version ON comments (page_id, id, anchor_version_id);

CREATE TABLE suggestions (
  id                 TEXT NOT NULL PRIMARY KEY,                         -- sg_…
  page_id            TEXT NOT NULL REFERENCES pages (id),
  thread_id          TEXT NOT NULL,                                     -- the thread's root comment
  version_id         TEXT NOT NULL,                                     -- the original version
  source_start       BIGINT NOT NULL,                                   -- span in the original body
  source_end         BIGINT NOT NULL,
  replacement        TEXT NOT NULL,                                     -- ≤ 2,000 chars, no line breaks; untrusted
  state              TEXT NOT NULL CHECK (state IN ('open', 'accepted', 'declined', 'withdrawn')),
  created_by         TEXT NOT NULL REFERENCES users (id),               -- the thread's author
  token_id           TEXT REFERENCES tokens (id),                       -- NULL from a browser session
  decided_by         TEXT REFERENCES users (id),                        -- who accepted, declined or withdrew
  decided_token_id   TEXT REFERENCES tokens (id),
  decision_note      TEXT,                                              -- ≤ 500 chars; untrusted
  decided_at         BIGINT,
  result_version_id  TEXT,                                              -- the version accepting made or kept
  created_at         BIGINT NOT NULL,
  updated_at         BIGINT NOT NULL,
  CHECK (source_start >= 0 AND source_end > source_start),
  CHECK (updated_at >= created_at),
  -- Open exactly while nobody has decided it.
  CHECK ((state = 'open') = (decided_at IS NULL)),
  CHECK ((decided_at IS NULL) = (decided_by IS NULL)),
  CHECK (decided_token_id IS NULL OR decided_by IS NOT NULL),
  CHECK (decision_note IS NULL OR state <> 'open'),
  -- A result exactly when accepted, and it is a version of this page.
  CHECK ((state = 'accepted') = (result_version_id IS NOT NULL)),
  -- The original version is a version of this page.
  FOREIGN KEY (page_id, version_id) REFERENCES versions (page_id, id),
  FOREIGN KEY (page_id, result_version_id) REFERENCES versions (page_id, id),
  -- The thread is a root on this page, anchored on the original version.
  FOREIGN KEY (page_id, thread_id, version_id) REFERENCES comments (page_id, id, anchor_version_id)
);
-- One suggestion per thread.
CREATE UNIQUE INDEX suggestions_thread ON suggestions (thread_id);
CREATE INDEX suggestions_page ON suggestions (page_id, state, created_at);
-- Purge deletes versions; their foreign keys need an index of their own (as 0015).
CREATE INDEX suggestions_version ON suggestions (version_id);
CREATE INDEX suggestions_result ON suggestions (result_version_id);
CREATE INDEX suggestions_created_by ON suggestions (created_by, created_at);
