-- 0026_translations: a version's aligned translation, and the language of a search chunk
-- (§7.11, §13.2, D57).
--
-- A bilingual version is an ordinary version (its body is the source, by sha256,
-- as before) plus one translation document: canonical JSON by sha256 in the blob
-- store, with one entry per source segment (core/translations.ts). The row is
-- written in the transaction that creates the version and never updated (hard
-- rule 5): changing a translation is a new version, with the same body blob. A
-- version without a row is a single-language version, which is every version
-- before this migration.
--
-- The counts are what `Version.translation` and `Page.translation` show without
-- reading the blob. They are computed once, when the version is made, from its
-- body and document (`translationCounts`), and add up to `segments`.
--
-- Nothing here gives anyone access: the translation is part of the version and
-- is read with `canRead` of its page, like the body (hard rule 6). Purging a page
-- deletes its rows here before its versions (§18.4); the blob goes with the
-- version's other blobs.
--
-- Numbered 0026 because 0025 is taken by the suggestions contract (PR #240);
-- the runner orders by number and doesn't need them to be contiguous.

CREATE TABLE version_translations (
  version_id       TEXT NOT NULL PRIMARY KEY,
  page_id          TEXT NOT NULL REFERENCES pages (id),
  source_lang      TEXT NOT NULL CHECK (LENGTH(source_lang) BETWEEN 2 AND 12),  -- canonical BCP 47 subset
  target_lang      TEXT NOT NULL CHECK (LENGTH(target_lang) BETWEEN 2 AND 12),
  sha256           TEXT NOT NULL REFERENCES blobs (sha256),                     -- the translation document
  size             BIGINT NOT NULL CHECK (size >= 0),
  segments         INTEGER NOT NULL CHECK (segments BETWEEN 0 AND 5000),
  current_count    INTEGER NOT NULL CHECK (current_count >= 0),
  stale_count      INTEGER NOT NULL CHECK (stale_count >= 0),
  missing_count    INTEGER NOT NULL CHECK (missing_count >= 0),
  ambiguous_count  INTEGER NOT NULL CHECK (ambiguous_count >= 0),
  verbatim_count   INTEGER NOT NULL CHECK (verbatim_count >= 0),
  created_at       BIGINT NOT NULL,
  CHECK (source_lang <> target_lang),
  CHECK (current_count + stale_count + missing_count + ambiguous_count + verbatim_count = segments),
  -- The translation belongs to a version of this page.
  FOREIGN KEY (page_id, version_id) REFERENCES versions (page_id, id)
);
-- Purge by page; the version's own key is the primary key.
CREATE INDEX version_translations_page ON version_translations (page_id);

-- Search (§13.2): a page's chunks are its source's (lang NULL) and, for a
-- bilingual live version, its translation's (lang = target_lang), so a query in
-- either language finds the page. Results stay one per page.
--
-- Each language numbers its chunks on its own (ordinal 0 the title and slug,
-- 1, 2, … the body, as in 0012), so the unique key becomes (page_id, lang,
-- ordinal), with NULL counted as a language of its own. That needs the dialect
-- files: Postgres drops 0012's constraint and adds an expression index; SQLite
-- can't drop a table constraint, so it rebuilds the table, keeping every row's
-- id (the full-text index's rowid), and its triggers and index.
ALTER TABLE search_chunks ADD COLUMN lang TEXT;
