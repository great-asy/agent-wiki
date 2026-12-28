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
-- original version is the merge base. Or, when the target moved or changed on
-- the live version (#220), an editor confirms a new target on it, and the
-- replacement is put at that span of that version (`target_*`, recorded only
-- on accepting; `target_text` keeps what it replaced when that wasn't the
-- quote, which is allowed only once the quote is gone from the live version).
-- `replacement` is stored as written (≤ 2,000 characters, one line, no raw
-- HTML on Markdown pages, changing no markup outside its span); for HTML
-- pages it is escaped as text when applied, so a suggestion never adds markup
-- (D56). It is untrusted, and
-- it is set to NULL in the transaction that deletes the thread's root (which
-- withdraws an open suggestion first).
--
-- `state` is `open` until an editor accepts or declines it (with a reason), or
-- its author withdraws it (deleting the thread's root withdraws it too). Closed
-- states are final. `result_version_id` is the version accepting made (or kept, when the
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
  replacement        TEXT,                                              -- ≤ 2,000 chars, one line; NULL once the root is deleted; untrusted
  state              TEXT NOT NULL CHECK (state IN ('open', 'accepted', 'declined', 'withdrawn')),
  created_by         TEXT NOT NULL REFERENCES users (id),               -- the thread's author
  token_id           TEXT REFERENCES tokens (id),                       -- NULL from a browser session
  decided_by         TEXT REFERENCES users (id),                        -- who accepted, declined or withdrew
  decided_token_id   TEXT REFERENCES tokens (id),
  decision_note      TEXT,                                              -- ≤ 500 chars; a decline's reason; untrusted
  decided_at         BIGINT,
  result_version_id  TEXT,                                              -- the version accepting made or kept
  target_version_id  TEXT,                                              -- accepted on a confirmed target: the live version it was on
  target_start       BIGINT,                                            -- and the span there
  target_end         BIGINT,
  target_text        TEXT,                                              -- what the target replaced, when it wasn't the quote; untrusted
  created_at         BIGINT NOT NULL,
  updated_at         BIGINT NOT NULL,
  CHECK (source_start >= 0 AND source_end > source_start),
  CHECK (updated_at >= created_at),
  -- The API's limits, in characters (code points, as JSON Schema's maxLength;
  -- LENGTH counts them on both engines).
  CHECK (replacement IS NULL OR LENGTH(replacement) <= 2000),
  CHECK (decision_note IS NULL OR LENGTH(decision_note) <= 500),
  -- Open exactly while nobody has decided it.
  CHECK ((state = 'open') = (decided_at IS NULL)),
  CHECK ((decided_at IS NULL) = (decided_by IS NULL)),
  CHECK (decided_token_id IS NULL OR decided_by IS NOT NULL),
  CHECK (decision_note IS NULL OR state <> 'open'),
  -- A decline says why. The API requires a non-whitespace character (`\S`,
  -- `decisionNoteRefusal`); this backstop refuses notes made only of spaces,
  -- tabs and line feeds. The second argument of TRIM is a literal line feed,
  -- space and tab (the string runs over the line break, so no whitespace
  -- trails a line); TRIM(X, Y) is SQLite's and Postgres's alike (D56).
  CHECK (state <> 'declined' OR (decision_note IS NOT NULL AND TRIM(decision_note, '
 	') <> '')),
  -- The replacement is hidden only once closed (deleting the root withdraws first).
  CHECK (replacement IS NOT NULL OR state <> 'open'),
  -- A confirmed target: all three or none, only when accepted, a non-empty span.
  CHECK ((target_version_id IS NULL) = (target_start IS NULL)),
  CHECK ((target_version_id IS NULL) = (target_end IS NULL)),
  CHECK (target_version_id IS NULL OR state = 'accepted'),
  CHECK (target_start IS NULL OR (target_start >= 0 AND target_end > target_start)),
  -- Text other than the quote only on a confirmed target (#218).
  CHECK (target_text IS NULL OR target_version_id IS NOT NULL),
  -- A result exactly when accepted, and it is a version of this page.
  CHECK ((state = 'accepted') = (result_version_id IS NOT NULL)),
  -- The original version is a version of this page.
  FOREIGN KEY (page_id, version_id) REFERENCES versions (page_id, id),
  FOREIGN KEY (page_id, result_version_id) REFERENCES versions (page_id, id),
  FOREIGN KEY (page_id, target_version_id) REFERENCES versions (page_id, id),
  -- The thread is a root on this page, anchored on the original version.
  FOREIGN KEY (page_id, thread_id, version_id) REFERENCES comments (page_id, id, anchor_version_id)
);
-- One suggestion per thread.
CREATE UNIQUE INDEX suggestions_thread ON suggestions (thread_id);
CREATE INDEX suggestions_page ON suggestions (page_id, state, created_at);
-- Purge deletes versions; their foreign keys need an index of their own (as 0015).
CREATE INDEX suggestions_version ON suggestions (version_id);
CREATE INDEX suggestions_result ON suggestions (result_version_id);
CREATE INDEX suggestions_target ON suggestions (target_version_id);
CREATE INDEX suggestions_created_by ON suggestions (created_by, created_at);
