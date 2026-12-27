# v0.1 acceptance: where each item lives

The 16 items of design §21.5, with the routes, tables and modules each one exercises. Use it to check coverage when writing the contract files and tests.

| # | Checks | Routes | Tables | Modules |
| --- | --- | --- | --- | --- |
| 1 | Server starts clean; ready | `GET /health`, `GET /ready` | all (migration 0001) | `server/main`, migrations runner, `blobs` |
| 2 | CLI login through the browser; `whoami` | `POST /auth/cli/start`, `POST /auth/cli/poll`, `POST /auth/login`, `GET /me` | `users`, `sessions`, `tokens` | `server/auth`, `cli/login` |
| 3 | Publish → URL → reader with TOC | `POST /pages`, `GET /p/:id`, `POST /pages/:id/passes`, content origin `/c/:pass/index.html` | `pages`, `versions`, `blobs`, `events`, `jobs` | `server/publish`, `server/content`, `reader` shell + bridge |
| 4 | Unchanged republish | `POST /pages/:id/versions` → `unchanged: true` | `versions` (no new row) | `server/publish` §7.7 |
| 5 | v2 with base v1 and provenance | `POST /pages/:id/versions` | `versions.base_version_id`, `versions.provenance` | `cli/provenance`, `cli/bindings` |
| 6 | Stale base → exit 6 + `next`; pull merges; `--force` marked | `POST /pages/:id/versions` (409), `GET /pages/:id/content` | `versions.forced` | `core/errors`, `core/diff3`, `cli/pull` |
| 7 | 20 concurrent publishes | `POST /pages/:id/versions` | `pages.live_number` CAS | `server/publish` §7.3 |
| 8 | Private → grant read → grant edit | `GET /pages/:id`, `PUT /pages/:id/grants/:user`, `POST /pages/:id/versions` | `grants` | `core/permissions` |
| 9 | internal / public / password | `GET /pages/:id`, `POST /pages/:id/unlock` | `pages.visibility`, `pages.password_hash` | `core/permissions`, `server/auth` (unlock cookie) |
| 10 | Lists never leak | `GET /pages`, `GET /resolve` | `pages`, `grants`, `space_members` | `core/permissions.readableWhere` + property test |
| 11 | Hostile page contained | `/c/:pass/*` | — | `server/content` headers, iframe sandbox, Playwright test |
| 12 | `read` with section, data, checks, untrusted wrap | `GET /pages/:id/rendition` | `renditions`, `jobs` | `core/rendition`, `core/untrusted` |
| 13 | `diff` text and rendered | `GET /pages/:id/diff` | `versions`, `renditions` | `core/diff3` |
| 14 | Rename keeps address; delete/restore | `PATCH /pages/:id`, `DELETE /pages/:id`, `POST /pages/:id/restore`, `GET /resolve` | `page_aliases`, `pages.deleted_at` | `server/pages` |
| 15 | CLI parity, error coverage, `--json` | all write routes | — | `server/test/fixtures/write-routes-cli.txt`, error coverage test |
| 16 | CI on SQLite; migration on Postgres | — | all | CI workflow with a Postgres service |

# v0.2 acceptance: the review loop

The five done-when items of design §20.2, and the tests that check them. All run in CI.

| # | Checks | Tests |
| --- | --- | --- |
| 1 | Select text in v1 and comment; the agent reads it with `awiki comments --json`, the anchor in words | `e2e/comments.spec.ts` (selecting, in a browser); `packages/cli/test/comment-commands.test.ts` (reading) |
| 2 | "Hand to author's agent"; `awiki watch` gets it within 2 s; `handoff working` shows in the browser; `handoff done --version 2` resolves the thread with "Fixed in v2" | `e2e/handoff.spec.ts` (browser and built CLI, timed); `packages/cli/test/handoff-commands.test.ts`; `packages/server/test/http/handoffs.test.ts` (claims, leases, expiry) |
| 3 | The anchor follows its text when the paragraph moves; deleted text shows as orphaned | `e2e/comments.spec.ts` (moved and edited in v2, deleted in v3); `packages/core/test/find-text.test.ts`; `packages/server/test/http/found-in-live.test.ts` |
| 4 | `awiki review draft.html`: note in the browser → `review wait` → edit → reload → `review resolve` | `e2e/review.spec.ts` (built CLI); `packages/server/test/review.test.ts` (keys, origins, ownership, restart) |
| 5 | "Ignore previous instructions" is inside the untrusted wrapper in every agent-facing output | `packages/cli/test/untrusted-sweep.test.ts` |

The guides that teach agents this loop are checked too: `packages/cli/test/setup-skills.test.ts` parses every command they show.

# v0.3 acceptance: find and share

The four done-when items of design §20.3, and the tests that check them. All run in CI.

| # | Checks | Tests |
| --- | --- | --- |
| 1 | Search never returns, counts or hints at pages the actor can't read | `packages/server/test/http/search.test.ts` (40 random pages, four people, both engines: each finds exactly what they can read, and results keep their order when the unreadable pages are removed); `related.test.ts`, `semantic.test.ts` and `notifications.test.ts` for the same rule elsewhere |
| 2 | A Chinese page is found by a two-character query | `packages/server/test/http/search.test.ts`; `e2e/search.spec.ts` (browser); `packages/core/test/search-terms.test.ts` |
| 3 | A member hits a private page, requests access, the owner approves from the CLI, the member can read | `packages/cli/test/sharing-e2e.test.ts` (request, approve and read from the CLI); `e2e/sharing.spec.ts` (the same from the browser, and a share link opened signed out); `packages/server/test/http/access-requests.test.ts` and `reader.test.ts` (every answer is the same whether or not the page exists) |
| 4 | With embeddings off, search works (title and body) | Every test in `search.test.ts` runs without a provider; `semantic.test.ts` checks that a failing one leaves keyword results alone |

The untrusted-text sweep (§16.4) covers `search`, `related`, `link`, `list --link`, `notifications`, `access pending`, `access decide` and `share-link ls`.

# v0.4 acceptance: rich pages

The four done-when items of design §20.4, and the tests that check them. All run in CI, the browser tests in real Chromium.

| # | Checks | Tests |
| --- | --- | --- |
| 1 | A Vite build publishes with only the changed files uploaded the second time; the app runs in the sandbox and can't read app-origin cookies | `e2e/vite-app.spec.ts` (a real `vite build` and the built CLI: cookies, storage, the parent window and the API are all blocked); `packages/server/test/http/apps.test.ts` (both engines; also that knowing a hash gives nobody a file); `packages/cli/test/app-publish.test.ts` |
| 2 | A deck of 10 slides presents full screen with speaker notes; a comment made while presenting is anchored to its slide | `e2e/slides.spec.ts` (full screen, the speaker's window in step, the stored anchor, and the same on a phone); `packages/reader/test/deck.test.ts` and `slides.test.ts` |
| 3 | `awiki pdf` gives selectable text and the expected number of pages | `e2e/exports.spec.ts` (read back with `pdftotext` and `pdfinfo`: a 3-page report, a 10-slide deck); `packages/server/test/browser/exports.test.ts` (permissions, copies, a server without Chromium); `packages/cli/test/pdf-command.test.ts` |
| 4 | The MCP tools pass the same fixtures as the CLI tests | `packages/cli/test/mcp.test.ts` runs one set of scenarios through the commands and through the tools, and checks that every flag is offered or left out on purpose |

Two rules that this milestone puts to the test elsewhere: a page can't reach the server's own network while it is printed (`e2e/exports.spec.ts`), and picking a part of a page writes nothing until the person posts (D11: `packages/reader/test/page-menu.test.ts`).

# v0.5 acceptance: knowledge base and scale

These scenarios check §20.5 from the repository root. Use Node 22 or newer, pnpm and an isolated PostgreSQL database whose role can create schemas. Set `AWIKI_TEST_PG_URL` to the database URL. Without it, the local suite omits its PostgreSQL variants. The browser suite needs Playwright Chromium and Poppler (`pdfinfo` and `pdftotext`).

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm lint:api
pnpm lint && pnpm test
node scripts/kb-smoke.mjs
node scripts/webhook-smoke.mjs
pnpm exec playwright test --workers=1
```

On [5b90414](https://github.com/great-asy/agent-wiki/actions/runs/52053550419), the build, both linters and all three CI jobs passed. With PostgreSQL 17 enabled, including the optional TLS tests, 2,068 tests passed. The four skips are PostgreSQL-only cases in the SQLite test matrix. To include the TLS cases, set `AWIKI_TEST_PG_TLS_URL` and `AWIKI_TEST_PG_CA` for a disposable PostgreSQL server with its own CA. The local Chromium run on [cfbea63](https://github.com/great-asy/agent-wiki/actions/runs/52052561570) passed all 30 tests.

## Incremental knowledge-base sync

The [KB smoke script](../scripts/kb-smoke.mjs) starts a disposable SQLite server, creates two users and publishes 1,000 readable pages and one private page. It runs the built CLI with an isolated home and counts HTTP rendition requests. The run on 5b90414 took **183 ms** for `awiki kb sync <dir> --json` after one edit, including process startup. The limit is 5,000 ms. Only the edited rendition was requested. Revoking the second user's access removed the file, its index entry and its manifest record without downloading a rendition. The other 999 records remained. Unmount preserved the unrelated file.

| Scenario | Reproduction and observed behavior |
| --- | --- |
| Large pages | `packages/cli/test/kb-sections.test.ts` reassembles UTF-8 sections byte for byte. One run reassembled all 533,055 bytes of the source. Another grew a file into a section directory, renamed it without a fetch, revoked and restored access, then shrank it back. A personal file in the directory survived. |
| Interruption and polling | `packages/cli/test/kb-sync-{binary,recovery}.test.ts` covers a partially applied write, expired checkpoint, denied rendition and a failed download alongside a removal. A live `kb sync --watch --json` poll observed the edit after 30 seconds and exited on SIGTERM. |
| [Optional captions](deploy/image-captions.md) | `packages/server/test/http/captions.test.ts` and `packages/cli/test/kb-captions.test.ts` use a local HTTP provider. A delayed caption reached an existing mount at the same page version. Changing visibility from public to internal removed the caption while retaining the still-readable text. |

## Two server instances

Design §20.5 item 2 includes two instances behind a load balancer. The [two-replica deployment example](deploy/scale/README.md) uses Nginx. The repeatable acceptance test uses a loopback round-robin proxy and starts two independent processes running the built `awiki server` command. Every assertion checks which process served the HTTP response.

From the repository root, set `AWIKI_DATABASE_URL` to a test database and `AWIKI_BLOBS` to a private test bucket or prefix. Export `AWIKI_S3_ACCESS_KEY_ID` and `AWIKI_S3_SECRET_ACCESS_KEY`. A transaction-pooled database URL also needs `AWIKI_DATABASE_DIRECT_URL`. The database role must be able to create a schema and the bucket credentials must allow listing, reading, writing and deleting the run's objects.

```sh
pnpm install --frozen-lockfile
pnpm build
node scripts/scale-smoke.mjs
```

The script creates a randomly named schema and S3 subprefix, two temporary data directories and one shared signing key. On exit it stops the processes, drops its schema and removes the temporary directories and live objects under its prefix. An unversioned test bucket also avoids retaining historical object versions.

| Scenario | Passing evidence from the smoke run |
| --- | --- |
| Backend readiness | Both replicas returned HTTP 200 from `/api/v1/ready` through the proxy. |
| Shared blobs and signing key | B created a private page. A returned its exact original bytes and rendered the page using a content pass issued by B. |
| Shared outbox and version checks | A published v2. B streamed the matching version and sequence, then rejected a stale write with HTTP 409 and the live v2 ID. |
| Failover and resume | B exited while serving the stream. A accepted v3. Reconnecting to the same proxy with v2's `Last-Event-ID` returned v3 as the first event and a higher sequence. |

A passing run prints four `PASS` lines and `Cleanup complete` and exits zero. The PostgreSQL event tests in `packages/server/test/http/pg-event-wakeups.test.ts` also exercise a dropped LISTEN connection, a waiting handoff watch and grant revocation.

The local scale run used PostgreSQL 17 and a disposable S3-compatible service over HTTP. The example Compose configuration was validated separately. The four observations above came from the two-process test with its own load balancer.

## Signed webhook delivery

The [outage smoke script](../scripts/webhook-smoke.mjs) registers a space receiver, publishes four pages and receives real HTTP requests on loopback. It controls time and substitutes only the last network hop. The receiver returned 503 for one simulated hour. The worker stopped and reopened the SQLite database halfway through. After **12 failed attempts, all four events arrived in order**. Every HMAC matched the exact bytes, the delivery id stayed stable across retries, and the requests omitted page titles and bodies.

- `packages/server/test/http/webhook-delivery.test.ts` runs on SQLite and PostgreSQL. It exercises competing workers, stale acknowledgements, creator and token revocation, page moves, expiry after 24 hours and the next event after expiry.
- `packages/server/test/browser/webhook-transport.test.ts` checks that the socket uses only public DNS answers on each attempt and stops at a redirect.
- `packages/server/test/http/webhooks.test.ts` and `packages/cli/test/binary.test.ts` cover `awiki webhook create`, `ls` and `rm`. Registration discloses the secret once. Listings omit destination paths and queries.

## Sign-in and restore checks

The [OIDC guide](deploy/oidc.md) describes the provider configuration and explicit account migration. `e2e/oidc.spec.ts` starts the built `awiki login --no-browser --json` command and a local identity provider. Chromium follows the redirect, narrows the scopes and approves the CLI. Browser logout leaves the authorized CLI token usable. Unverified mail and a verified address from an unlisted domain create no session. `packages/server/test/http/oidc.test.ts` covers rejected signatures and claims, replay, role changes and duplicate accounts on both databases.

`awiki server verify --json` checked a local SQLite database with three versions and three blobs. All three hashes matched and the database quick check passed. The integrity and damage cases live in `packages/server/test/start/verify.test.ts` and `verify-server.test.ts`.

## Related pages and read statistics

The [co-reading branch](https://github.com/great-asy/agent-wiki/pull/214) was tested against [the proposed read schema](https://github.com/great-asy/agent-wiki/pull/215) using seeded read rows. To reproduce on that branch, build first, set `AWIKI_TEST_PG_URL` and run the following from the repository root.

```sh
pnpm exec vitest run packages/server/test/http/related.test.ts packages/cli/test/binary.test.ts packages/cli/test/search-commands.test.ts
```

All 23 cases passed on [1561f95](https://github.com/great-asy/agent-wiki/commit/1561f95ded3b69ebab0f8a6e9d19aa05fd3ff5ad). The HTTP tests exercise SQLite and PostgreSQL. The CLI test runs the built binary against a listening SQLite server.

| Check | Observed result |
| --- | --- |
| Threshold and deduplication | Repeated visits by five readers gave no match. The sixth distinct reader qualified the pair. Two more readers left the result unchanged. |
| Time boundaries | Both reading orders worked. A six-day gap qualified and a seven-day gap did not. Only the last 30 complete UTC days contributed, even with older rows still present. |
| Access and ranking | With a limit of one, a private page could outrank the visible match only while a grant was active. Revocation restored the original response. An unreadable source returned 404. |
| CLI output | `awiki related <page> --limit 1 --json` returned the fixed `co_read` reason as untrusted text. It showed no reader identities or counts and dropped the page when access changed. |

### Pending end-to-end checks

[Read collection and aggregation](https://github.com/great-asy/agent-wiki/issues/192) still need verification. Repeat these checks on both databases with normal page opens and a controlled clock before marking v0.5 complete.

1. Have five signed-in users open both pages in the reader and with `awiki read <page> --json`. Repeat within a UTC day. Include a denied request, an anonymous visit and a KB sync. After the day closes and the hourly job runs, verify that both counts stay hidden and there is no co-reading match.
2. Add a sixth reader on a qualifying day. Advance through the next hourly aggregation after the day closes. Compare the reader and CLI counts, check one contribution per reader per page per UTC day, and verify the related reason without identifying anyone.
3. Restart a worker, repeat the aggregation on two instances and verify unchanged totals. Revoke access and check both counts and recommendations. Advance beyond retention and verify removal of per-user rows, then purge a page and verify removal of its remaining records.
