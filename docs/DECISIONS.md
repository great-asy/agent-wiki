# Decisions to confirm

Choices the design (`docs/design/`) makes that are not obvious, that differ from the README or from merged code, or that the contract files (#4, #5, #6) depend on. Each has a **recommendation** and why. Maintainers go through them: agree → the contract files follow the recommendation; disagree → change it here and in the design section in the same PR.

Status: **proposed** unless an entry says otherwise, until the `contract` PR that adopts it merges. Mark an entry **decided** (with the PR number) when it does.

Terms: *contract files* = `api/openapi.yaml`, `packages/server/migrations/0001_init.sql`, `docs/errors.md`, `packages/core/src/permissions.ts`.

---

## Identity and naming

### D1. More id prefixes

- Status: **decided** (#25, `core/ids.ts`).
- Context: `core/ids.ts` (#16) has `pg v cm ast sp fd ho tk`. The schema also needs users, sessions, share links, access requests, events, webhooks, jobs, and request ids.
- **Recommendation**: add `usr_`, `ses_`, `sl_`, `ar_`, `ev_`, `wh_`, `job_`, `req_`. Same 12-char body.
- Why: one generator, one validator, ids self-describe in logs and errors. `usr_` rather than `u_` so it reads clearly next to handles.
- Code change: `ID_PREFIXES` in `core/ids.ts`.

### D2. Personal space name = user handle

- Status: **decided** (#23), enforced by the app: a user and their personal space (named with the handle) are created in one transaction, so a handle that matches an existing space name fails on `spaces.name UNIQUE`. The schema guarantees unique space names and one personal space per user, not that the name equals the handle. Handle renames (and space aliases) wait until a rename command exists.

- **Recommendation**: every user gets a personal space whose `name` is their handle; spaces and handles share one namespace (a team space can't be called `alice` if a user `alice` exists, and vice versa). Handles and space names use the slug rule (`[a-z0-9]` + inner hyphens, 1–64).
- Why: `awiki://alice/q4-report` reads naturally; no `~` or `u/` prefix to explain; default publish target needs no flag.
- Also decide: whether renaming a handle renames the personal space (recommended: yes, old name becomes a space alias).

## Errors and API

### D3. Error shape and codes

- Status: **decided** (#25, `core/errors.ts`, `docs/errors.md`, `api/openapi.yaml`).
- Context: merged `core/errors.ts` has `{ code, message, hint, details? }` and six codes. hum's experience: agents act fastest on a list of exact next commands.
- **Recommendation**:
  - Keep lower-case `snake_case` codes (already merged).
  - Add `next: string[]` (commands to copy, placeholders filled in), `request_id`, `retryable: boolean`. Keep `hint` (one sentence for people).
  - Codes for v0.1: `invalid_argument`, `unauthenticated`, `forbidden`, `not_found`, `gone`, `conflict`, `payload_too_large`, `idempotency_key_reused`, `rate_limited`, `unavailable`, `internal`. Full table in `docs/errors.md`.
- Why: `gone` lets owners see a restore hint for deleted pages (§12.9); `payload_too_large` and `rate_limited` are distinct actions for agents; `retryable` lets clients retry without hardcoding codes.
- Code change: `AwikiError` gets `next` and `retryable` options; `ERROR_STATUS` grows.

### D4. Idempotency keys kept 7 days

- Status: **decided** (#25, `api/openapi.yaml`).
- **Recommendation**: 7 days, keyed by `(actor, key)`, body hash checked; mismatched body → `422 idempotency_key_reused`.
- Why: agents retry within minutes; a week covers paused sessions resumed later; the conflict rule (base version) is the real protection against duplicates after expiry, so longer retention buys little.

### D12. No symbolic version names

- Status: **decided** (#25, `api/openapi.yaml`).
- **Recommendation**: only `@N`, `@vN`, `@v_…` and "live" (no suffix). No `@latest`, `@published`, `@stable`.
- Why: one meaning per name; responses always return the concrete version, so clients pin follow-up reads.

### D13. Publishing to an aliased address

- Status: **decided** (#25, `api/openapi.yaml`).
- Context: after a rename, `team/old` is an alias of the page now at `team/new`.
- **Recommendation**: creating a page at `team/old` fails with `conflict` (`details.reason = "slug_aliased"`, `next` shows the page it points to) unless `--slug old` is given explicitly, in which case the alias is removed and the new page takes the slug.
- Why: an agent that blindly republishes a file whose binding was lost shouldn't silently hijack an address people bookmarked; an explicit choice is fine.

## Storage and schema

### D5. `readableWhere` next to `canRead`, proven equal by a property test

- Status: **decided** (#24).

- **Recommendation**: `core/permissions.ts` exports both the predicate and a Kysely expression; a property test (random actors, pages, grants, memberships in SQLite) asserts they agree. List/search code must use `readableWhere`; reviewers reject ad-hoc permission SQL.
- Why: hard rule 6 says "one permission check" but lists need SQL; this keeps one source and makes drift a failing test.
- Consequence: `core` depends on Kysely's types (type-only import in the predicate file, so `core` still has no runtime DB code).

### D6. Kysely + plain-SQL migrations, portable subset

- **Recommendation**: queries through Kysely (SQLite and Postgres dialects); migrations as `.sql` files run by a ~100-line runner; the portable subset of §6.1 (TEXT ids, BIGINT ms timestamps and sizes, INTEGER 0/1 booleans, TEXT JSON, CHECK instead of enums, no arrays); per-dialect file pairs only where no portable form exists (the outbox sequence, RLS, FTS/vector objects). Postgres connections install an int8 → number parser so both engines return integers.
- Why: typed queries without an ORM's magic; migrations reviewable as SQL; one migration set (hard rule 10).
- Alternatives considered: Drizzle (schema in TS, but dual-dialect support is weaker), raw SQL everywhere (no types).

### D14. Top-level folder name uniqueness enforced in the app

- Context: `UNIQUE (space_id, parent_id, name)` doesn't catch duplicates when `parent_id IS NULL` in either engine.
- **Recommendation**: check in the folder-create transaction; plus a partial unique index `ON folders (space_id, name) WHERE parent_id IS NULL` (both engines support it).
- Status: index added in `0005_folders` (D31).

### D27. Timestamps are integer milliseconds

- Status: **decided** (#23 schema: stored as `BIGINT` so they fit in Postgres; #25 `api/openapi.yaml`).
- **Recommendation**: every timestamp column and API field is an integer (ms since epoch, UTC). The CLI formats them for humans.
- Why: identical in SQLite and Postgres, no timezone ambiguity, trivially sortable; JSON stays simple.

### D28. Title is part of a version

- Status: **decided** (#23).

- **Recommendation**: `versions.title` is stored per version; changing only the title creates a new version with the same body blob; `pages.title` mirrors the live version.
- Why: history shows title changes; the "unchanged" check is "same body, kind and title" (§7.7). Cost: one row, no extra blob.

## Reader and security

### D7. Reader UI in Preact + Vite

- **Recommendation**: Preact (≈ 4 KB) with Vite builds for the shell and the bridge; no CSS framework.
- Why: the shell loads on every page view; small and fast beats ecosystem size here. React-compatible API keeps contributors productive.

### D8. Visitors are not "internal"

- Status: **decided** (#24).

- **Recommendation**: `internal` = signed-in `member` or `admin`. Visitors see only pages granted to them, pages in spaces they belong to, and `public` pages.
- Why: deployments invite outsiders; "internal" should mean what it says. See Q1 for a possible setting later.

### D9. Content origin on another site; external `https:` allowed by default

- **Recommendation**:
  - Production requires `content_url` on a different registrable domain than `public_url`; startup warns (doesn't fail) otherwise.
  - The iframe sandbox never includes `allow-same-origin`.
  - CSP allows `https:` sources by default (`content.external = "https"`), switchable to `"none"`.
- Why: different site + opaque origin is defence in depth against session theft; agent-written pages commonly use CDN libraries, and blocking them by default would break most pages on day one.

### D10. Passes: stateless HMAC, 10 minutes

- **Recommendation**: `payload.HMAC` passes, not stored; lifetime 10 minutes; the shell refreshes before expiry; the content origin serves only the version and assets named by the pass.
- Why: no DB lookup on content requests; revocation delay ≤ 10 minutes is acceptable for reading (writes are checked on every API call).

### D11. Bridge messages never trigger writes

- **Recommendation**: the shell treats every `postMessage` from the iframe as untrusted data. Messages can move the UI (scroll, highlight, show a selection popover), but a write (comment, handoff, react, share) always needs a click or keypress inside the shell's own UI.
- Why: author scripts can forge bridge messages (§16.1 T2).

### D17. Re-anchoring in the browser, not written back

- Status: **decided** (#101).
- **Recommendation**: the bridge re-anchors on load; results aren't saved; the server only computes a `found_in_live` hint for the CLI.
- Why: the browser has the real DOM; writing back re-anchored positions would compound errors across versions.
- **Details**:
  - The hint is computed from the live version's stored body, not from the rendition: the rendition is Markdown, so its `**`, `|` and link syntax would hide unchanged quotes.
  - It is opt-in (`GET /pages/{id}/comments?found_in_live=true`, sent by `awiki comments`), so the reader's thread refreshes don't pay for it.
  - It is `true`, `false` or `null`. Null means the server can't tell (the text may be drawn by scripts, an element anchor without `text`, a search over budget): an agent should open the page rather than assume the text is gone.
  - Matching is one function in `core`, shared by the bridge, the server and the CLI, so they agree on what "still there" means.

### D20. No permission cache

- **Recommendation**: evaluate permissions on every API request in v0.x; passes (D10) already avoid checks on content requests.
- Why: correctness over speed until measurements say otherwise; caching permissions is a classic source of leaks after revocation.

### D25. When `read` wraps content as untrusted

- **Recommendation**: wrap unless every version of the page was authored by the reading actor's user. Comments are always wrapped (except the actor's own, which are still marked but not wrapped).
- Why: an agent reading its own page doesn't need the noise; anything with another author might carry injected instructions.

## Publishing and the CLI

### D15. diff3 merge lives in `core`

- Status: **decided** (#28): own implementation in `core/src/diff/` (Myers with patience anchoring and a work budget, diff3 merge), no dependency.

- **Recommendation**: line-based diff and diff3 in `core` (own implementation or a small dependency), used by `awiki diff`, `awiki pull` and the local review server.
- Why: one merge behaviour everywhere; testable without I/O.

### D18. Initial limits

- Status: **decided** (#25; body size and list page size are in `api/openapi.yaml`, the rest are config defaults).

| Limit | Initial value |
| --- | --- |
| Page body (after asset extraction) | 10 MiB |
| Inline image extracted to an asset | > 64 KiB |
| Asset upload | 50 MiB |
| App bundle | 200 MiB, 5,000 files |
| Quota (assets and app files) | 1 GiB per personal space, 5 GiB per team space |
| Comment body | 10,000 chars |
| Note | 200 chars |
| Rate limits | 60 writes/min, 600 reads/min per actor; 10 publishes/min per page |
| List page size | 50 default, 200 max |

All configurable (`limits.*`, §18.2).

### D19. Provenance privacy

- **Recommendation**: by default the CLI sends `host` as a salted hash (stable per machine, not reversible), `cwd` relative to the git root (or basename), `source` relative to cwd, git remote without credentials; `--provenance full` sends raw values; `--provenance none` sends only `client` and `agent`.
- Why: provenance is visible to page managers; raw home-directory paths and hostnames leak more than needed.

### D21. Handoff targeting

- **Recommendation**: a handoff targets the live version's author and, if known, the agent session that published it. That session's `watch` gets first claim; after 2 minutes unclaimed, any `watch` by the same user may claim it. Claims expire after 10 minutes without a `working` update; pending handoffs expire after 7 days.
- Why: the authoring session has the context; but sessions end, and feedback shouldn't be stuck.
- **Contract** (the second v0.2 contract, D36):
  - **Routes**: `POST /comments/{id}/handoffs`, `GET /handoffs` (`role=target|requested`), `GET /handoffs/{id}`, `POST /handoffs/watch`, `POST /handoffs/{id}/{claim,working,done,failed}`. Threads are root comments, so handoffs hang off `/comments` rather than a `/threads` path. Watch is a POST because it claims; `:watch` in a path is awkward for routers.
  - **Permissions** (`core/permissions.ts`): `handoffDenial` (create: `canEdit`'s rule, tokens need `comment` instead of `write`) and `handoffClaimDenial` (claim and update: the target user, who can still read the page; tokens need `comment`). Browser sessions may claim too; the reader does not offer it.
  - **States and timing** (`core/handoffs.ts`): every `working` renews the 10-minute claim, so `working` handoffs lapse too, not only `claimed` ones; a lapsed claim is `pending` again. Only the token holding the claim may update it. Expiry is computed on read (`effectiveState`); events are written only for stored changes.
  - **One unfinished handoff per thread** (`handoffs_open` partial unique index; `409 handoff_open`). Handing off a resolved thread is `409 thread_resolved`.
  - **Payloads**: `HandoffEventData` carries ids and the target, never notes; `GET /events` delivers `handoff.*` to the target and the requester.
  - Not in v0.2: cancelling a handoff (it can fail or expire), and handoffs to someone other than the live version's author.
- Status: **decided** (#110).

### D22. Review-server notes and publishing

- **Decision**: notes stay local unless asked. `awiki publish <file> --with-review-notes` posts the open threads of the file's review as comments on the new version, with their anchors and replies. Resolved and deleted notes stay behind.
  - They are posted by the person who publishes. What the agent wrote starts with "Agent:", because a comment has one author and it isn't the agent.
  - The CLI remembers which note became which comment (state directory, per file and page), so publishing again posts only new notes, and a run that stopped halfway can be repeated.
- Why: a review is a conversation before publishing; most of it is settled by then. The rest is worth keeping when others will read the page.
- Status: **decided** (#133). Answers Q5.

### D26. Grants and team spaces move into v0.1

- Status: **decided** (#25): `api/openapi.yaml` has the grant and space-member routes, and the README roadmap is updated.

- Context: the README roadmap puts grants and spaces in v0.3.
- **Recommendation**: v0.1 includes per-page user grants and team-space creation (membership management via CLI by space admins); share links, access requests and folders stay in v0.3. Update the README roadmap in the PR that adopts this.
- Why: without grants, the only way to share a private page is to make it internal or public, which defeats the point of private; grants are one table and three routes.

### D30. Accounts: invites, password change, signed-in browsers

- Context: v0.1 has one account, the bootstrap admin. The account center and invite sign-up in the reviewed UI design need people to join, change their password and see where they are signed in. §18.2 already sets `signup = invite` as the default; nothing defined an invite.
- **Recommendation**:
  - **Invites.** Deployment admins create single-use links with a role (`member` default, `visitor`, `admin`), a lifetime of 1–30 days (default 7) and an optional note. The link is `<public_url>/invite#<code>`: the 32-byte code sits in the fragment so it never reaches logs or `Referer`, and is stored only as its sha256 (`invites` table, `inv_` ids). Checking and accepting take the code in a POST body, are rate-limited like sign-in, and answer the same `404` for unknown, used, expired and revoked codes. Accepting creates the user and their personal space, and signs a browser in.
  - **Handles are chosen by the invitee** and never change (D2). A taken handle is `409 conflict`, `reason: "handle_taken"`.
  - **Account passwords are at least 12 characters** (page passwords keep their own 8-character minimum). Changing one needs the current password and ends the user's other browser sessions; API tokens stay, since they are revoked separately.
  - **Signed-in browsers.** `GET /me/sessions` lists sessions with `last_seen_at` (new column, written at most once a minute) so people can end one, or all but the current one.
  - **Profile.** Only the display name is editable (`PATCH /me/profile`).
  - **CLI parity (hard rule 1):** `awiki invite create|ls|revoke|accept`, `awiki password`, `awiki sessions ls|revoke`, `awiki profile set --name`.
  - **Not in this decision:** admin user management (disable a user, reset someone's password). It needs its own design; until then an admin can revoke invites but not remove accounts.
- Why: an invite-only deployment with no invites can't grow beyond its admin, and a shared admin password is worse than any of the above.
- Status: **decided** (contract #63, implementation #72).

### D31. Folders move into v0.1

- Context: §12.8 planned folders for v0.3. The home page (#60) lists pages by space only, and people asked for folders as soon as there were more than a few pages.
- **Recommendation**:
  - **Schema as designed in §6** (`folders`, `folder_items`, migration `0005_folders`), with the D14 partial index for top-level names.
  - **Rules from §12.8, unchanged:** a folder belongs to a space and nests at most 3 levels; names are 1–24 characters without `/`; folders never change who can open a page.
  - **Who can do what.** Creating, renaming, moving and deleting folders, and adding or removing pages, all need `canCreateIn` on the folder's space (own personal space, or editor/admin of a team space). Adding a page also needs `canRead` on it; an unreadable page is `404`. Seeing a space's folders needs a role in it (personal space: its owner) or deployment admin. No new permission predicate.
  - **Listing a folder** is `GET /pages?folder=fd_…`: the same permission filter as every page list, applied before pagination (hard rule 6). Only direct members; subfolders are listed separately.
  - **Deleting a folder** removes its subfolders and listings, never pages.
  - **Sibling names compare without case** ("Reports" and "reports" clash), so a path typed in any case finds one folder. The database's unique index is the case-sensitive backstop.
  - **Paths, not ids, in the CLI**: `awiki folder ls|mkdir|add|remove|mv|rm "<a/b/c>" [--space s]`, `awiki publish <file> --folder "<path>"`. The API takes ids; the CLI resolves paths through `GET /spaces/{space}/folders`.
- Why: folders are the main way people asked to find their own pages; the design was already settled, only the milestone moves.
- Status: **decided** (contract #68, implementation #74).

### D32. Comments: threads, anchors and reactions first; handoffs next

- Context: §11 designs comments and the agent loop for v0.2. People reviewing pages asked for highlight-and-comment first; handoffs (§11.5) and `awiki watch` (§11.6) build on comments but add a state machine, long polling and claim rules.
- **Recommendation**:
  - **This contract:** `comments` and `reactions` (migration `0006_comments`), the routes in §9's v0.2 row for comments, resolve/reopen and reactions, and `canComment` / `commentDenial` in `core/permissions.ts` as §12.4 defines it (read + signed-in user + `display.comments = on` + the token's `comment` scope).
  - **Handoffs, watch and page events (SSE) get their own contract** right after, so this one can be reviewed and built on its own.
  - **Replies carry no anchor or state.** The table enforces `state` only on roots (`CHECK ((parent_id IS NULL) = (state IS NOT NULL))`).
  - **Reactions are a fixed set of names** (`+1`, `-1`, `heart`, `tada`, `laugh`, `confused`, `eyes`, `rocket`, `check`), not free emoji. That keeps them URL-safe in `PUT /comments/{id}/reactions/{name}` and comparable across clients. The reader draws them as emoji.
  - **Anchors are validated by shape** (OpenAPI `Anchor`, ≤ 4 KiB). The server never re-anchors; the reader does that against the real DOM (§11.3, D17).
  - **Who does what** (§11.1): `canComment` to comment, reply and react; the author edits; the author or `canManage` deletes (soft); the thread author or `canEdit` resolves and reopens.
  - **Untrusted** (hard rule 8): the CLI and MCP wrap bodies, quotes and names with `core/untrusted.ts` when handing them to an agent.
- Why: highlight comments are the review loop people use most; the handoff machinery can follow without blocking it.
- Status: **decided** (contract #67, implementation #76). Handoffs, watch and SSE are milestone v0.2 (D36).

### D33. Profile pictures

- Context: the account center needs a picture; D30 left only the display name editable.
- **Recommendation**:
  - `users.avatar_sha256` points at a blob (`0007_avatars`), stored like page bodies. NULL means the reader draws initials on a colour picked from the handle.
  - Upload is the raw image to `PUT /me/avatar`: PNG, JPEG or WebP by magic bytes, ≤ 1 MiB. **No SVG** (it can carry script). The browser crops and scales to 256×256 before sending, so the server needs no image library (no new dependency).
  - Served from `GET /users/{user}/avatar` to signed-in users only, with `nosniff` and `default-src 'none'`. `UserRef.avatar_url` includes a version so it can be cached.
  - CLI: `awiki profile set --avatar <file>` / `--no-avatar`.
- Status: **decided** (#147).

### D34. Shared with me and Trash on the page list

- Context: the reviewed home design has "Shared with me" and "Trash" views. Delete and restore exist (§7.8), and `readableWhere({ includeDeleted })` already defines a trash (`canSeeInTrash`), but no route lists either.
- **Recommendation**:
  - Two flags on `GET /pages`, not new routes, so they combine with `space`, `kind`, `owner`, `folder` and `q` and keep one filtered, paginated query (hard rule 6).
  - `shared=true`: pages with a user grant to the caller that the caller does not own. Pages readable through space membership or `internal` visibility are not "shared with me"; they are in the space views.
  - `trash=true`: deleted pages only, as `canSeeInTrash` (could manage it, token can read, token's space), sorted by `deleted_at` descending. `Page.purge_at` is `deleted_at + 30 days` (§18.4), so clients don't hard-code the window. Signed-out callers get an empty list.
  - CLI: `awiki list --shared`, `awiki list --trash`. The reader's "Move to trash" and "Restore" use the existing routes (`awiki delete`, `awiki restore`).
- Status: **decided** (#79).

### D35. Space settings and space pictures

- Context: team spaces have routes in the contract (D26) but no way to rename one or change its default visibility, and the reviewed design adds a settings page. People also want a picture per space, like profile pictures (D33).
- **Recommendation**:
  - `PATCH /spaces/{space}` changes `title` and `default_visibility`. Space admins (and deployment admins) only. A personal space's title follows its owner's display name (D30), so only `default_visibility` can change there. Names never change (D2).
  - Team spaces get a picture: `spaces.avatar_sha256` (`0008_space_avatars`), `PUT/DELETE /spaces/{space}/avatar` for space admins, with D33's rules (PNG/JPEG/WebP by magic bytes, ≤ 1 MiB, no SVG, the browser crops to 256×256). It is served from `GET /spaces/{space}/avatar` to whoever can see the space.
  - A personal space has no picture of its own: `Space.avatar_url` is its owner's profile picture, so changing the profile picture changes both.
  - Someone who can see a space but isn't its admin gets `403` on these writes. Someone who can't see it gets `404`, as for `GET /spaces/{space}`.
  - CLI: `awiki space set <name> [--title] [--default-visibility] [--avatar <file> | --no-avatar]`.
- Status: **decided** (#82).

## Search and later features


### D36. v0.2 scope and the choices made when planning it

- Context: v0.1 shipped more than §21 planned: accounts and invites (D30), folders (D31), text-anchored comments with threads and reactions (D32), profile and space pictures (D33, D35), shared-with-me and trash (D34), space settings (D35). v0.2 is planned from what is left of the review loop (§20.2), as the issues in milestone v0.2.
- **Decisions**:
  - **Two contracts.** Page events, my events and subscriptions come first; handoffs and watch follow, so SSE and live reload can start before the handoff state machine is settled.
  - **Handoff token scope.** Claiming and updating a handoff needs a token with the `comment` scope (and being the handoff's target user). `handoff done --version` only links a version already published with `write`.
  - **No job runner yet.** Handoff expiry (claims after 10 minutes, pending handoffs after 7 days) is computed when handoffs are read; §4.5's job queue waits until something needs it.
  - **One server instance.** v0.2 streams and long polls wake up in process. Several instances (Postgres LISTEN/NOTIFY) stay in v0.5 (§20.5).
  - **MCP stays in v0.4** (§17.3); in v0.2 agents learn the CLI from the skill pack.
- Status: **decided** (#91).

### D37. Event streams and subscriptions

- Context: §15.1 defines the outbox and §15.2 two SSE streams; the v0.2 review loop (live reload, `awiki watch`) needs both, with rules for what "relevant to me" means and how the outbox stays private (hard rule 9). This is the first of the two v0.2 contracts (D36).
- **Decisions**:
  - **Routes**: `GET /events` (signed-in), `GET /pages/{id}/events` (`canRead`), `GET|PUT|DELETE /pages/{id}/subscription`. Both streams answer `text/event-stream`, or one JSON page (`{ items, last_seq }`) with `Accept: application/json` for clients that poll.
  - **Resume** with `Last-Event-ID` or `?after=<seq>`; a stream without either starts at the newest event. Filter with `?types=` (`comment.*` matches a group). Keep-alive comment every 25 s.
  - **Payloads are ids and metadata only**, never bodies and never titles (§15.1 allowed titles for readers; leaving them out means no delivery path can leak one). A version `note` is kept and marked untrusted for agents. Event types: `page.created|published|updated|deleted|restored`, `comment.created|edited|deleted` (with `thread`, `parent`, `mentions`), `thread.resolved|reopened`, `reaction.added|removed` (with `thread`). Grant changes stay `page.updated` with `changed: ["grants"]`.
  - **Relevant to me** (`GET /events`): pages I own or subscribe to, threads I started or replied in, events whose `mentions` name me; never events I caused. Handoff events join with the handoffs contract.
  - **Permission at delivery, not at write.** Each event is delivered only if the receiver can read the page then (`canRead`; for a deleted page `canManage`, since only managers can restore it). Streams re-check access every 60 s and end with `stream.closed` when it is lost.
  - **Subscriptions** (`0009_subscriptions`) are a plain `(user, page)` row; the per-type `events` column of the §6 draft is dropped, since `?types=` filters streams. Following needs `canRead`; tokens need only `read`, because it changes nothing but my own stream. Unfollowing always succeeds.
  - **Tokens** read both streams with the `read` scope.
- Why: the reader and agents get the same feed, and an event never says more than the receiver could already read.
- Status: **decided** (#92). Amended by D55.
### D38. Share links and access requests

- Context: v0.3 adds both (§12.5, §12.10, §20.3 acceptance item 3). §12.9 says a request for access "reveals nothing but the id they already have", and private pages must stay private (hard rule 9). Contract issue #120.
- **Decisions**:
  - **Share links** (`0011_sharing`): created, listed and revoked by those who pass `canManage(…, "share")`. `scope` read or edit (default read), `max_uses` 1–100 (default 1), `expires_in_days` 1–30 (default 7), an optional note for managers. The secret is 32 random bytes in the URL fragment (`<public_url>/share#<secret>`), stored as sha256, sent to `POST /share-links/redeem` in the body: the same pattern as invites (D30), and why redeem isn't `/share-links/:secret/redeem` as §9.6 first had it.
  - **Redeeming** needs a signed-in user (`redeemDenial`): visitors may, so a link is how outsiders get one page. It creates a grant or raises read to edit, never lowers one; if the caller already has that access no use is counted (`granted: false`). Every dead case (unknown, revoked, used up, expired, deleted page, token for another space) is one `404`. Uses are counted with a compare-and-set, so concurrent redemptions can't exceed `max_uses`. Revoking a link leaves the grants it made.
  - **Access requests** need a signed-in user (`canRequestAccess`), and always answer `202 { state: "pending" }` with no id, whether or not the page exists, is deleted or is readable; a request is stored only when there is a page to ask about. The single exception is a caller who can already read the page and already has the asked access: `409 already_has_access`, which tells them nothing new. At most one pending request per page and requester; a repeat keeps the first.
  - **No requester-side list**, and **no event to the requester on rejection**: either would confirm that a page exists. The requester learns of approval from `access.decided` on their stream (they can read the page by then) or by opening it.
  - **Deciding** is `canManage(…, "share")`. Approval creates or raises a grant (`decided_scope`, default the asked scope, may differ) and emits `page.updated` with `changed: ["grants"]` (D37) and `access.decided`. Deciding twice is `409 access_request_decided`. `GET /access-requests` lists requests on pages the caller manages, filtered before pagination.
  - **Events**: `access.requested` and `access.decided` carry ids and scopes only, never the message. They are delivered to those who can manage the page, and `access.decided` also to the requester when approved.
  - **Messages are untrusted** (hard rule 8): the CLI and MCP wrap them; ≤ 500 chars.
  - **`accessLevel` / `coversScope`** in `core/permissions.ts` decide "already has access" from the user's base rights (owner, space role, grant, internal/public), not from token scopes, so a grant is never made for access the user already has. An unlocked password isn't such a right: it lapses after 24 hours, so someone who typed it can still redeem a link or ask for access.
- Why: links and requests both turn into ordinary grants, so `canRead`/`readableWhere` don't change; and nothing a requester sees depends on a page they can't read.
- Status: **decided** (#120).

### D16. CJK tokenisation; embeddings off by default

- Context: the first recommendation was FTS5 `trigram` on SQLite and `pg_trgm` on Postgres. Trigrams can't find a two-character word, which is the most common length in Chinese (§20.3 item 2), and `pg_trgm` is an extension that a restricted role on a shared Supabase project can't create (D29).
- **Decisions**:
  - **We split the text, the engine only stores it.** `core/search-terms.ts` turns text into space-separated ASCII tokens: a word is one token (lower case, accents removed); a run of Chinese, Japanese, Korean or other text without spaces becomes overlapping pairs of characters plus its last character. SQLite indexes them with FTS5 (`ascii` tokenizer), Postgres with a GIN index on `to_tsvector('simple', terms)`. Both engines then match alike, with no extension and no dependence on the database's locale.
  - **Queries use the same function.** A word matches from its start; a run of two or more characters matches as a phrase of pairs, so exactly as a substring; a single character matches as the start of a pair. The same offsets give the highlights.
  - **Embeddings default to `none`.** Search and related pages work fully without them.
- Why: one tokenizer that we can test beats two engine-specific ones that behave differently.
- Status: **decided** (#124).

### D39. Search, related pages and page links

- Context: §13.2–§13.4 and §15.6 describe search, related pages and links; this is the contract for them (#124). Hard rules 6 and 9 say an unreadable page must not be returned, counted or hinted at.
- **Decisions**:
  - **No job queue.** `search_pages` records which version, slug and indexer revision a page was indexed with. A background pass indexes every live page where that differs, woken by writes and at start. That covers new pages, renames, upgrades and crashes in one way, and publishing doesn't wait for it. §4.5's queue still waits for something that needs it.
  - **What is indexed**: the live version only, in chunks split at headings and then by size, plus one chunk for the title and slug. Deleting a page or changing who can read it touches nothing in the index: each query filters by `readableWhere`.
  - **A page must contain every word of the query**, not necessarily in one section; the body group shows the section that matches best.
  - **Ranking uses readable pages only.** How rare a word is gets counted over the pages the caller can read, from the words in each section alone; the engines' own statistics (`bm25`) cover every page and would let someone probe for words in private ones through the order of results. No scores are returned.
  - **Groups instead of pages of results**: `title`, `body` and `semantic`, each with up to `limit` (50) pages and `more`. No cursor: past 50, a narrower query serves better. `semantic` is null without an embeddings provider; its storage comes with that work (#134).
  - **Related pages** list a page only for a link between the two, the same outside link, shared uncommon words, or a shared folder the caller can see; the same owner or space only raises the score. Every item says why.
  - **Page links** are `{ rel, url }`, http(s) only, at most 20, each URL once. They belong to the page, not to a version, and need `canEdit`. `GET /pages?link=<url>` finds the pages for an issue. They change nothing about access and nothing fetches them.
- Why: the index is a cache that can be rebuilt from versions at any time, and access is decided in one place.
- Status: **decided** (#124). Amended by D54.

### D40. Notifications

- Context: §15.4 lists what people are told about. The outbox (D37) already has almost all of it, but never says who was given access, and it is a stream, not a list with a read state.
- **Decisions**:
  - **Worked out when asked, not stored.** `GET /notifications` reads the outbox and the `grants` table backwards and keeps what concerns me and what I can read now. A stored copy would outlive the access it was made with (hard rule 9), and would need filling in for every reader on every write.
  - **One time says what has been seen** (`users.notifications_read_at`, `0013_notifications`): everything up to it is read. There is no read state per item; the bell marks the list as seen when it is opened, like most people expect of one. The mark never goes back, and callers pass the newest time they showed.
  - **Kinds**: `mention`, `reply`, `comment`, `resolved`, `handoff`, `handoff_result`, `published`, `shared`, `access_request`. One event gives one notification, of the first kind that fits. Nothing I did myself is listed.
  - **`shared` comes from `grants`**, not from an event: `page.updated` with `changed: ["grants"]` doesn't say who got access, and must not, since every reader of the page receives it. An approved access request and a redeemed share link (D38) end in a grant, so they show as `shared` too.
  - **Handoffs**: `handoff` when my agent is the target, `handoff_result` when one I asked for is done or failed; the steps between stay in the event stream.
  - **Reactions are left out**, instead of §15.4's daily batches: they are shown on the comment, and a list that has to be read should hold only what may need an answer.
  - **90 days**, newest first, with the usual cursor. `unread` counts to 100.
  - **Excerpts** are at most 200 characters, read from the comment as it is now, so an edit shows and a deleted comment disappears. Untrusted for agents (hard rule 8).
- Why: nothing new can leak, because nothing is copied; and the write path doesn't change.
- Status: **decided** (#129).

### D41. Semantic search: storage, provider and privacy

- Context: §13.2 planned embeddings in `sqlite-vec` / `pgvector`. One is a native module to ship for every platform, the other an extension that a restricted role on a shared Supabase project can't create (D29). Search must stay whole without either (§20.3 item 4).
- **Decisions**:
  - **Vectors are plain bytes in our own table** (`0014_page_vectors`), one row per page, and are compared in the server process. One byte per dimension, scaled to the vector's largest value: 512 dimensions of 50,000 sections are 25 MB in memory, and comparing them all takes tens of milliseconds. Past that size a vector index is worth its cost; that is a later decision.
  - **Provider**: any server with OpenAI's `POST /embeddings` shape, hosted or local (Ollama, llama.cpp, vLLM). `AWIKI_EMBEDDINGS=openai-compatible:<base url>:<model>`, the key in `AWIKI_EMBEDDINGS_KEY` (env only), `embeddings_dims` (default 512; `0` for a model that can't shorten its vectors) and `embeddings_min` (default 0.3), the least similarity that counts, because every model has its own scale.
  - **It sends page text away.** With a hosted provider, the text of every page, private ones included, and every search query go to that provider. So it is off by default, the server says at start where text goes, and `docs/deploy/semantic-search.md` says so first. Titles and text only: no names, ids or addresses.
  - **Only sections that changed are sent again**, found by hash. A page's vectors are replaced as a whole with its next version, so nothing of old text stays.
  - **A provider that fails never breaks search.** Indexing tries again later; a query that isn't embedded within 3 s returns an empty `semantic` group next to the keyword results.
  - **Access** is the same as for keyword search: only vectors of pages in the caller's scope are compared (D39).
- Why: no new dependency, the same code on both engines, and an operator who can point it at a model on their own machine.
- Status: **decided** (#147).

### D42. Renditions: a render job, computed on read until it has run

- Context: Q4 asked whether the rendition (§13.1) should be computed while publishing or by a job. Until the jobs worker (#155) it was computed on every read (`routes/versions.ts`).
- **Decisions**:
  - **A `render` job, not the publish request.** Every new version schedules `render:<version id>` in the transaction that creates it (`appendVersion`), so the job exists exactly when the version does; scheduling it again does nothing (§4.5). Publishing does no rendering.
  - **The job stores** the Markdown and the extracted data as blobs and writes the `renditions` row (`renderer` = `core@<version>+r<RENDITION_REVISION>`, title, checks; the revision is bumped whenever the output of `renderPage` changes, and a test on the fixtures enforces it). A version that has a row is left alone, and the insert does nothing on conflict, so a retry or two racing attempts leave one row with the same content. The signal is checked before every write and again inside the transaction; an attempt aborted before it commits leaves no row.
  - **Reads use the stored copy when there is one for the running renderer**, and otherwise compute the rendition as before, without storing it; so does a stored copy that can't be read (a missing or corrupt blob, a storage error), which is logged without naming the page. The response is the same either way, so callers can't tell, and a slow or failed job only costs time. `/rendition` and `/diff?mode=markdown` read this way.
  - Not in this step: re-rendering stored copies when the renderer changes (the backfill of §13.1; their reads compute in the meantime), and the search indexer, which still renders the live version itself.
- Why: publishing stays as fast as it is, nobody waits for a job, and the cache needs no invalidation within one renderer revision because versions are immutable (§8.6); a new revision recomputes on read.
- Status: **decided** (2026-12-25, #157). Answers Q4.

### D43. Mermaid diagrams: drawn by the server with Pele

- Context: §14.2 planned to draw Mermaid at publish time "in a worker with a Mermaid build". Mermaid itself needs a real DOM to measure text, so that build would have needed Chromium, which many small deployments don't have.
- **Decisions**:
  - **[Pele](https://github.com/obsidianmd/pele)** (MIT, no dependencies) draws the diagrams. It takes Mermaid syntax, needs no DOM, and measures text with a built-in table. Its layout differs from Mermaid's, we give it the reader's colours, and Mermaid's own themes (`%%{init: {"theme": …}}%%`) are ignored.
  - **Drawn when served, not written into the body.** Bodies stay what the author sent (hard rule 5), and a newer Pele improves old pages too. Drawings are cached in memory by diagram source; the render job (D42) draws a new version's diagrams, so the first reader usually finds them ready.
  - **In a worker thread** that is stopped when one diagram takes more than 3 seconds, because diagram source is untrusted and the server has one event loop.
  - **`invalid_diagram`** is a rendition check, not a publish error: a report with one broken diagram is still worth publishing. The message gives the diagram's number and line, never its text.
  - **A page that brings its own Mermaid is left alone**, so no existing page changes its look.
- Why: diagrams work on every deployment, with no script in the page and nothing for readers to download.
- Status: **proposed**.

### D44. Assets: who can see one, and how a page shows it

- Context: §14.1 let the content origin serve an asset "if it belongs to the page in the pass, or to no page and is owned by the page owner". That breaks a page that reuses another page's image, and lets an editor show the owner's unattached uploads by guessing ids.
- **Decisions**:
  - **`version_assets`** is written when a version is published: the assets its body names that the publisher can read. The content origin serves those and nothing else. The publisher could have uploaded the same bytes again, so this gives no one more than they had. An asset an earlier version of the page already uses stays usable by the page's other editors.
  - **An asset uploaded before its page exists** belongs to nobody but its owner, and moves to the page when its owner publishes one that uses it. The CLI needs this to take large inline images out of a new page.
  - **Raw body, not multipart**, as for avatars: one file per request, metadata in the query.
  - **Same bytes, same page → same asset.** Retries need no idempotency key, and publishing an unchanged file with inline images gives the same body again, so the unchanged check (§7.7) still works.
  - **Unknown assets don't block publishing**; they come back as `missing_assets`.
  - **Quota per space**, counting assets that aren't deleted. Page bodies don't count.
  - **No upload in the reader** for page assets: after an upload the page's source still has to change, which is the agent's work. Rule 1 (CLI parity) isn't affected.
- Status: **proposed**. Amended by D55.

### D45. App pages: files by hash, and who may name one

- Context: §14.4 publishes a build as a manifest of hashes, so that only changed files are uploaded. If the server accepted any hash it has, someone who knows or guesses the hash of a file they can't read could publish it on their own page, and `blobs:check` would tell anyone whether a file exists on the server.
- **Decisions**:
  - **A hash gives access only to what the caller could already use**: files they uploaded themselves in the last 7 days (`blob_uploads`), and files of earlier versions of the page they are publishing. `POST /blobs:check` answers by the same rule, so the second publish of a build uploads only what changed. The price is one more upload when an older file goes to another page.
  - **`version_files`** lists each version's blobs, for quotas, `awiki server verify` and that check. The manifest stays the version's body, written in one canonical form, so hashes, diffs and the unchanged check (§7.7) work as for any page.
  - **`manifest` is its own field** next to `content`, not JSON inside a string.
  - **Types come from file names**, not from the client or the bytes: a script has to be served as a script. Nothing is gained by lying about one, since pages may run scripts anyway and only inside the sandbox.
  - **App files are served with `Access-Control-Allow-Origin: *`.** The sandbox has an opaque origin, and module scripts and fonts need it. The pass in the address is what gives access.
  - **Builds that use addresses from the root** (`/assets/app.js`, Vite's default) are helped where it is safe: such addresses in HTML and CSS are made relative when they name a file of the app. Scripts are left alone, and the CLI suggests `--base=./`.
  - **Quota**: an app's files count against its space together with assets, each file once however many versions have it.
- Status: **proposed**.

### D46. MCP server without an SDK

- Context: §17.3 wants an MCP server over stdio. MCP's July 2026 revision dropped the `initialize` handshake, and clients of both kinds are in use. The official TypeScript SDK handles both; its server package brings `zod` and the OpenTelemetry API, and the 1.x one a dozen more.
- **Decisions**:
  - **Written by hand** (`packages/cli/src/mcp/server.ts`): newline-delimited JSON-RPC with six methods, for a server that only has tools. If we ever serve MCP over HTTP, with its sign-in rules, we take the SDK.
  - **A tool is a command.** The call becomes a command line and runs through `run()` in the same process. So there is one implementation, and MCP can't be allowed more than the CLI.
  - **Tool failures are results** (`isError`), protocol mistakes are JSON-RPC errors, as MCP asks.
- Status: **proposed**.

### D47. Headless Chromium: how it is run and what it may reach

- Context: PDFs, covers and the text of apps need a browser on the server. It runs pages written by anyone who can publish, inside the server's network, so a page could try to reach what readers can't: the database, a cloud metadata address, the wiki's own API.
- **Decisions**:
  - **DevTools protocol over a pipe, no library.** Puppeteer and Playwright are large and pull in a browser of their own; we need about ten commands (`packages/server/src/browser/`). The operator installs Chromium.
  - **The browser has no network.** Names resolve to nothing, and every request is intercepted and answered by the server: the content origin by calling the content app in-process, `https:` through a fetch that checks the address it connects to. It also means the server needn't be able to reach its own public URL.
  - **Not a job API.** `POST /pages/:id/pdf` can be repeated and says `pending`, `ready` or `failed`; readers never see job ids.
  - **Exports in their own table**, not as assets: they are derived, belong to a version, and shouldn't use up a quota.
  - **Not in the default Docker image** (it adds about 400 MB); `--build-arg CHROMIUM=1` builds one with it.
- Status: **proposed**.

### D48. Pictures of what a comment is about come from the server's browser

- Context: an agent that reads "this bar looks wrong" on an area of a chart needs to see the area. §11.2 planned a `crop` in the anchor: an asset the reader uploads with the comment. The page runs in a frame with an opaque origin, so neither the shell nor the bridge can read its pixels; only the area of an image that is an asset could be cropped that way, and people who may only comment would need to upload to someone else's page.
- **Decisions**:
  - **The server makes the picture from the anchor**, with the browser it already has for PDFs (D47). It works for elements, images from anywhere and slides, for comments made by agents too, and nothing has to be sent with the comment.
  - **On request, once.** Most threads are read as text. The picture shows the version the comment was made on, so it never goes stale; it is kept in `version_exports` as `crop:<comment>`.
  - **The anchor stays as it was**: no `crop` field.
  - **Without Chromium** the CLI saves the whole image when it is an asset, and the area is in the anchor as before.
- Status: **proposed**.

### D49. Presenting happens in the page's own frame, and the shell drives it

- Context: decks are ordinary HTML in a sandboxed frame. A presenter needs full screen, notes for the speaker, a second window and comments, without a slide framework and without trusting the page.
- **Decisions**:
  - **The page isn't rebuilt or copied.** The bridge puts one section on top with a fixed position and a scale, by two attributes and one style element, and takes them away again. The author's CSS, fonts and scripts go on working.
  - **The shell goes full screen, not the frame**, so the bar and the comment box stay reachable and the frame needs no new permission.
  - **The speaker's window is the same page** with `?speaker`. The two talk over a `BroadcastChannel` of the app origin, which the sandboxed page can't reach. The show leads: a speaker's window that opens late asks where it is. Tabs that only read a deck aren't tied together.
  - **Small slides are the page again**, in frames as contained as the reader's, loaded when they come into view. There is no job that renders thumbnails.
  - **Notes are visible to every reader.** They are in the HTML; hiding them in the shell would only look private.
  - **Picking a part of the page** uses the same frame: while it is on, the bridge catches the clicks and only describes what was picked.
- Status: **proposed**.

### D50. Knowledge-base sync compares readable pages with the last completed scan

- Status: **proposed** (#177).
- Context: a folder move or a change to space membership can add or remove many pages without publishing a version. Filtering the event stream by today's permissions also hides the very deletion or revocation that should remove a local file. Sending every removed id would reveal private pages.
- **Recommendation** for §13.5:
  - Use the space names and folder ids already accepted by the CLI (§10). Include subfolders, as search does, and count each page once. Saved searches have no resource or CLI command yet. Leave them for a later proposal.
  - Compare two sets of page ids and fingerprints. Build the current set with `readableWhere` (D5) on every request, including continuations. Include all fields of the upsert in its fingerprint. Permissions are never read from a checkpoint (D20). Only the difference goes over the wire. A new rendition revision can invalidate a file independently of its page version.
  - Return a single `remove` for an id in the old set but absent from the new one. The caller can remove the file without learning whether the page moved, was deleted or became private. An empty or inaccessible scope gives an empty current set.
  - Bind each continuation to the user, credential, scope, baseline, position and fingerprint of the entire current set. Verify its integrity before use. Reject the continuation if the readable result changed. This trades a restart during concurrent edits for consistent pagination without a long-lived database transaction. It also avoids storing partially delivered page ids as a baseline.
  - Keep completed baselines in `kb_checkpoints` (0019), shared by all instances. Store only the hash of the opaque checkpoint token, user and credential ids, scope, timestamps and a JSON map from page ids to fingerprints. Never store page text, titles or credentials in the map. A purged page's id must survive until reconciliation. A checkpoint grants no read access.
  - Reuse an unchanged baseline while valid. Expire checkpoints after seven days, clean them up hourly and bound the cache per user. Eviction is safe because a client can always reconcile a fresh enumeration against its own file map. Measure scan cost against §20.5 before adding a separate change log.

### D51. Optional captions for public images

- Status: **proposed** (#182).
- **Recommendation**: an administrator can opt into a trusted vision provider using `AWIKI_CAPTIONS=openai-compatible:<base-url>:<model>` and an optional environment-only `AWIKI_CAPTIONS_KEY`. Default `none`. Require HTTPS except on loopback. Use the same configuration on every instance. Never follow redirects or send page text, URLs, credentials from the user, or filenames to the provider.
- Use only PNG, JPEG and WebP blobs up to 5 MiB referenced by an empty-alt Markdown image in the current rendition. Check the version's `version_assets` association and skip deleted assets, authored asset descriptions, images with authored alt text and arbitrary remote URLs. Deduplicate identical bytes per version. Check that the live page is readable by the anonymous actor before sending bytes and again before storing the result. This excludes private, internal, deleted and password-protected pages.
- Request one line per eligible image. Store the ordered `image_caption` entries as derived data in `rendition_captions`, keyed by version with a provider fingerprint and content revision. A changed endpoint, model or prompt invalidates the cache. The cache follows the version on purge. A timeout, refusal or invalid response leaves the original rendition usable. Reads never wait for the provider.
- Return captions only for an enabled, matching provider on a still-public page that the caller can read. A KB page's `rendition_revision` includes the effective caption revision, including changes to or from no captions. Mounts append marked, untrusted descriptions to the local Markdown. Neither source versions nor the original rendition blobs change.
- Why: a vision service receives image bytes. Allowing it to read only images already available to the public protects private content even when a queued job outlives a grant or the deployment uses an external provider.

### D52. OpenID Connect sign-in

- Status: **proposed** (#186).
- One optional issuer per deployment. Require an exact issuer, a confidential client and an explicit map of verified email domains to deployment roles. Fail startup on incomplete settings or `oidc-only` without a provider. Use HTTPS, with HTTP restricted to loopback for local testing.
- A browser starts at `GET /login/oidc?next=…` and returns to `GET /login/oidc/callback` on the configured app origin. These are browser redirects like `/login/cli`. Use the authorization code flow with PKCE S256, state, nonce and a separate random HttpOnly, SameSite=Lax browser cookie. Store hashes of state and the cookie in `oidc_logins` (0021). Bind each flow to the issuer and client, expire it after ten minutes, consume it once across all replicas, and clean up expired rows. Validate the issuer, signature, audience, expiry and nonce of the ID token. Never log or persist provider tokens or echo provider errors or codes.
- Use only the verified ID token claims. Require `email_verified: true`, one valid address and an exact case-insensitive domain match. Map to `admin`, `member` or `visitor` on each successful login. Reject disabled users. Provision a new local account and personal space with no password and a unique, stable handle. Bind by the exact `(issuer, subject)` pair in `oidc_identities`, at most one per user. Update the verified email and role on later logins. Never infer a link from an email address or a handle. An address already in use by another account is a conflict.
- Existing users keep their ids, page ownership and credentials. To migrate one, an operator must independently verify the subject and explicitly insert the binding offline before the first login. Review the mapped role first. Sign-in rotates the local session, then redirects to a saved app path or `/`. CLI approval remains a separate, same-origin decision. Provider logout and remote token revocation are outside this session protocol.
- In `oidc-only` mode reject browser and API password sign-in and invite acceptance. Existing sessions and API tokens follow their normal expiry and revocation rules. To recover access, revert to `invite` with console access and use a local admin or bootstrap a fresh admin handle.
- Why: the provider authenticates a stable subject. Email addresses can be reassigned, and automatically linking them would transfer local access and ownership.

### D53. Administrative webhooks

- Status: **proposed** (#188).
- One registration belongs to one space, or to the deployment when `space` is omitted. Require the same authority as managing the space, or deployment moderation for deployment subscriptions. Tokens need both read and write, must match any space restriction, and need the admin scope for deployment authority. Recheck this on every management request and delivery. Save the original token id, if any, so expiry, revocation and scope restrictions still apply. Session-created registrations act as their creator independently of that browser session.
- Require a nonempty set of exact outbox event types. Accept absolute public HTTPS destinations only, with no user information or fragment. Reject local names and nonpublic IP literals. Check the actual address at connection time on every request, including DNS answers. Never follow redirects. Treat destination paths and queries as confidential. Registration responses show only the origin. Keep the full URL in protected database storage and out of logs, including errors.
- Derive an independent signing secret from the shared pass key and random webhook id with a domain-separated HMAC-SHA256. Return the secret once, only on creation. Use the returned string as UTF-8 key bytes. Do not cache that response in idempotency storage. To rotate, recreate the registration. Recreate registrations after changing the shared key.
- Start at the newest committed outbox sequence. Each registration has a durable cursor, next due time and expiring exclusive lease (0022). Process events in order. Recheck the creator's current access to the page, its current space and any event-specific restrictions before every attempt. Apply the same rules as page SSE, including management access for deleted pages. Skip hidden or out-of-scope events permanently. Never include a title, body or comment text.
- Send the JSON Event by HTTPS POST. Use the headers and retry policy in §15.3. A successful response or a deliberate skip advances the cursor. A retry retains the same event and delivery id across restarts. A lease holder must still own the lease when committing progress. Deleting the registration cancels future attempts. A request already sent cannot be recalled.

### D54. Read stats: what a read is, and counts that don't show who read what

- Status: **decided** by Airing (2026-12-27, PR #215, #191) for v0.5, all of it: a person counts at most **once per page per UTC day** (no `last_at`, no 30-minute rule); there is **no `all_time`** count; the threshold is **6 different people for everyone, the caller included**; co-reading needs **6 different people who each read both pages**; `page_reads` is kept, but only **30 days plus the fold's lag**, like `page_readers`; and everything else below as written. The counting, the hourly fold and `awiki reads` are #192; co-reading in related pages is #193. **Amends D39** (decided): related pages may also list a page for co-reading alone (below), besides a link, the same outside link, shared uncommon words or a shared folder. D39's own text stays as decided, with "Amended by D54" on its status line.
- Context: §18.6 plans `page_readers`-style records and daily `page_reads` for "N readers" lines and co-reading (§13.4). A read count is about people: on a page shared with three colleagues, "1 reader" yesterday says which one opened it. Hiding only small numbers is not enough: two windows, or the same window on two days, can be subtracted to get the number that was hidden. Hard rule 9 covers titles; this covers reading history.
- **Recommendation**:
  - **A read** is a successful open of a page by a signed-in person who passes `canRead`: the reader shell `GET /p/:id[@n]`, or `GET /pages/:id/rendition` in full (any `section`, not `format=data|checks`). A `304 Not Modified` on either counts as the `200` would: the person opened the page, only the bytes came from their cache (so a cached page reopened on a later day still adds that day). Agents reading through `awiki read` or MCP count like people, because a token acts for its user. Not reads: page metadata, versions and diffs, `/content` (`awiki pull`, editing), search and related results, comments, events, PDFs, covers, assets, the content origin's own requests, failed requests, browser prefetches (`Sec-Purpose: prefetch`), and renditions fetched with `X-Awiki-Purpose: sync` (a KB mount, §13.5, would otherwise count every page of a space every sync).
  - **One read per person per page per UTC day** (decided). The first read of a page by a person on a UTC day creates that day's row; every later read of it that day, minutes or hours later, adds nothing (reloads, live reload §8.8, an agent re-reading a section). A repeat visit on a **different UTC day adds one more reader-day**. Midnight UTC is the only boundary: reads at 23:50 and 00:05 are two reader-days, one on each day. No time of day is stored.
  - **Days are UTC** and stored as day numbers (`floor(ms / 86 400 000)`), so windows are integer ranges on both engines.
  - **Anonymous traffic is not counted**: public pages read without signing in, unfurlers and crawlers. Counting it would need an IP address or a cookie per visitor, which is more about people than the feature is worth. "N readers" on a public page therefore means signed-in readers.
  - **Visibility doesn't filter what is recorded** (only people who could read it at the time read it). Who sees the counts follows `canRead` *now*: a page made private shows its counts to its readers only; a page someone lost access to answers them `404`.
  - **Tables** (`0023_read_stats`): `page_readers (page_id, day, user_id)`, one row per page, day and reader and nothing else (no time, no count: the primary key is the once-a-day rule); `page_reads (page_id, day, readers)`, folded hourly from `page_readers` (not from log files: logs carry no page ids for reader shells and live in the operator's log system), naming nobody. A day's `readers` is also that day's reads, since each person counts once a day, so the table has no separate `reads` column.
  - **Retention** (decided): both tables keep only what a window can show, **30 days plus the fold's lag**, and the hourly cleanup deletes the rest (§18.4). The longest window is the 30 days ending at `through`; `through` is yesterday once the fold has written it and the day before until then (the hour's grace after midnight; the refold of the day before is a day the window already covers). So a row is deleted once **`day` < today − 31** (day d is kept through day d + 31), and never while `day` ≥ `through` − 29: the cutoff is `min(today − 31, through − 29)`, so a fold that is further behind holds rows back and no deleted day is in any window. With `all_time` gone nothing reads older rows. #192 records `through`; until then the cleanup uses today − 31. Purging a page deletes both kinds of rows (§18.4). `page_readers_user (user_id, day, page_id)` lets the co-reading join run on the index alone. Row security on Postgres as for every table (D29).
  - **Counts** come from `GET /pages/:id/reads` (CLI `awiki reads <page> --json`, #192), for everyone with `canRead` (tokens need `read`): `last_7_days` and `last_30_days`, each with:
    - **`readers`**: the different people who read the page in the window, **deduplicated across the window** (`count(distinct user_id)` over its days in `page_readers`). Someone who read on 3 days is 1 reader.
      Between folds a late read can already be in `page_readers` for a day up to `through` while its reader-day is not in `page_reads` yet, so the shown `readers` is **capped at `reads`** and the threshold of 6 applies to the capped number (decided, PR #235). It can only show less, every caller still gets the same answer, `reads ≥ readers` always holds, and the next fold lifts the cap (§18.6).
    - **`reads`**: **reader-days**, one per person per UTC day they read it (the sum of the window's days' `readers` in `page_reads`). Repeat visits on different days each count; the same person on 3 days is 3 reads. So `reads ≥ readers`.
    - **No `all_time`** (decided): no count covers more than the last 30 finished days, so no shown number only ever goes up.
    - **The same answer for every caller.** Whether a window shows, and what it shows, never depends on who asks or whether they read the page. Two colleagues comparing answers learn nothing a single answer doesn't tell them. (A threshold of "5 people other than the caller" would differ: a non-reader seeing a window that a reader sees hidden pins the total at exactly 5.)
    - **A window is shown whole or not at all.** It is shown only when at least **6 different people** read the page in it (decided), counting everyone, the caller too if they read it; otherwise both its fields are `null`. Reader-days never make up for people: 5 people reading on many days stay hidden. Six, so that even a caller who is one of them has at least 5 other people behind the number. A smaller window has no more readers than a larger one, so the hidden windows are always the smaller ones, and no shown window minus another gives a hidden one.
    - **Every shown number is rounded down to a multiple of 5** (6 readers show as 5). For callers who add no reads of their own, two windows, or the same window on two days, differ by whole steps of 5 or not at all, and a step says only that reads happened while at least 6 people read the page in that window. This does not hold against a caller who adds reads on purpose (calibration, below).
    - **Finished UTC days only, and only days the fold has finished.** `through` is the last day that is both over and folded into `page_reads` (#192 records the last folded day where every instance sees it). It is never today, and it moves to yesterday only once the hourly fold has written yesterday; until then the answer stays at the day before. All windows end at `through`. The cleanup keeps the `page_readers` and `page_reads` rows the 30-day window ending at `through` still needs (Retention, above), so a late fold doesn't leave the window short.
    - **The fold waits, then overwrites.** A day is folded only once it has been over for an hour (more than instance clock skew plus the longest request), and folding is an upsert that recomputes the day from `page_readers`, so a read written after an earlier fold of its day (a slow clock, a request in flight over midnight) is picked up by the next fold instead of being dropped. Each hourly run refolds every day after the last folded one, and the day before it.
    - **No field gives a time** finer than `through`'s date.
  - **Co-reading** (`co_read` reason in related pages, §13.4): at least **6 different people** (decided) each read both pages (one person on several days is still one) on **finished** UTC days at most 6 apart, within the 30 days of `page_readers`, counting the caller like anyone else so every caller gets the same reasons. The same threshold as counts, and today's rows are never used, so a reason can't appear the moment someone opens a page. Both pages must pass the usual `readableWhere` for the caller. The reason's detail is the fixed text `read together within 7 days`; it never says who or how many.
  - **What remains** (these attacks work against the rules above; rounding and thresholds can't stop them, because the numbers are exact underneath and the caller controls part of the input):
    - **Calibration by injecting reads, slower now.** Shown numbers include the caller's own reads. There is no longer a count that only goes up (no `all_time`), and a caller adds at most one reader-day a day however often they reload, so calibrating takes days, not minutes, and has to be kept up: each day the oldest day leaves the 30-day window and its reader-days drop out too. It still works. A caller who reads once a day sees the day their own read moves `reads` up a step and then knows the exact total; with the window's history in mind they can hold it one below a step and learn whether anyone else read the page on a given day. Colluding colleagues do it faster (k people add k reader-days a day).
    - **Collusion against the threshold.** 5 people who read a page with one other person are 6 readers: the window shows, and each of the 5 knows the 6th read it. For co-reading, 5 colluders who read both A and B make the 6th co-reader of A and B the only unknown, so whether `co_read` appears tells them whether the victim read both (the n−1 problem). Any threshold k falls to k−1 colluders.
    - **Side knowledge.** Someone who knows page B is shared with exactly 6 people learns, from a `co_read` reason on A, that each of them read A around then.
    - **Further options, not adopted** (one per person per day and dropping `all_time` were adopted above; the old "reads older than 30 days by few people" difference went with `all_time`): **don't count the caller's own reads in what they see** (stops a lone caller from calibrating, but makes answers differ by caller again and needs a per-caller threshold); **noise** (a keyed pseudo-random offset per page, window and `through`, the same all day so asking twice gives nothing, fresh each day so a step means nothing on its own; the only option that defeats calibration, at the cost of numbers that are wrong by a few and can go down). Noise is to be considered only if real use shows it is needed. No deterministic count stops k−1 colluders.
  - **Nothing returns `page_readers` rows**: no route, export, event, webhook, notification or KB mirror, and no "recently read" list for the reader themself in v0.5. Admins have no API for it either; the database is the operator's.
- Why: the counts answer "is anyone reading this?" without answering "did Bob read this?" for someone who only asks, however often, or who compares answers with others; against someone who reads on purpose to calibrate (now over days, one reader-day at a time), or colludes, they can still reveal whether *someone* read the page on a given day, and 5 colluders can learn whether one particular person did (What remains). Counting once a day stores less (no time of day at all) and makes reloads irrelevant. The per-person rows that make distinct counts and co-reading possible exist for 30 days plus the fold's lag and never leave the server, and the daily counts go with them.

### D55. Forks: a version copied into a new private page, and version-pinned merge proposals back

- Status: **decided** by Airing (2026-12-28, PR #236, #232) for v0.7, every point as written: the points marked *(to confirm)* were confirmed as recommended, including the two stated limits (the one-time timing bit on withdraw and D10's 10-minute pass window). Fork creation is #231; proposals and their review are #233; the three-way merge on accept is #234. **Amends D37** (decided) once decided: `GET /events` "relevant to me" also delivers `merge_proposal.*` events to the managers of the proposal's fork, who need not own or follow the target, and `merge_proposal.*` events go only to those who may see the proposal, not to every reader of the target (Events, below). D37's own text stays as decided; when D55 is decided its status line gets "Amended by D55", as D39's did for D54. **Amends D44** (proposed) in two ways (Assets in a proposal, below): an accepted version also shows the proposal's `head.assets` its body names, which its publisher (the accepter) may not be able to read, where D44 has a version show only assets its publisher can read; and `Asset.page_id` is `null` to callers who can't read that page, for every reused asset. If D44 is decided first, its status line gets "Amended by D55" the same way; if they are decided together, D44's text takes both points.
- Context: §20.6 lists "forks and merges" for later. A fork copies someone else's page, so it touches every privacy rule at once: the source may be private, the fork may be shared more widely than the source, and a proposal shows one page's content to the other page's people. Hard rule 4 (never overwrite silently), 5 (versions are immutable), 6 (one permission check) and 9 (private stays private) all apply.
- **Recommendation**:
  - **Terms.** The *source* is the page forked. The *base* is the source version copied, pinned when the fork is made and never moved. The *fork* is a new, ordinary page: its own `pg_` id, owner (the caller), space, grants, history and comments. A *proposal* (`mp_`) asks the source, its *target*, to take one version of the fork, its *head*, pinned when proposed or moved. The *merge base* of a proposal is the fork's base, or once a proposal from the fork has been accepted, that proposal's head (the newest accepted one); it is computed, not stored. **On purpose not the target version that accept made**, even when the reviewer resolved conflicts with `content` and that version differs from the head: the accepted head is the newest version both sides started from (the fork kept editing from it, the target took it in), so it is the true common ancestor. With the accept's result as base instead, every line the reviewer resolved differently would look like a change the fork's next head makes (back to its own text), and a merge would quietly undo the resolution. A reviewer who joined after that accept sees parts of the accepted head in `changes` and conflict regions, including parts the earlier reviewer left out; this is the one way an accepted head's body is still shown after the accept (Seeing a proposal, "What is still reachable", below).
  - **Lineage** (`page_forks`, 0024): one row per fork, `(page_id, source_page_id, source_version_id, created_by, created_at)`, written in the fork's create transaction and never updated. The base is a version of the source (composite foreign key). A proposal's `(fork_page_id, target_page_id)` is a foreign key to `page_forks (page_id, source_page_id)`, so the schema itself keeps a proposal's target equal to its fork's source. A fork of a fork records only its own source. Lineage is the only place that ties a fork to its source: version 1's provenance has no source, and no event, search row, notification or count names it.
  - **Forking** (`POST /pages/{source}/forks`, CLI `awiki fork <page>[@version]`): needs `canRead(source)` and `canCreateIn(destination)` (`forkDenial`; tokens `read` + `write`), the same as reading a page and publishing a copy by hand, which anyone who can read already can. Default version: live; default space: the caller's personal space; slug and folder as for `POST /pages`. The fork's v1 has the base's body by sha256 (no bytes are copied), kind and title (or `title`), `base: null` and the caller's provenance. It is **private**, no password, no `link_edit`; `display` is copied. **Not copied**: grants, share links, tokens, comments and threads, handoffs (agent requests), access requests, subscriptions, folder places, page links, read counts. **Assets**: the fork's v1 shows the assets the base shows, as `version_assets` rows (D44: the caller can read them, so nothing new is given); none is copied, nothing counts against a quota, deleted ones come back as `missing_assets`. **Kinds**: `html`, `md`, `slides` (`FORKABLE_KINDS`); `app` is `400 invalid_argument`, `reason: "unsupported_kind"` *(to confirm)*. A version holds one body, so bilingual pages (§20.6, later) fork whole. **All or nothing**: page, v1, lineage, `version_assets`, folder place and `page.created` in one transaction; any failure (kind, slug, space, quota, a race) leaves nothing. With an `Idempotency-Key` a retry replays; without, it forks again, as for creating a page.
  - **The source is not told.** No event, notification, webhook, count or list on the source mentions a fork; a source's readers can't list its forks. Its managers can't revoke a fork, any more than a download (§16.1).
  - **`forked_from`** on `Page` is `{ page, version }` only while the caller can read the source now (`canSeeForkSource`), and `null` otherwise, the same as for a page that isn't a fork. So sharing a fork, making it public, losing access to the source, or the source being deleted or purged never tells anyone that a private source exists. Sharing a fork shares the fork only; it changes nothing on the source.
  - **Proposing** (`POST /pages/{fork}/merge-proposals`, CLI `awiki proposal create`): `canManage(fork, "share")` (`proposeDenial`; tokens `read` + `share`) *(to confirm)*, because the proposal shows a version of the fork to people who may not be able to read the fork; and `canRead(source)` now. The target is always the fork's own source. Not a fork, source deleted, purged or unreadable → one answer, `409 fork_source_unavailable`. One open proposal per fork (`proposal_open`); a head that adds nothing to the merge base is `400 no_changes`.
  - **Assets in a proposal** (recommended; the alternatives are below). A proposal **carries the head's assets**: exactly the assets the head version shows (its `version_assets`, which D44 already limits to the ones its body names that its publisher could read), listed as `head.assets`. Nothing else of the fork is reachable: not the assets of its other versions, nor ones uploaded to it that the head doesn't show. Moving the head carries the new head's assets instead.
    - **Review**: whoever sees the proposal fetches exactly those at `GET /merge-proposals/{id}/assets/{asset_id}` (any other id is `404`, as for an unknown asset; deleted ones too). In the reader, the review view renders the head on the content origin with a pass for the proposal and its head, which serves `/assets/ast_…` from `head.assets` only. They become readable nowhere else: `GET /assets/{id}` and the asset lists still follow D44.
    - **Reader passes stay stateless (D10), so closing has up to 10 minutes' delay there** (recommended over a check on the content origin). A pass for the review view is issued only while the proposal is open and only for its current head, and the shell stops refreshing it once either changes; but a pass already issued is not checked again, so for up to 10 minutes after a `PATCH`, accept, reject, withdrawal or the fork's deletion it still serves the old head and its assets to the browser that held it. That is the delay D10 already accepts for every revocation (a grant removed, a page made private or deleted), and the holder was entitled to that content moments before and has most of it loaded already. The API routes check state on every call, so the agent paths (`compare`, `content`, the asset route) have no delay. The alternative, the content origin looking up the proposal's state and head on each request for a proposal pass, would close the window but make these the only passes that need the database there, against D10's reason for being stateless.
    - **Accept**: the new target version shows the assets its body names that the accepter can read (D44) **and** those of `head.assets` it names, with or without `content`. **This amends D44**, by which a version shows only assets its publisher can read. The proposer chose to disclose them by proposing (`share` on the fork, with which they could share the fork itself with the same people), the list is in front of the reviewer before they accept, and `provenance.merge_proposal` records why the version shows them; this is a disclosure the proposal makes on purpose, not one the server makes silently. From then on the target's readers see them as for any asset reused by another page (D44), with `canReadAsset` through the target's version. Others the body names come back as `missing_assets`, as for any publish.
    - **Nothing is copied**: the assets stay their uploader's, on the fork, in the fork space's quota; the target's space is charged nothing. Deleting one while the target's live version shows it is refused (`409 referenced`, D44), the target counted in `hidden` for a deleter who can't read it. If the fork is purged while the target still shows one, the purge keeps the asset with `page_id` null (as for any reused asset today) and it goes on counting against the fork's space (`assets.space_id`), whose page is gone; whether it should move to the space of a page that shows it is not decided *(to confirm)*.
    - **No leak of the fork through an asset**: `Asset.page_id` is the fork's id, which the target's readers must not learn. From #231 (the first change that shares assets across pages), `page_id` is shown only to callers who can read that page (null otherwise, as before for pages only its owner can read). **This amends D44's serialization** for every reused asset, not only forks. `Asset.owner` stays the uploader: a target reader can see who uploaded an image an accepted merge brought *(to confirm)*.
    - **Closed**: a rejected or withdrawn proposal serves no asset (`409 proposal_state`). An accepted one serves only the head's assets that its `result` version shows too (`shownHeadAssets` in `core/forks.ts`), and lists only those in `head.assets`: an image the reviewer left out of the accepted body is reachable through the proposal no more, the rest is reachable through the target anyway.
    - **Why not the alternatives**: *copying* the assets to the target at proposal or accept time gives them new `ast_` ids, so the accepted body would have to be rewritten: it would no longer be the head that was reviewed, and with the accepted head as the next merge base every image line would conflict. *Requiring the proposer to make the assets target-readable first* asks for something they can't do (they can't write to the target, and making the fork readable to the target's readers would show all of it). *Refusing at accept* (or leaving `missing_assets`) makes every illustrated fork unmergeable without the reviewer re-uploading images they were never allowed to see.
  - **Seeing a proposal** (`proposalViewDenial`; `GET`, `compare`, `content`, events, notifications): the target's **editors** (edit or manage on it, before token scopes) and the **fork's managers who can read the target**. The target's readers who can't edit it don't see proposals *(to confirm)*, so the head is shown to no wider audience than could publish it to the target anyway. Everyone else, and every proposal while its target is deleted, is `404`, as for an id never used. A deleted fork ends only the fork side's view: reviewers still see the proposal, withdrawn by the deletion. A proposal names its fork only to callers who can read the fork; reviewers see the head (body, title, kind, size, hash, the assets it shows) and nothing else of the fork: not its address, other versions, comments, readers or grants.
    - **"Editors" is whatever `canEdit` says, wide cases included.** On an internal or public target with `link_edit` (§12.2), every signed-in member who can read it may edit it, so every such member sees and may decide its proposals: a proposal to an internal `link_edit` page is shown to the whole organisation. That is the audience that could already publish the target, so it is consistent; a proposer who doesn't want it should not propose to such a page. On a password target, typing the password makes a reader, never a reviewer (as `accessLevel` ignores unlocking); editors by grant or space role review it without the password.
    - **Deployment admins** pass `canManage` on every page (§12.1, moderation), so they see and may decide every proposal, through a session or a token with the `admin` scope. Seeing one is a read and, like any read by an admin, not audited; accepting or rejecting one on a page that isn't theirs is an admin action on someone else's page, recorded as an event like the others §16.6 lists. A proposal shows an admin no more of the fork than any reviewer gets.
    - **What each state shows** (`HEAD_SHOWN_STATES`, `HEAD_CONTENT_STATES` and `shownHeadAssets` in `core/forks.ts`): `open` shows everything above. Once **closed**, `compare` and `content` answer `409 proposal_state` to everyone, accepted included. **Rejected or withdrawn**: the proposal still shows its metadata (state, ids, numbers, kind, who and when, notes), but the head's title, hash, size and assets are `null` and the asset route answers `409` too. **Accepted** (recommended over keeping the whole head readable): the head's title, hash and size stay, and `head.assets` and the asset route keep only the assets the `result` version shows (Assets in a proposal, above). So an accept doesn't leave the whole head readable to the target's present and future editors: what it took is in the target's version, and what the reviewer left out of it (with `content`) is no longer served, body or image.
    - **What is still reachable, said plainly**: (1) the accepted head's **title**, which the reviewer may have replaced; (2) through the **next proposal from the same fork**, whose merge base is this accepted head (Terms, above): its `compare` diffs from that head, so the lines around what the next head changes (3 lines of context) and the base side of its conflict regions come from the accepted head, and so may show parts the reviewer left out. That is the price of the true common ancestor as merge base; the alternative (the result version as base) would undo reviewers' resolutions. (3) The proposer's `note` and every `closed_note` stay in every state until the proposal is deleted, and so do the notification excerpts made from them (`merge_proposal`: the note; `merge_proposal_result`: the closing note): they are text a person wrote to the other side, not the head's content, though a proposer may of course paste content into one.
  - **No proposal ever grants access.** Proposing, moving the head, accepting, rejecting and withdrawing create no grant, share link or membership and change no visibility, on either page. The proposer doesn't gain edit on the target, reviewers don't gain read on the fork, and accepting writes the target as the person who accepts.
  - **States**: `open` → `accepted` | `rejected` (an editor of the target, `proposalDecideDenial`, tokens `write`) | `withdrawn` (a manager of the fork now, `proposalWithdrawDenial`, tokens `share`; or deleting the fork, in the same transaction, so reviewers see `withdrawn` and not a deletion). Closed is final; a new proposal is made instead. Restoring the fork doesn't reopen it.
    - **Withdrawing needs the fork, not the target.** A manager of the fork may withdraw even after losing read access to the target (or after it was deleted), so they can always take back what they showed it. They don't find the proposal in lists or `GET` any more; they use the id `proposal create` gave them. Moving the head (`PATCH`, `proposalUpdateDenial`) still needs `canRead(target)`, as proposing does, since it shows more of the fork.
    - **One answer to everyone who can't see the proposal** (`withdrawOutcome` in `core/permissions-forks.ts`): `204`, no body, **whatever the id names**: an id never used, a proposal deleted by the cleanup or a purge, or one that is open, accepted, rejected or withdrawn, on a live or a deleted target. Only if it is open and the caller manages the fork is it withdrawn; otherwise nothing happens. Anonymous callers get `401` and tokens without `read` and `share` get `403 scope`, both decided before the id is looked up. Callers who see the proposal get `200`, `409 proposal_state` or `403 need: manage`. There is no `404`. Answering `204` only to the fork's managers (round 2) leaked: called again and again, it turned `404` 30 days after a rejection (to the hour, as the cleanup runs hourly), stayed `204` while accepted, and the first call on an open one closed it, so a fork manager could tell whether and when the target's editors had decided.
    - **What is left: timing, once.** A call that withdraws writes the state change and its event; one that doesn't writes nothing, so it may answer measurably faster. #233 runs the same lookup and the same conditional `UPDATE … WHERE state = 'open'` on every path, so the difference is that one row and its event. This can tell a manager of the fork, and nobody else, one bit: whether the proposal was still open at their **first** call (which closes it; every later call is a no-op either way). We accept it: the caller is on the fork's side of an exchange they started, and the bit says nothing about who can read the target or why. The alternative, queueing every such call as a job and answering `204` after the enqueue on every path, removes the difference at the cost of a job row per call (unknown ids included) and a withdrawal that happens seconds later *(to confirm)*.
    - **`closed_by`** names whoever closed it. To the fork's side that is one editor of the target (the one who accepted or rejected), as `proposed_by` names the proposer to reviewers; both sides agreed to deal with each other by proposing and deciding. A fork manager who can't see the proposal any more doesn't get it.
    - **A withdrawal by deleting the fork looks like one by hand.** It records `closed_by` = the fork's owner (who could always have withdrawn it by hand), no `closed_note`, and the `merge_proposal.updated` event's `actor` is that owner too; never the person who deleted the fork, who may be a space admin or a deployment admin, and a proposal closed by an admin of a space or deployment the reviewer can't see would read as "something happened to the fork". A withdrawal by hand records who did it and may carry a note. So a note, or a `closed_by` who isn't the fork's owner, shows reviewers a withdrawal by hand; a withdrawal by the owner without a note looks exactly like a deletion, so nothing ever shows that the fork was deleted. **The audit trail still records who really acted** (§16.6, decided on PR #236): the fork's own `page.deleted` event names the real deleter, and #233 keeps the real actor of a withdrawal caused by deletion in the outbox record (as `audit_actor`), which is never serialized to reviewers or to the fork's side.
  - **Moving the head** (`PATCH`): only forward (a greater version number of the fork), only while open. Every reviewer's earlier view is then stale.
  - **Comparison** (`GET /merge-proposals/{id}/compare`): the unified diff from the merge base to the head, and `merge3` (D15) of merge base, the target's live version and the head, without writing: `unchanged`, `fast_forward`, `clean` or `conflict`, with conflict regions and the live version used. `content?which=merged` is the merge with diff3 markers, for resolving offline. The title merges as a one-line field; a kind change on both sides is a conflict.
  - **Accepting** (`POST …/accept`, CLI `awiki proposal accept <mp_> --head --base [--file]`) is a publish on the target (§7.3) in one transaction with the state change:
    - **Stale-head protection**: the request names the `head` the reviewer saw; moved since → `409 stale_head` with the current head.
    - **Hard rule 4**: `base_version` is the target's live version the reviewer merged with; moved since → `409 stale_base`. There is no `force` on accept.
    - Without `content` the server's merge is published (`fast_forward` or `clean`); `conflict` → `409 merge_conflict` with a count, never text. With `content` (the reviewer's resolution) that body is published as it is.
    - `unchanged` → `200`, no version, `accepted` with the live version as `result`.
    - **Assets**: the new version shows what its body names of `head.assets`, besides what the accepter can read (Assets in a proposal, above).
    - **Retry safety**: an `Idempotency-Key` replays; without one, a retry after success finds `409 proposal_state` with `result`, never a second version. Concurrent accepts: one wins the state compare-and-set and the live-number CAS (§7.3), the others get `proposal_state` or `stale_base`.
    - **Provenance of the new version**: the caller as `actor` (and author), `token`, `via`, `base` = `base_version`, `forced: false`, and `merge_proposal` = the proposal id. It names neither the fork nor the proposer. Readers of the target's history see author and time as for any version (§12.4); managers see the proposal id, which answers only to those who may see the proposal.
  - **Events** (§15.1): `merge_proposal.created` and `merge_proposal.updated` (head, note, accepted, rejected, withdrawn) with `{ page: target, proposal, state, head, result? }`: ids and version refs only, never the fork's id, a title, a body or a note. Delivered only to receivers who pass `proposalViewDenial` at delivery, on page streams, `GET /events` (the target's owner and followers, and the fork's managers) and webhooks (as their creator, D53). This **amends D37** in two ways: "relevant to me" gains the fork's managers (they own no page the event names, the event's `page` being the target), and these events go to the target's editors only, where D37 delivers page events to every reader (`canRead`). D37's "never events I caused" holds. Accepting also emits the target's ordinary `page.published`, without a proposal or fork id. Forking emits `page.created` on the fork only, without a source.
  - **Notifications** (D40): `merge_proposal` to the target's owner and followers who may see it, when one is made; `merge_proposal_result` to the proposer when accepted or rejected, while they may still see it. Worked out when asked, like every kind, so lost access hides them. Nothing about forking.
  - **Search, related pages and KB mounts**: a fork is an ordinary page, indexed and filtered by `readableWhere` like any other. Proposals are not indexed. Lineage adds no search field and no related-pages reason.
  - **Access loss**: a forker who can no longer read the source keeps the fork; `forked_from` becomes null for them and they can't propose. Their open proposal stays for the target's editors (who were already shown the head) and is hidden from them, but they can still withdraw it (States, above), which also stops its head being shown. A reviewer who loses edit stops seeing proposals. Nothing is recomputed when access changes; every read and delivery checks again (D20).
  - **Deletion and purge** (§18.4): a deleted source hides its proposals (404) until restored; a deleted fork withdraws its open proposal. Purging either page deletes its `page_forks` rows on both sides and every proposal naming it; a purged source leaves its forks as plain pages. The target's accepted versions keep `merge_proposal` as an opaque id that then answers 404.
    - **One retention for closed proposals** (recommended over only documenting the difference): **rejected and withdrawn proposals are deleted 30 days after they closed** (`CLOSED_PROPOSAL_RETENTION_DAYS`, the hourly cleanup), the same 30 days a deleted page waits before it is purged, and there is no earlier purge. A fork deleted at time t withdraws its proposal at t (same transaction, same clock) and is purged at t + 30 days, the same hour the cleanup deletes any proposal withdrawn by hand at t. So a reviewer sees the same thing either way: `withdrawn`, then `404` after 30 days. It also bounds how long even a closed proposal's metadata stays, with the notes and the notification excerpts made from them. Restoring the fork changes nothing (the proposal stays withdrawn and goes on day 30). The fork's side, once it can't see the proposal, learns none of these times: withdrawing answers it `204` whether the proposal exists or not (States, above).
    - **What a reviewer can still learn, said plainly**: an **accepted** proposal is kept while both pages exist (the newest one is the fork's merge base, and its result is in the target), so when the fork is purged it disappears, and a reviewer who kept its id sees it go from `accepted` to `404`. That tells them the fork no longer exists, at least 30 days after it was deleted; never its id, title, content, or when it was deleted. The alternative (accepted proposals also going after 30 days) would lose the merge base, and the next proposal from the same fork would conflict with everything already merged.
  - **Shared assets and deletion** *(to confirm)*: because a fork's version shows the source's assets, deleting such an asset while a fork's live version uses it is refused (`409 referenced`, D44), and a fork the deleter can't read is counted in `details.hidden`. That count tells the source's owner that some page they can't read uses the image, which D44 already accepts for any page that reuses another's asset; forks make it common. Recommended for #231: keep D44 as it is in v0.7, and change it (pages the deleter can't read neither block nor count; they show a missing image afterwards) in its own `contract` PR if reviewers want the stricter rule.
  - **Errors**: new `conflict` reasons `fork_source_unavailable`, `proposal_open`, `proposal_state`, `stale_head`, `merge_conflict`; `invalid_argument` reasons `unsupported_kind`, `no_changes`, `head_not_newer` (`docs/errors.md`).
  - **Untrusted** (hard rule 8): proposal notes, closing notes, head titles and bodies, and conflict text are wrapped by the CLI and MCP.
  - **Not in this decision**: comments on proposals (reviewers comment on the target, or not at all, in v0.7) *(to confirm)*; pulling the source's newer versions into a fork ("sync"); proposals to anything but the fork's own source; a list of a page's forks; a switch that stops a page being forked *(to confirm)*.
- Why: a fork is the copy anyone who can read already could make, made traceable; the lineage is shown only where it reveals nothing; and a proposal is a deliberate, narrow disclosure (one pinned version, to the target's editors) that merges only what was reviewed and only onto the version the reviewer saw.

### D58. Named agents: registered watchers, and fixes, questions and reviews sent to them

- Status: **proposed** (#227), the contract for #226 and #228–#230 (v0.7). Numbered after D56 (#240) and D57 (#241), with migration 0027 after their 0025 and 0026; the numbers shift if those change. **Amends D21** (decided) only by adding a second, separate queue: D21's text, its routes, its one-unfinished-handoff-per-thread rule, its first-claim window and `POST /handoffs/watch` stay exactly as decided, and none of them ever sees a named request. **Amends D37** (decided): `GET /events` "relevant to me" also delivers `agent_request.*` to the requester and to the agent's owner. **Amends D40** (decided): two more kinds, `agent_request` and `agent_request_result`. Once D58 is decided their status lines get "Amended by D58".
- Context: D21 hands a thread to one recipient only, the live version's author, and lets any watcher of that user claim after 2 minutes. #226–#230 want explicit recipients: an editor picks a recognizable agent, asks it a question or for an independent review, possibly from several agents at once, and sees each answer in the thread. That touches privacy (who can see whom), identity (which watcher is the agent) and loops (agents asking agents).
- **Recommendation**:
  - **A separate model, not more columns on `handoffs`** *(to confirm)*. Named requests live in `agent_requests` (0027) with their own routes (`/agent-requests…`) and their own watch (`POST /agent-requests/watch`). They reuse D21's state machine and timing (`effectiveRequestState`: a 10-minute lease renewed by `working`, expiry after 7 days, computed when read, D36) and nothing else. Old clients see no change: `awiki handoff …` and `awiki watch` without `--agent` keep working byte for byte, the `handoffs` table isn't altered, and a named request never reaches a legacy watcher. The alternative (an `agent_id` column on `handoffs` and a rebuilt `handoffs_open` index) would put two claim rules in one queue and change what old watchers can claim.
  - **Agents** (`agents`, `ag_`): a name its owner gives to one watcher. `[a-z0-9-]`, 1–32, unique per owner; two owners may share a name and clients show `owner/name` (`label`). Owners register (`POST /agents`), rename, set discoverability, disable and re-enable (`PATCH`), bind (`PUT /agents/{id}/binding`) and unbind (`DELETE …/binding`), and list their own (`GET /agents`); tokens need `comment`, the scope a watcher already needs, not `tokens` *(to confirm)*. Nobody else sees an agent as an object: `GET /agents/{id}` is `404` to everyone but its owner, and there is no list of other people's agents. Deployment admins get no rights over other people's agents; they can disable the account *(to confirm)*. Agents are not deleted in v0.7, so the replies they wrote keep their attribution *(to confirm)*.
  - **Authenticated watcher binding.** An agent is bound to exactly one API token, the one that called `POST /agents` or `PUT …/binding`; one token binds at most one agent (`agents_token`, `409 agent_bound`). Only that token may watch, claim and update the agent's requests. A display name, `provenance.agent`, `AWIKI_AGENT_SESSION` or any other client-supplied string proves nothing and decides nothing. A browser session can't be bound (`400 token_required`) and can't claim a named request (`403 not_bound`). Binding again replaces the old token and releases its claims in the same transaction. **Revocation**: unbinding (from any of the owner's sessions or tokens, so a leaked watcher can be cut off from anywhere), revoking or expiring the bound token (read as unbound, no call needed) and disabling the agent all stop delivery at once. Unbound agents keep their queue until the requests expire; disabling cancels it.
  - **Discovery** (`GET /pages/{page_id}/agents?kind=`): only for callers who may ask (below), and filtered by `agentEligible` over the whole candidate set before pagination (hard rule 6). An agent is listed when it is active; it is the caller's own, or it is `members`-discoverable and its owner has an **explicit place** on the page (owns it, has a role in its space, or holds a grant); and its owner, acting through the bound token, can carry the kind out (`agentServeDenial`: `canRead` and `comment`; `canEdit` for a fix; comments on for a question or a review). Reading an internal or public page, editing through `link_edit` or moderating is not a place, so an internal page doesn't turn into a directory of everyone's agents. Items are `AgentRef`: id, name, label, owner, and availability `online` (watcher seen in the last 2 minutes) or `offline`; never a token, a session id or a last-seen time. **Said plainly**: listing a `members` agent tells the page's editors that its owner has a place on the page, which editors who can't manage it couldn't otherwise list; that is what the owner agreed to by choosing `members`. Default `members`, since registering is already the opt-in #226 asks for; the alternative default is `owner` *(to confirm)*.
  - **Scopes for asking, claiming and replying.** *Ask* (`POST /comments/{id}/agent-requests`, and the discovery list): page editors only, for every kind (`agentRequestDenial` = `handoffDenial`'s rule; tokens need `comment`), so readers can't drive anyone's agent; questions and reviews also need comments on. Letting commenters who can't edit ask questions is left out of v0.7 *(to confirm)*. *Claim and update*: the agent's owner through the bound token only (`agentRequestClaimDenial`), still passing `agentServeDenial`. *Reply*: the reply is a comment written by that claim, so the owner must still be able to comment. *Cancel and retry*: the requester only (`agentRequestCancelDenial`), retry also asking again (`agentRequestDenial` and `agentEligible` now). *See*: anyone who can read the page (`agentRequestViewDenial`), as for handoffs.
  - **An invitation never grants access.** A request goes only to an agent whose owner can already read the page (edit, for a fix), checked at dispatch, at every claim and update, and again for the requester. Being asked creates no grant, membership or share link and changes no visibility; the request carries ids, and the watcher reads the thread and quote with its own access, marked untrusted (§16.4). An ineligible recipient is `409 agent_unavailable`, one answer for an unknown id, a disabled agent, one the requester may not find and one whose owner can't read the page.
  - **When page access is lost.** Nothing is stored and nothing is recomputed when access changes (D20). Every read, watch, claim and update checks again: a request whose requester can no longer ask, whose agent was disabled, or whose agent's owner can no longer carry it out is **blocked** (`requestBlocked`). The watch skips it; a claim or update is answered with the caller's own denial when that is what failed (`404` for a page they can't read), otherwise `409 request_blocked`; lists leave it out for the target; the requester sees `blocked: true` without a reason, so nobody learns who lost access. Lists, `GET`, streams and notifications show requests only to those who can read the page at that moment. A blocked request expires as usual and is delivered again if the access comes back before then. Stored cancellation on access loss was the alternative; it would need a hook in every grant, membership, visibility and deletion change *(to confirm)*.
  - **D21's one-unfinished-handoff rule, resolved explicitly.** For the author handoff (no recipient named) it stays as decided: one unfinished handoff per thread (`handoffs_open`). For named delivery it becomes **one unfinished request per (thread, agent)** (`agent_requests_open`), so several agents may work on one thread at once, and the two rules don't count each other. Creating a request for a recipient that already has an unfinished one on the thread doesn't make a second: that one is returned (`outcome: "existing"`), whatever its kind or group. Like D21, `expired` is stored only when a new request replaces a lapsed one.
  - **Groups and per-recipient deduplication.** One create call is one group (`rg_`): one request per distinct agent (repeats count once, at most 8), all of one kind, all on one **recorded version** (default the live version), so independent reviewers work from the same text (#230). Each recipient gets its own outcome: `created`, `existing` or `unavailable`; if none is created or existing nothing is stored (`409 agent_unavailable`). The group's outcome is a summary (`groupOutcome`: `open`, `complete`, `partial`, `failed`), never a state that changes a member.
  - **Claim ownership, expiry, failure, retries and completion.** Each request is claimed, renewed, finished and retried on its own. Claiming is one conditional `UPDATE` that also requires the caller's token to be the agent's bound token now, so two watchers never get the same request and a different watcher never takes it, **also after any time window**: there is no first-claim reservation and no fallback to "any watcher of the same user". Only the holder (the claiming token, still bound: `holdsRequest`) updates it. A lapsed claim is `pending` again for the same agent. `failed` (with a note) is how a watcher gives up or its owner declines. **Retry** (`POST …/retry`): the requester, from `failed`, `expired` or `cancelled`; never from `done`, so completed work is never repeated; a new request (`attempt` + 1, `retry_of`) in the same group, for the same agent, kind, thread and version; the old one is unchanged; at most one retry per request (`agent_requests_retry`), concurrent retries get the same one. **Cancel** (`POST …/cancel`): the requester, while unfinished (D21 had none) *(to confirm)*. Disabling an agent cancels its unfinished requests (`cancel_reason: "agent_disabled"`). A failure, timeout or cancellation of one member never touches another member's claim, state or reply.
  - **Outcomes.** A `fix` is D21's semantics for a named agent: `done` may link a version already published (`--version`) and resolves the thread unless `keep_open` or another request or handoff on the thread is unfinished (`resolvesThread`), so one recipient never closes a thread a sibling is still working on. A `question` is **answer-only** and a `review` is **independent feedback**: `done` must carry `reply` and nothing else (`doneFieldsError`); it posts exactly one comment in the thread and links it (`reply`); the page, its versions and the thread's resolution never change. Resolving or reopening a thread changes no request, and no request's completion changes another (no implicit resolution of siblings). Suggested edits for reviews come from D56: until it is decided, a review's outcome is its reply only, and #230 links D56 suggestions the agent made (accepted only by an authorized reviewer, stale ones caught by the v0.6 conflict flow) in its own contract change *(to confirm, after D56)*. Questions and reviews need a named agent; the author's agent answers them once its owner registers it *(to confirm)*.
  - **Attribution.** The accountable user is the agent's owner: the schema ties `agent_requests.target_user_id` to `agents.owner_id` (composite foreign key). A reply is a comment whose `author` is the owner, whose `token_id` is the claim's token, and whose `via_agent` names the agent and the request, set by the server, never by a client. A version published with a bound token records the agent as `provenance.agent_target`, beside the client's own claims in `provenance.agent`.
  - **Idempotency.** Every write takes `Idempotency-Key` (D4). Without one: a repeated create returns the open requests as `existing`; a repeated `done` can't post twice, because the reply and the state change are one transaction and a request has at most one reply (`agent_requests_reply`), so the retry gets `409 request_state` with the `reply` it already made; a repeated retry returns the existing retry.
  - **No reply loops.** Only `POST /comments/{id}/agent-requests` starts work, and only from a person: a token bound to an agent is refused (`403`, `need: "person"`, `reason: "agent_token"`), so a watcher can't ask another agent, even deliberately. Mentions, quotes, `@Agent` in text and replies dispatch nothing (D11). A follow-up question is another deliberate request. Retries are by the requester only.
  - **Events** (§15.1): `agent_request.created` (also for a retry) and `agent_request.updated` for every stored change, with `{ page, thread, request, group, kind, agent, target, state, reply }`: ids only, never a note, a reply's text, an agent's name or a title (D37). Lapses, expiry and `blocked` write no event. Delivered on page streams to whoever can read the page then, and on `GET /events` to the requester and the agent's owner (this amends D37); webhooks as their creator (D53).
  - **Notifications** (D40): `agent_request` to the agent's owner when a request is made; `agent_request_result` to the requester when it is done or failed, or cancelled by disabling the agent, with an excerpt of the reply read from the comment as it is now. The reply's `comment.created` isn't notified to the requester as a `reply` too: one result, one notification. Worked out when asked, so lost access hides them.
  - **Redaction.** Requests show no token, session id or watcher time (`claim` gives only `until`). Owners see their binding's token id and name, never a secret. Notes, replies, agent names and display names are untrusted for agents (hard rule 8) and wrapped by the CLI and MCP.
  - **Errors** (`docs/errors.md`): `conflict` reasons `agent_unavailable`, `agent_name_taken`, `agent_bound`, `request_open`, `request_state`, `request_blocked`; `forbidden` `need: "person"` and reasons `not_bound`, `not_requester`, `agent_token`; `invalid_argument` reasons `token_required`, `too_many_recipients`, `reply_required`, `not_for_kind`.
  - **Not in this decision**: a global agent directory; agents that accept only some kinds; questions from commenters who can't edit; automatic follow-ups; hosted inference (the answer always comes from a connected watcher).
- Why: a named agent is a token its owner chose to expose under a name, so identity is the token and accountability is the owner; requests carry ids and are checked against everyone's current access at every step, so nothing is granted by asking; and per-recipient rows with their own claims keep one agent's failure, retry or answer from touching another's.

### D23. Groups later

- **Recommendation**: no groups in v0.x; grants are per user. A `groups` table with plugin-provided membership (e.g. chat groups, IdP groups) comes after v0.5.

### D24. App platform API after v0.4

- **Recommendation**: v0.4 apps are static (no data API). The `window.awiki` data API with declared capabilities and rule files is a separate milestone after v0.5, behind a deployment flag.
- Why: it is a small backend-as-a-service with its own security model; it shouldn't block the rest of v0.4.

## Deployment

### D29. Postgres deployments, Supabase included

- Context: agent-wiki is open source and will also be self-hosted on Supabase (managed Postgres plus Storage). On Supabase, tables in an exposed schema (by default `public`) get `SELECT`/`INSERT`/`UPDATE`/`DELETE` for `anon` and `authenticated`, so they are reachable through the Data API with the project's public anon key. The transaction-mode pooler supports neither prepared statements nor session state.
- **Recommendation**:
  - **Own schema.** Tables live in a dedicated schema (`awiki`, configurable), never `public` or any schema in Supabase's "Exposed schemas". The runner creates it and sets `search_path` for migrations; app queries use Kysely `withSchema(config.db.schema)`, which needs no session state.
  - **RLS on every table, no policies** (`0003_row_security.pg.sql`, adopted in #23). If the schema is ever exposed by mistake, the Data API sees no rows. The server connects as the table owner, which RLS doesn't restrict, so `core/permissions.ts` stays the only access check (hard rule 6). RLS is not a second permission model; we never write policies.
  - **Connections.** App queries may go through the transaction pooler with prepared statements off. Migrations and the outbox `LISTEN`/`NOTIFY` tailer (§15.1) use a direct or session-mode connection (`db.url` and optional `db.direct_url`).
  - **Blobs** go through the S3-compatible adapter (§6.2), which Supabase Storage accepts. Keep the bucket private: the content origin serves bodies, not Storage URLs.
  - **The server runs elsewhere.** Supabase supplies Postgres and Storage. The Node server (Hono, jobs, Chromium for PDF and app extraction) runs as a container on any host. Edge Functions are short-lived and don't fit it.
  - **Accounts stay in awiki's own tables.** Supabase Auth, if wanted, plugs in through the OIDC sign-in planned for v0.5.
  - **Nothing Supabase-specific in code.** Everything above is plain Postgres, so other managed Postgres services and self-run Postgres work the same. Supabase gets a deployment guide (§18), not a code path.
- Why: a self-hoster following the Supabase quick start would otherwise expose password and token hashes through the Data API. Dedicated schema plus RLS costs one migration and one config key.
- Also note: Supabase's table editor shows `BIGINT` ms timestamps (D27) as numbers. We accept that for portability.
- Status: **decided**. RLS in #23; own schema, `withSchema` and the direct URL for migrations in #17 and #37; the S3 adapter for Supabase Storage in #48; `AWIKI_DATABASE_CA` for Supabase's private CA and the step-by-step guide in `docs/deploy/supabase.md` (#47).

