-- 0024_forks: page fork lineage and version-pinned merge proposals (§7.10, §12.11, D55).
--
-- A fork is an ordinary page with its own id, owner, space, grants and history.
-- `page_forks` says where its version 1 came from: one row per fork, written in
-- the transaction that creates the fork's page and version 1, and never
-- updated. The source version is pinned: later versions of the source don't
-- move it. Nothing here gives anyone access to either page; whether a reader
-- sees `forked_from` is decided on every read by `canSeeForkSource`
-- (core/permissions-forks.ts), and a source the reader can't read looks
-- exactly like no source at all (hard rule 9).
--
-- `merge_proposals` asks the fork's source (the target) to take one version of
-- the fork (the head). The head is pinned: accepting applies exactly the head
-- the reviewer names, or fails with `stale_head`. The target is always the
-- fork's own source (foreign key to `page_forks`). The merge base is the fork's
-- pinned source version, or the head of the fork's last accepted proposal
-- (D55); it is computed, not stored. At most one open proposal per fork.
--
-- Purging either page deletes its rows here (§18.4), proposals before lineage
-- since they refer to it: a purged source leaves its forks as plain pages, and
-- proposals go with either side. Rejected and withdrawn proposals are also
-- deleted 30 days after they closed, as long as a deleted fork takes to be
-- purged, so the two can't be told apart (D55). Accepted
-- versions keep `provenance.merge_proposal` as an opaque id, which then answers
-- 404 like any proposal the caller can't see.

CREATE TABLE page_forks (
  page_id            TEXT NOT NULL PRIMARY KEY REFERENCES pages (id),  -- the fork
  source_page_id     TEXT NOT NULL REFERENCES pages (id),
  source_version_id  TEXT NOT NULL,                                     -- the pinned base
  created_by         TEXT NOT NULL REFERENCES users (id),
  created_at         BIGINT NOT NULL,
  CHECK (source_page_id <> page_id),
  -- The base is a version of the source page.
  FOREIGN KEY (source_page_id, source_version_id) REFERENCES versions (page_id, id),
  -- What merge_proposals points at. page_id alone is already unique; this names
  -- the (fork, source) pair so a proposal's target must be its fork's source.
  UNIQUE (page_id, source_page_id)
);
-- Forks of a page (purge of the source; "my forks of this page" filtered by readableWhere).
CREATE INDEX page_forks_source ON page_forks (source_page_id, created_at);
-- Purge deletes versions; their foreign keys need an index of their own (as 0015).
CREATE INDEX page_forks_source_version ON page_forks (source_version_id);
CREATE INDEX page_forks_created_by ON page_forks (created_by);

CREATE TABLE merge_proposals (
  id                 TEXT NOT NULL PRIMARY KEY,                         -- mp_…
  fork_page_id       TEXT NOT NULL REFERENCES pages (id),
  target_page_id     TEXT NOT NULL REFERENCES pages (id),               -- the fork's source
  head_version_id    TEXT NOT NULL,                                     -- a version of the fork
  state              TEXT NOT NULL CHECK (state IN ('open', 'accepted', 'rejected', 'withdrawn')),
  note               TEXT,                                              -- the proposer's, ≤ 2,000 chars; untrusted
  proposed_by        TEXT NOT NULL REFERENCES users (id),
  token_id           TEXT REFERENCES tokens (id),                       -- NULL from a browser session
  closed_by          TEXT REFERENCES users (id),                        -- who accepted, rejected or withdrew
  closed_note        TEXT,                                              -- ≤ 500 chars; untrusted
  closed_at          BIGINT,
  result_version_id  TEXT,                                              -- the target version accepting made (or kept)
  created_at         BIGINT NOT NULL,
  updated_at         BIGINT NOT NULL,
  CHECK (fork_page_id <> target_page_id),
  CHECK (updated_at >= created_at),
  -- Open exactly while nobody has closed it.
  CHECK ((state = 'open') = (closed_at IS NULL)),
  CHECK ((closed_at IS NULL) = (closed_by IS NULL)),
  -- A result exactly when accepted, and it is a version of the target.
  CHECK ((state = 'accepted') = (result_version_id IS NOT NULL)),
  FOREIGN KEY (fork_page_id, head_version_id) REFERENCES versions (page_id, id),
  FOREIGN KEY (target_page_id, result_version_id) REFERENCES versions (page_id, id),
  -- The target is the fork's own source: the page is a fork, of exactly this page.
  FOREIGN KEY (fork_page_id, target_page_id) REFERENCES page_forks (page_id, source_page_id)
);
-- One open proposal per fork (`409 proposal_open`).
CREATE UNIQUE INDEX merge_proposals_open ON merge_proposals (fork_page_id) WHERE state = 'open';
CREATE INDEX merge_proposals_target ON merge_proposals (target_page_id, state, created_at);
CREATE INDEX merge_proposals_fork ON merge_proposals (fork_page_id, created_at);
CREATE INDEX merge_proposals_head ON merge_proposals (head_version_id);
CREATE INDEX merge_proposals_result ON merge_proposals (result_version_id);
CREATE INDEX merge_proposals_proposed_by ON merge_proposals (proposed_by, created_at);
-- The hourly cleanup: rejected and withdrawn proposals go 30 days after closing (§18.4).
CREATE INDEX merge_proposals_closed ON merge_proposals (closed_at)
  WHERE state IN ('rejected', 'withdrawn');
