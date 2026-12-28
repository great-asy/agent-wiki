-- 0026_translations (SQLite): search chunks unique per language. Pair of
-- 0026_translations.pg.sql (which also enables RLS on version_translations;
-- SQLite has none).
--
-- SQLite can't drop 0012's UNIQUE (page_id, ordinal), so the table is rebuilt:
-- the same columns (with 0026's `lang`, added by 0026_translations.sql), every
-- row copied with its id, which is the rowid `search_fts` indexes, so the
-- full-text index stays right without a rebuild. Dropping the old table drops
-- its triggers without firing them and its index (0015); both are made again.

CREATE TABLE search_chunks_0026 (
  id          INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  page_id     TEXT NOT NULL REFERENCES pages (id),
  version_id  TEXT NOT NULL REFERENCES versions (id),
  ordinal     INTEGER NOT NULL,                   -- 0 is the title and slug; 1, 2, … the body, per language
  heading     TEXT,                               -- path of headings, "Numbers › Latency"
  text        TEXT NOT NULL,
  terms       TEXT NOT NULL,
  lang        TEXT                                -- NULL: the source; else a translation's target_lang (D57)
);
INSERT INTO search_chunks_0026 (id, page_id, version_id, ordinal, heading, text, terms, lang)
  SELECT id, page_id, version_id, ordinal, heading, text, terms, lang FROM search_chunks;
-- The copy only raised the counter to the highest id left; carry the old one
-- over, so an id freed by a delete before 0026 is not handed out again (as on
-- Postgres). RENAME below renames this row with the table.
DELETE FROM sqlite_sequence WHERE name = 'search_chunks_0026';
INSERT INTO sqlite_sequence (name, seq)
  SELECT 'search_chunks_0026', seq FROM sqlite_sequence WHERE name = 'search_chunks';
DROP TABLE search_chunks;
ALTER TABLE search_chunks_0026 RENAME TO search_chunks;

-- Unique per language; COALESCE makes the source's NULL one language.
CREATE UNIQUE INDEX search_chunks_page_lang_ordinal
  ON search_chunks (page_id, COALESCE(lang, ''), ordinal);
CREATE INDEX search_chunks_version ON search_chunks (version_id);

CREATE TRIGGER search_chunks_insert AFTER INSERT ON search_chunks BEGIN
  INSERT INTO search_fts (rowid, terms) VALUES (new.id, new.terms);
END;
CREATE TRIGGER search_chunks_delete AFTER DELETE ON search_chunks BEGIN
  INSERT INTO search_fts (search_fts, rowid, terms) VALUES ('delete', old.id, old.terms);
END;
CREATE TRIGGER search_chunks_update AFTER UPDATE ON search_chunks BEGIN
  INSERT INTO search_fts (search_fts, rowid, terms) VALUES ('delete', old.id, old.terms);
  INSERT INTO search_fts (rowid, terms) VALUES (new.id, new.terms);
END;
