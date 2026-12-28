-- 0026_translations (Postgres): row level security on the new table (D29), and
-- search chunks unique per language. Pair of 0026_translations.sqlite.sql.
ALTER TABLE version_translations ENABLE ROW LEVEL SECURITY;

-- 0012's UNIQUE (page_id, ordinal) becomes unique per language; the source's
-- chunks have lang NULL, which COALESCE makes one language (a plain NULL would
-- never be equal to another). It still starts with page_id, so it still serves
-- purge's deletes by page (0015).
ALTER TABLE search_chunks DROP CONSTRAINT search_chunks_page_id_ordinal_key;
CREATE UNIQUE INDEX search_chunks_page_lang_ordinal
  ON search_chunks (page_id, (COALESCE(lang, '')), ordinal);
