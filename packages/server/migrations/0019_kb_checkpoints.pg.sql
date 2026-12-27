-- Keep checkpoint manifests private in Postgres deployments (D29).
ALTER TABLE kb_checkpoints ENABLE ROW LEVEL SECURITY;
