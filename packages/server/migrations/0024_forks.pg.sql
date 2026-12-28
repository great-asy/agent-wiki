-- 0024_forks (Postgres): row level security on the new tables (D29).
ALTER TABLE page_forks ENABLE ROW LEVEL SECURITY;
ALTER TABLE merge_proposals ENABLE ROW LEVEL SECURITY;
