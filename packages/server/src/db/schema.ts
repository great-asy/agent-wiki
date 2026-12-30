/**
 * Kysely table types for the migrations in `packages/server/migrations/`.
 * Keep in step with them; `test/store/schema.test.ts` checks that every
 * table and column here exists in the migrated database and vice versa.
 *
 * Timestamps and byte sizes are integer milliseconds / bytes (D27); booleans
 * are 0/1; JSON columns are TEXT.
 */
import type { Generated } from "kysely";

export interface BlobsTable {
  sha256: string;
  size: number;
  created_at: number;
}

export interface UsersTable {
  id: string;
  handle: string;
  display_name: string;
  email: string | null;
  password_hash: string | null;
  role: "admin" | "member" | "visitor";
  created_at: number;
  disabled_at: number | null;
  avatar_sha256: string | null;
  /** Notifications up to this time have been seen (0013, D40). Null: none yet. */
  notifications_read_at: number | null;
}

export interface SpacesTable {
  id: string;
  name: string;
  title: string;
  kind: "personal" | "team";
  owner_id: string;
  default_visibility: "private" | "internal" | "public";
  /** A team space's picture (D35); NULL for none and always for personal spaces. */
  avatar_sha256: string | null;
  created_at: number;
}

export interface OidcIdentitiesTable {
  issuer: string;
  subject: string;
  user_id: string;
  created_at: number;
}

export interface OidcLoginsTable {
  state_hash: string;
  browser_hash: string;
  issuer: string;
  client_id: string;
  nonce: string;
  verifier: string;
  next_path: string;
  created_at: number;
  expires_at: number;
}

export interface SessionsTable {
  id: string;
  user_id: string;
  secret_hash: string;
  created_at: number;
  expires_at: number;
  user_agent: string | null;
  last_seen_at: number | null;
}

export interface InvitesTable {
  id: string;
  secret_hash: string;
  role: "admin" | "member" | "visitor";
  note: string | null;
  created_by: string;
  created_at: number;
  expires_at: number;
  used_by: string | null;
  used_at: number | null;
  revoked_at: number | null;
}

export interface TokensTable {
  id: string;
  user_id: string;
  name: string;
  secret_hash: string;
  scopes: string;
  space_id: string | null;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
}

export interface CliLoginsTable {
  poll_hash: string;
  code: string;
  client: string | null;
  requested_scopes: string;
  user_id: string | null;
  scopes: string | null;
  token_space_id: string | null;
  token_expires_at: number | null;
  token_id: string | null;
  created_at: number;
  expires_at: number;
  approved_at: number | null;
  denied_at: number | null;
  consumed_at: number | null;
  last_polled_at: number | null;
}

export interface SpaceMembersTable {
  space_id: string;
  user_id: string;
  role: "viewer" | "editor" | "admin";
  added_by: string;
  added_at: number;
}

export interface PagesTable {
  id: string;
  space_id: string;
  slug: string;
  title: string;
  kind: "html" | "md" | "slides" | "app";
  owner_id: string;
  visibility: "private" | "password" | "internal" | "public";
  password_hash: string | null;
  link_edit: number;
  display: string;
  live_version_id: string | null;
  live_number: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface PageAliasesTable {
  space_id: string;
  slug: string;
  page_id: string;
  created_at: number;
}

export interface VersionsTable {
  id: string;
  page_id: string;
  number: number;
  kind: "html" | "md" | "slides" | "app";
  title: string;
  body_sha256: string;
  body_size: number;
  note: string | null;
  author_id: string;
  token_id: string | null;
  base_version_id: string | null;
  forced: number;
  provenance: string;
  created_at: number;
}

export interface RenditionsTable {
  version_id: string;
  renderer: string;
  title: string | null;
  markdown_sha256: string;
  data_sha256: string;
  checks: string;
  created_at: number;
}

export interface FoldersTable {
  id: string;
  space_id: string;
  parent_id: string | null;
  name: string;
  depth: number;
  created_by: string;
  created_at: number;
}

export interface FolderItemsTable {
  folder_id: string;
  page_id: string;
  added_by: string;
  added_at: number;
}

export interface CommentsTable {
  id: string;
  page_id: string;
  thread_id: string;
  parent_id: string | null;
  author_id: string;
  token_id: string | null;
  body: string;
  anchor: string | null;
  anchor_version_id: string | null;
  state: "open" | "resolved" | null;
  resolved_by: string | null;
  resolved_note: string | null;
  resolved_at: number | null;
  created_at: number;
  edited_at: number | null;
  deleted_at: number | null;
}

export interface ReactionsTable {
  comment_id: string;
  user_id: string;
  name: "+1" | "-1" | "heart" | "tada" | "laugh" | "confused" | "eyes" | "rocket" | "check";
  created_at: number;
}

export interface GrantsTable {
  page_id: string;
  user_id: string;
  scope: "read" | "edit";
  granted_by: string;
  created_at: number;
}

/** Uploaded files (0016, D44). `page_id` null: only the owner can read it. */
export interface AssetsTable {
  id: string;
  sha256: string;
  size: number;
  mime: string;
  filename: string | null;
  alt: string | null;
  owner_id: string;
  space_id: string;
  page_id: string | null;
  created_at: number;
  deleted_at: number | null;
}

export interface VersionAssetsTable {
  version_id: string;
  asset_id: string;
}

/** The distinct blobs an app version's manifest names (0017, D45). */
export interface VersionFilesTable {
  version_id: string;
  sha256: string;
}

/** Optional image descriptions for the rendition API and mounts (D51). */
export interface RenditionCaptionsTable {
  version_id: string;
  provider: string;
  revision: string;
  entries: string;
  created_at: number;
}

/** Completed KB scans (0019, D50). */
export interface KbCheckpointsTable {
  checkpoint_hash: string;
  user_id: string;
  credential_id: string;
  scope: string;
  manifest: string;
  created_at: number;
  expires_at: number;
}

/**
 * Who read a page on a UTC day (0023, D54): deleted once `day` is before
 * today − 31 (the 30-day window plus the fold's lag, §18.4), never returned by
 * the API. `day` is the UTC day number, `floor(ms / 86_400_000)`. One row per
 * page, day and person: a person counts at most once per page per UTC day.
 */
export interface PageReadersTable {
  page_id: string;
  day: number;
  user_id: string;
}

/**
 * Daily read counts per page (0023, D54), folded from `page_readers`. Names
 * nobody. `readers` is also the day's reads (one per person per day). Deleted
 * on the same day as `page_readers` rows (§18.4).
 */
export interface PageReadsTable {
  page_id: string;
  day: number;
  readers: number;
}

/** PDFs and covers made from a version (0018, D47). */
export interface VersionExportsTable {
  version_id: string;
  /** `cover`, or `pdf:<paper>[:landscape]`. */
  kind: string;
  sha256: string;
  size: number;
  mime: string;
  created_at: number;
}

/** Who uploaded which file in the last 7 days, ahead of a publish (0017, D45). */
export interface BlobUploadsTable {
  user_id: string;
  sha256: string;
  created_at: number;
}

export interface EventsTable {
  seq: Generated<number>;
  id: string;
  type: string;
  page_id: string | null;
  actor_id: string | null;
  payload: string;
  created_at: number;
}

export interface WebhooksTable {
  id: string;
  space_id: string | null;
  creator_id: string;
  token_id: string | null;
  url: string;
  types: string;
  created_at: number;
  cursor_seq: number;
  pending_seq: number | null;
  attempts: Generated<number>;
  first_attempt_at: number | null;
  next_attempt_at: number;
  lease_id: string | null;
  lease_until: number | null;
}

export interface JobsTable {
  id: string;
  key: string;
  type: string;
  payload: string;
  state: "queued" | "running" | "done" | "failed";
  attempts: number;
  run_after: number;
  locked_until: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

/** People following a page they don't own (0009, D37). */
export interface SubscriptionsTable {
  user_id: string;
  page_id: string;
  created_at: number;
}

/** A thread handed to an agent (0010, §11.5, D21). Read state with core `effectiveState`. */
export interface HandoffsTable {
  id: string;
  page_id: string;
  thread_id: string;
  requested_by: string;
  target_user_id: string;
  target_session: string | null;
  state: "pending" | "claimed" | "working" | "done" | "failed" | "expired";
  note: string | null;
  agent_note: string | null;
  claimed_by_token: string | null;
  claimed_session: string | null;
  lease_until: number | null;
  result_version_id: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

/** A secret link that turns into a grant when redeemed (0011, §12.5, D38). */
export interface ShareLinksTable {
  id: string;
  page_id: string;
  secret_hash: string;
  scope: "read" | "edit";
  max_uses: number;
  uses: number;
  note: string | null;
  created_by: string;
  created_at: number;
  expires_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

/** A request for read or edit on a page (0011, §12.10, D38). */
export interface AccessRequestsTable {
  id: string;
  page_id: string;
  requester_id: string;
  scope: "read" | "edit";
  message: string | null;
  state: "pending" | "approved" | "rejected" | "withdrawn";
  decided_scope: "read" | "edit" | null;
  decided_by: string | null;
  decided_at: number | null;
  created_at: number;
}

/**
 * Where a fork's version 1 came from (0024, §7.10, D55): written with the
 * fork's page and version 1, never updated, deleted when either page is
 * purged. Shown as `forked_from` only to callers who can read the source now
 * (`canSeeForkSource`).
 */
export interface PageForksTable {
  /** The fork. */
  page_id: string;
  source_page_id: string;
  /** The pinned base: a version of `source_page_id`. */
  source_version_id: string;
  created_by: string;
  created_at: number;
}

/**
 * A request to take one version of a fork into its source (0024, D55). The
 * head is pinned; accepting applies exactly the head the reviewer names. At
 * most one `open` proposal per fork.
 */
export interface MergeProposalsTable {
  id: string;
  fork_page_id: string;
  /** The fork's source when the proposal was made. */
  target_page_id: string;
  /** A version of the fork. */
  head_version_id: string;
  state: "open" | "accepted" | "rejected" | "withdrawn";
  note: string | null;
  proposed_by: string;
  token_id: string | null;
  closed_by: string | null;
  closed_note: string | null;
  closed_at: number | null;
  /** The target version accepting made or kept; set exactly when `accepted`. */
  result_version_id: string | null;
  created_at: number;
  updated_at: number;
}

/**
 * A name an owner gives to one watcher (0027, §11.8, D58). Only the token in
 * `token_id` may claim the agent's requests; one token binds at most one agent.
 */
export interface AgentsTable {
  id: string;
  owner_id: string;
  name: string;
  discoverable: "owner" | "members";
  state: "active" | "disabled";
  /** The bound watcher's token; null when unbound. A revoked or expired token binds nothing. */
  token_id: string | null;
  bound_at: number | null;
  last_seen_at: number | null;
  created_at: number;
  updated_at: number;
  disabled_at: number | null;
}

/**
 * A fix, question or review sent to one named agent (0027, §11.8, D58). One
 * create call is a group; at most one unfinished request per (thread, agent).
 * Separate from `handoffs`, which keep D21's author-only rules.
 */
export interface AgentRequestsTable {
  id: string;
  group_id: string;
  page_id: string;
  thread_id: string;
  /** The version asked about; the same for every request of a group. */
  version_id: string;
  kind: "fix" | "question" | "review";
  agent_id: string;
  /** The agent's owner: the accountable user. */
  target_user_id: string;
  requested_by: string;
  state: "pending" | "claimed" | "working" | "done" | "failed" | "expired" | "cancelled";
  note: string | null;
  agent_note: string | null;
  claimed_by_token: string | null;
  lease_until: number | null;
  attempt: number;
  retry_of: string | null;
  /** A done question's answer or review's feedback; unique. */
  reply_comment_id: string | null;
  result_version_id: string | null;
  cancel_reason: "requester" | "agent_disabled" | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

/** What was indexed for a page (0012, §13.2, D39). */
export interface SearchPagesTable {
  page_id: string;
  version_id: string;
  slug: string;
  indexer: string;
  indexed_at: number;
}

/** A searchable piece of a page's live version; ordinal 0 is its title and slug (0012). */
export interface SearchChunksTable {
  id: Generated<number>;
  page_id: string;
  version_id: string;
  ordinal: number;
  heading: string | null;
  text: string;
  /** `text` and `heading` as ASCII tokens (core/search-terms.ts). */
  terms: string;
}

/** A link from one page's live version to another page (0012, §13.4). */
export interface PageRefsTable {
  page_id: string;
  target_id: string;
}

/** An author's link from a page to outside work (0012, §15.6). */
export interface PageLinksTable {
  page_id: string;
  url: string;
  rel: string;
  position: number;
  created_by: string;
  created_at: number;
}

/** Vectors of a page's body chunks, for semantic search (0014, D41). */
export interface PageVectorsTable {
  page_id: string;
  version_id: string;
  model: string;
  indexer: string;
  dims: number;
  hashes: string;
  /** `dims` signed bytes per chunk. */
  vectors: Uint8Array;
  created_at: number;
}

export interface IdempotencyKeysTable {
  actor_id: string;
  key: string;
  method: string;
  route: string;
  request_sha256: string;
  status: number;
  response: string;
  created_at: number;
  expires_at: number;
}

export interface Database {
  blobs: BlobsTable;
  users: UsersTable;
  spaces: SpacesTable;
  oidc_identities: OidcIdentitiesTable;
  oidc_logins: OidcLoginsTable;
  sessions: SessionsTable;
  invites: InvitesTable;
  tokens: TokensTable;
  cli_logins: CliLoginsTable;
  space_members: SpaceMembersTable;
  pages: PagesTable;
  page_aliases: PageAliasesTable;
  versions: VersionsTable;
  renditions: RenditionsTable;
  assets: AssetsTable;
  version_assets: VersionAssetsTable;
  version_files: VersionFilesTable;
  blob_uploads: BlobUploadsTable;
  version_exports: VersionExportsTable;
  rendition_captions: RenditionCaptionsTable;
  kb_checkpoints: KbCheckpointsTable;
  page_readers: PageReadersTable;
  page_reads: PageReadsTable;
  grants: GrantsTable;
  folders: FoldersTable;
  folder_items: FolderItemsTable;
  comments: CommentsTable;
  reactions: ReactionsTable;
  subscriptions: SubscriptionsTable;
  handoffs: HandoffsTable;
  page_forks: PageForksTable;
  merge_proposals: MergeProposalsTable;
  agents: AgentsTable;
  agent_requests: AgentRequestsTable;
  search_pages: SearchPagesTable;
  search_chunks: SearchChunksTable;
  page_refs: PageRefsTable;
  page_links: PageLinksTable;
  share_links: ShareLinksTable;
  access_requests: AccessRequestsTable;
  page_vectors: PageVectorsTable;
  webhooks: WebhooksTable;
  events: EventsTable;
  jobs: JobsTable;
  idempotency_keys: IdempotencyKeysTable;
}

/** Table names, for the schema test. */
export const TABLES: Record<keyof Database, readonly string[]> = {
  blobs: ["sha256", "size", "created_at"],
  users: [
    "id",
    "handle",
    "display_name",
    "email",
    "password_hash",
    "role",
    "created_at",
    "disabled_at",
    "avatar_sha256",
    "notifications_read_at",
  ],
  spaces: [
    "id",
    "name",
    "title",
    "kind",
    "owner_id",
    "default_visibility",
    "avatar_sha256",
    "created_at",
  ],
  oidc_identities: ["issuer", "subject", "user_id", "created_at"],
  oidc_logins: [
    "state_hash",
    "browser_hash",
    "issuer",
    "client_id",
    "nonce",
    "verifier",
    "next_path",
    "created_at",
    "expires_at",
  ],
  sessions: [
    "id",
    "user_id",
    "secret_hash",
    "created_at",
    "expires_at",
    "user_agent",
    "last_seen_at",
  ],
  invites: [
    "id",
    "secret_hash",
    "role",
    "note",
    "created_by",
    "created_at",
    "expires_at",
    "used_by",
    "used_at",
    "revoked_at",
  ],
  tokens: [
    "id",
    "user_id",
    "name",
    "secret_hash",
    "scopes",
    "space_id",
    "created_at",
    "expires_at",
    "last_used_at",
    "revoked_at",
  ],
  cli_logins: [
    "poll_hash",
    "code",
    "client",
    "requested_scopes",
    "user_id",
    "scopes",
    "token_space_id",
    "token_expires_at",
    "token_id",
    "created_at",
    "expires_at",
    "approved_at",
    "denied_at",
    "consumed_at",
    "last_polled_at",
  ],
  space_members: ["space_id", "user_id", "role", "added_by", "added_at"],
  pages: [
    "id",
    "space_id",
    "slug",
    "title",
    "kind",
    "owner_id",
    "visibility",
    "password_hash",
    "link_edit",
    "display",
    "live_version_id",
    "live_number",
    "created_at",
    "updated_at",
    "deleted_at",
  ],
  page_aliases: ["space_id", "slug", "page_id", "created_at"],
  versions: [
    "id",
    "page_id",
    "number",
    "kind",
    "title",
    "body_sha256",
    "body_size",
    "note",
    "author_id",
    "token_id",
    "base_version_id",
    "forced",
    "provenance",
    "created_at",
  ],
  renditions: [
    "version_id",
    "renderer",
    "title",
    "markdown_sha256",
    "data_sha256",
    "checks",
    "created_at",
  ],
  grants: ["page_id", "user_id", "scope", "granted_by", "created_at"],
  folders: ["id", "space_id", "parent_id", "name", "depth", "created_by", "created_at"],
  folder_items: ["folder_id", "page_id", "added_by", "added_at"],
  comments: [
    "id",
    "page_id",
    "thread_id",
    "parent_id",
    "author_id",
    "token_id",
    "body",
    "anchor",
    "anchor_version_id",
    "state",
    "resolved_by",
    "resolved_note",
    "resolved_at",
    "created_at",
    "edited_at",
    "deleted_at",
  ],
  reactions: ["comment_id", "user_id", "name", "created_at"],
  subscriptions: ["user_id", "page_id", "created_at"],
  handoffs: [
    "id",
    "page_id",
    "thread_id",
    "requested_by",
    "target_user_id",
    "target_session",
    "state",
    "note",
    "agent_note",
    "claimed_by_token",
    "claimed_session",
    "lease_until",
    "result_version_id",
    "created_at",
    "updated_at",
    "expires_at",
  ],
  page_forks: ["page_id", "source_page_id", "source_version_id", "created_by", "created_at"],
  merge_proposals: [
    "id",
    "fork_page_id",
    "target_page_id",
    "head_version_id",
    "state",
    "note",
    "proposed_by",
    "token_id",
    "closed_by",
    "closed_note",
    "closed_at",
    "result_version_id",
    "created_at",
    "updated_at",
  ],
  agents: [
    "id",
    "owner_id",
    "name",
    "discoverable",
    "state",
    "token_id",
    "bound_at",
    "last_seen_at",
    "created_at",
    "updated_at",
    "disabled_at",
  ],
  agent_requests: [
    "id",
    "group_id",
    "page_id",
    "thread_id",
    "version_id",
    "kind",
    "agent_id",
    "target_user_id",
    "requested_by",
    "state",
    "note",
    "agent_note",
    "claimed_by_token",
    "lease_until",
    "attempt",
    "retry_of",
    "reply_comment_id",
    "result_version_id",
    "cancel_reason",
    "created_at",
    "updated_at",
    "expires_at",
  ],
  search_pages: ["page_id", "version_id", "slug", "indexer", "indexed_at"],
  search_chunks: ["id", "page_id", "version_id", "ordinal", "heading", "text", "terms"],
  page_refs: ["page_id", "target_id"],
  page_links: ["page_id", "url", "rel", "position", "created_by", "created_at"],
  page_vectors: [
    "page_id",
    "version_id",
    "model",
    "indexer",
    "dims",
    "hashes",
    "vectors",
    "created_at",
  ],
  share_links: [
    "id",
    "page_id",
    "secret_hash",
    "scope",
    "max_uses",
    "uses",
    "note",
    "created_by",
    "created_at",
    "expires_at",
    "last_used_at",
    "revoked_at",
  ],
  access_requests: [
    "id",
    "page_id",
    "requester_id",
    "scope",
    "message",
    "state",
    "decided_scope",
    "decided_by",
    "decided_at",
    "created_at",
  ],
  assets: [
    "id",
    "sha256",
    "size",
    "mime",
    "filename",
    "alt",
    "owner_id",
    "space_id",
    "page_id",
    "created_at",
    "deleted_at",
  ],
  version_assets: ["version_id", "asset_id"],
  version_files: ["version_id", "sha256"],
  blob_uploads: ["user_id", "sha256", "created_at"],
  rendition_captions: ["version_id", "provider", "revision", "entries", "created_at"],
  kb_checkpoints: [
    "checkpoint_hash",
    "user_id",
    "credential_id",
    "scope",
    "manifest",
    "created_at",
    "expires_at",
  ],
  page_readers: ["page_id", "day", "user_id"],
  page_reads: ["page_id", "day", "readers"],
  version_exports: ["version_id", "kind", "sha256", "size", "mime", "created_at"],
  webhooks: [
    "id",
    "space_id",
    "creator_id",
    "token_id",
    "url",
    "types",
    "created_at",
    "cursor_seq",
    "pending_seq",
    "attempts",
    "first_attempt_at",
    "next_attempt_at",
    "lease_id",
    "lease_until",
  ],
  events: ["seq", "id", "type", "page_id", "actor_id", "payload", "created_at"],
  jobs: [
    "id",
    "key",
    "type",
    "payload",
    "state",
    "attempts",
    "run_after",
    "locked_until",
    "last_error",
    "created_at",
    "updated_at",
  ],
  idempotency_keys: [
    "actor_id",
    "key",
    "method",
    "route",
    "request_sha256",
    "status",
    "response",
    "created_at",
    "expires_at",
  ],
};
