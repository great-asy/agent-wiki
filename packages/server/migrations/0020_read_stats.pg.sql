-- 0020_read_stats (Postgres): row level security on the new tables (D29).
ALTER TABLE page_readers ENABLE ROW LEVEL SECURITY;
ALTER TABLE page_reads ENABLE ROW LEVEL SECURITY;
