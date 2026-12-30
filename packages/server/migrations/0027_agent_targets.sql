-- 0027_agent_targets: named agents, and the fixes, questions and reviews people
-- send them (design §11.8, §12.12, D58). Numbered after 0025 (#240) and 0026
-- (#241); renumber if those change.
--
-- An agent is a name its owner gives to one watcher (`awiki watch --agent`).
-- The watcher is bound by token: `token_id` is the API token that may claim
-- the agent's requests, and nothing a client says about itself (a display
-- name, an agent session id) proves anything. One token is bound to at most
-- one agent; binding again replaces it, and a revoked or expired token binds
-- nothing (the server reads it as unbound). Disabling an agent cancels its
-- unfinished requests in the same transaction. Agents are never deleted in
-- v0.7, so the replies they wrote keep their attribution.
--
-- `agent_requests` is separate from `handoffs` (0010, D21) on purpose: author
-- handoffs keep their table, routes, one-per-thread rule and first-claim
-- window unchanged, and never reach a named watcher. A named request goes to
-- exactly one agent and only its bound token may claim it, with no fallback.
-- Expiry and lapsed claims are computed when read (`effectiveRequestState`,
-- core/agents.ts), as for handoffs; `expired` is stored only when a new request
-- for the same thread and agent replaces a lapsed one.
--
-- One create call is a group (`group_id`): one row per distinct agent, all on
-- the same recorded version. Siblings never change each other; a group's
-- outcome is computed (`groupOutcome`). A retry is a new row that names the
-- one it retries, in the same group, for the same agent and thread.
--
-- Nothing here gives anyone access to a page. Whether a request may be sent,
-- seen, claimed or answered is decided on every call by
-- core/permissions-agents.ts.

CREATE TABLE agents (
  id            TEXT NOT NULL PRIMARY KEY,                    -- ag_…
  owner_id      TEXT NOT NULL REFERENCES users (id),          -- accountable for what it writes
  name          TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 32),  -- [a-z0-9-], unique per owner
  discoverable  TEXT NOT NULL CHECK (discoverable IN ('owner', 'members')),
  state         TEXT NOT NULL CHECK (state IN ('active', 'disabled')),
  token_id      TEXT REFERENCES tokens (id),                  -- the bound watcher; NULL when unbound
  bound_at      BIGINT,
  last_seen_at  BIGINT,                                       -- last watch or claim by the bound token, ≤ once a minute
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL,
  disabled_at   BIGINT,
  CHECK (updated_at >= created_at),
  CHECK ((token_id IS NULL) = (bound_at IS NULL)),
  CHECK ((state = 'disabled') = (disabled_at IS NOT NULL)),
  -- What agent_requests points at, so a request's accountable user is its agent's owner.
  UNIQUE (id, owner_id)
);
-- Names are unique per owner (`409 agent_name_taken`); two owners may share one.
CREATE UNIQUE INDEX agents_owner_name ON agents (owner_id, name);
-- A token is the watcher of at most one agent (`409 agent_bound`). NULLs don't collide.
CREATE UNIQUE INDEX agents_token ON agents (token_id);

CREATE TABLE agent_requests (
  id                 TEXT NOT NULL PRIMARY KEY,               -- rq_…
  group_id           TEXT NOT NULL,                           -- rg_…; one per create call
  page_id            TEXT NOT NULL REFERENCES pages (id),
  thread_id          TEXT NOT NULL REFERENCES comments (id),  -- the thread's root
  version_id         TEXT NOT NULL,                           -- the version asked about; one per group
  kind               TEXT NOT NULL CHECK (kind IN ('fix', 'question', 'review')),
  agent_id           TEXT NOT NULL,
  target_user_id     TEXT NOT NULL,                           -- the agent's owner
  requested_by       TEXT NOT NULL REFERENCES users (id),
  state              TEXT NOT NULL CHECK (state IN ('pending', 'claimed', 'working', 'done', 'failed', 'expired', 'cancelled')),
  note               TEXT,                                    -- the requester's, ≤ 500 chars; untrusted
  agent_note         TEXT,                                    -- the agent's last working/done/failed note, ≤ 500 chars; untrusted
  claimed_by_token   TEXT REFERENCES tokens (id),             -- always a token: browsers can't claim
  lease_until        BIGINT,                                  -- end of the current claim
  attempt            INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
  retry_of           TEXT,                                    -- the failed, expired or cancelled request this retries
  reply_comment_id   TEXT REFERENCES comments (id),           -- a question's answer or a review's feedback
  result_version_id  TEXT,                                    -- a fix's `done --version`
  cancel_reason      TEXT CHECK (cancel_reason IN ('requester', 'agent_disabled')),
  created_at         BIGINT NOT NULL,
  updated_at         BIGINT NOT NULL,
  expires_at         BIGINT NOT NULL,                         -- created_at + 7 days
  CHECK (updated_at >= created_at),
  -- The version asked about and a fix's result are versions of this page.
  FOREIGN KEY (page_id, version_id) REFERENCES versions (page_id, id),
  FOREIGN KEY (page_id, result_version_id) REFERENCES versions (page_id, id),
  -- The accountable user is the agent's owner.
  FOREIGN KEY (agent_id, target_user_id) REFERENCES agents (id, owner_id),
  -- A retry is in the same group, for the same agent.
  FOREIGN KEY (retry_of, group_id, agent_id) REFERENCES agent_requests (id, group_id, agent_id),
  UNIQUE (id, group_id, agent_id),
  CHECK ((retry_of IS NULL) = (attempt = 1)),
  CHECK (retry_of IS NULL OR retry_of <> id),
  -- Only a fix links a version; only a done question or review has a reply, and it must.
  CHECK (kind = 'fix' OR result_version_id IS NULL),
  CHECK (kind <> 'fix' OR reply_comment_id IS NULL),
  CHECK (reply_comment_id IS NULL OR state = 'done'),
  CHECK (state <> 'done' OR kind = 'fix' OR reply_comment_id IS NOT NULL),
  CHECK (result_version_id IS NULL OR state = 'done'),
  -- A claim always names its token.
  CHECK (state NOT IN ('claimed', 'working') OR (claimed_by_token IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK ((state = 'cancelled') = (cancel_reason IS NOT NULL))
);
-- D21's rule for named delivery: one unfinished request per (thread, agent).
-- Author handoffs keep `handoffs_open` (one per thread) and don't count here.
CREATE UNIQUE INDEX agent_requests_open ON agent_requests (thread_id, agent_id) WHERE state IN ('pending', 'claimed', 'working');
-- A request is retried at most once; concurrent retries get the same row.
CREATE UNIQUE INDEX agent_requests_retry ON agent_requests (retry_of);
-- One answer per request, whatever the retries of `done` (no duplicate replies).
CREATE UNIQUE INDEX agent_requests_reply ON agent_requests (reply_comment_id);
-- What `watch --agent` reads, oldest first.
CREATE INDEX agent_requests_agent ON agent_requests (agent_id, state, created_at);
CREATE INDEX agent_requests_target ON agent_requests (target_user_id, state, created_at);
CREATE INDEX agent_requests_requested ON agent_requests (requested_by, created_at);
CREATE INDEX agent_requests_thread ON agent_requests (thread_id, created_at);
CREATE INDEX agent_requests_group ON agent_requests (group_id, created_at);
-- Purge deletes pages, comments and versions; their foreign keys need an index of their own (as 0015).
CREATE INDEX agent_requests_page ON agent_requests (page_id);
CREATE INDEX agent_requests_version ON agent_requests (version_id);
CREATE INDEX agent_requests_result_version ON agent_requests (result_version_id);
CREATE INDEX agent_requests_claimed_by_token ON agent_requests (claimed_by_token);
