-- 0027_agent_targets (Postgres): row level security on the new tables (D29).
ALTER TABLE agents ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_requests ENABLE ROW LEVEL SECURITY;
