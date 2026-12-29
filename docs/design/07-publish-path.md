# 7. Publishing

## 7.1 What a publish is

A publish turns some bytes into a new version of a page, or into a new page with version 1. It is the one write path for page content: the CLI, MCP, the browser (later, for web edits) and integrations all call the same route (§9.6).

## 7.2 Inputs

| Field | Required | Notes |
| --- | --- | --- |
| `content` | yes, or `manifest` | UTF-8 text for `html` / `md` / `slides` |
| `manifest` | for `app` | The app's files by hash, uploaded before (§14.4, D45) |
| `kind` | no | Inferred: `.md` → `md`; HTML with ≥ 2 top-level `section.slide` → `slides`; otherwise `html` (§7.5) |
| `page` | for updates | Page id; omitted when creating |
| `space`, `slug` | for creates | Default space: the actor's personal space; default slug: from the resulting title (`untitled` if nothing is left), de-duplicated with `-2`, `-3` |
| `title` | no | On create: rendition title (`<title>`, first `<h1>`, first `#`), then the base name of `provenance.source` without extension, then `Untitled`. On update: the live version's title, so an omitted title never resets one set earlier and the unchanged check (§7.7) stays stable |
| `note` | no | One line, ≤ 200 chars: what changed |
| `base_version` | for updates | The version the writer last saw. Required unless `force: true`; missing → `400 invalid_argument` with `next: ["awiki publish <file> --base <version>"]` |
| `force` | no | Publish even if `base_version` is stale. Recorded (§7.4) |
| `visibility` | no | On create: space default. On update: unchanged unless given (needs `canManage`) |
| `provenance` | no | §7.6 |
| `translation` | no | Bilingual pages (§7.11, D57): a whole translation aligned to `content`; `null` removes it; absent carries the live one over the new source |
| `Idempotency-Key` header | recommended | §9.4 |

Limits (initial values, D18): body ≤ 10 MiB after asset extraction; inline `data:` images > 64 KiB are extracted to assets by the CLI (§14.1).

## 7.3 Algorithm

```text
publish(actor, input):
  1. validate input; infer kind; compute title fallback
  2. bytes = utf8(content); sha = sha256(bytes)
  3. blobs.put(bytes)                         # idempotent, outside the transaction
  4. BEGIN
     if input.page is absent:                 # create
        require canCreateIn(actor, space)
        slug = input.slug ?? uniqueSlug(space, title)
        if (space, slug) is a live page → conflict(slug_taken)
        if (space, slug) is an alias   → conflict(slug_aliased) unless input.slug given (D13)
        insert pages(live_number = 0, …)
     page = SELECT … FROM pages WHERE id = ? (FOR UPDATE on PG)
     require canEdit(actor, page)
     if page.deleted_at → gone
     if page.live_number > 0:
        if sha == live.body_sha256 and kind/title unchanged → return { unchanged: true, version: live }   (§7.7)
        if base_version != page.live_version_id and not force → conflict(stale_base)                    (§7.4)
     n = page.live_number + 1
     insert versions(number = n, base_version_id = base_version, forced = …, provenance, …)
     UPDATE pages SET live_version_id = v, live_number = n, title, kind, updated_at
       WHERE id = page.id AND live_number = n - 1                     # CAS; 0 rows → retry from 4 (max 3)
     insert events(page.published) ; insert jobs(render:v, index:v, cover:v)
     COMMIT
  5. return { page, version, url, unchanged: false }
```

SQLite serialises writers, so the CAS never fails there; on Postgres two concurrent publishes with the same base produce one success and one `conflict`, never two versions with the same number (invariant I1).

## 7.4 Conflict protection

The rule: **a write that did not see the live version does not replace it silently** (AGENTS.md hard rule 4).

```mermaid
sequenceDiagram
  participant A as Agent (local report.html, base v3)
  participant S as Server
  participant P as Person (browser)
  P->>S: web edit → v4
  A->>S: publish (base v3)
  S-->>A: 409 conflict { live: v4, base: v3 }
  A->>S: awiki pull report.html  (v4 → report.html.v4, or 3-way merge if possible)
  A->>S: publish (base v4) → v5
```

The `conflict` error carries:

```json
{
  "error": {
    "code": "conflict",
    "message": "pg_7f3k2m9qx0ab changed since v3: the live version is v4.",
    "hint": "Pull the live version, merge your changes, then publish again with --base v4.",
    "next": ["awiki pull pg_7f3k2m9qx0ab", "awiki diff pg_7f3k2m9qx0ab --from 3 --to 4"],
    "details": { "reason": "stale_base", "base": { "id": "v_…", "number": 3 }, "live": { "id": "v_…", "number": 4, "author": "usr_…", "created_at": 1766140000000 } }
  }
}
```

`force` exists for cases where the writer knows better (e.g. reverting vandalism). Forced versions are marked `forced = 1` and shown in history; the overwritten version stays in history, so nothing is lost.

The CLI's side (bindings, pull, 3-way merge of text) is in §10.5.

## 7.5 Kind detection

| Input | Kind |
| --- | --- |
| `--kind` given | that kind (validated: `slides` must pass `isSlideDeck`) |
| file ends with `.md` / `.markdown`, or `--stdin --kind md` | `md` |
| HTML with ≥ 2 top-level `<section class="slide">` | `slides` (`core/rendition`, merged in #19) |
| directory with `--app` | `app` |
| otherwise | `html` |

A page's kind follows its live version; switching kind between versions is allowed.

## 7.6 Provenance

Every version records where it came from. The CLI fills what it can; the server adds what it knows.

| Field | Source | Example |
| --- | --- | --- |
| `actor` | server | `usr_…` (owner of the token or session) |
| `token` | server | `tk_…` |
| `client` | CLI | `awiki/0.1.0 node/22.17.0 darwin-arm64` |
| `host` | CLI | hostname, hashed unless `--provenance full` (D19) |
| `cwd` | CLI | path relative to the git root when inside a repo, else basename |
| `source` | CLI | file path relative to cwd |
| `git` | CLI | `{ remote, commit, dirty }` when the source is in a git repo |
| `agent` | CLI, from env | `{ name: "claude-code", session: "…" }` from known env vars (`CLAUDE_SESSION_ID`, `CODEX_SESSION_ID`, …) or `AWIKI_AGENT_SESSION` |
| `via` | server | `cli`, `mcp`, `web`, `api` |

Provenance is visible to the page's managers (`canManage`) and to the version's author; other readers see only author and time (§12.4). The `agent.session` is what handoffs target (§11.5).

## 7.7 Unchanged publishes

Publishing bytes identical to the live version (same sha256, same kind and title, and on a bilingual page the same translation document, §7.11) creates no version and returns `unchanged: true` with the live version. This keeps agents that republish on every run from inflating history. A changed `note` alone does not create a version.

## 7.8 Renames, moves, deletes

| Operation | Effect |
| --- | --- |
| Rename (`slug`) | `pages.slug` changes; old `(space, slug)` becomes an alias |
| Move to another space | Needs `canManage` on the page and `canCreateIn` the target; old address becomes an alias; grants are kept; space membership changes who can see it (§12.3) |
| Retitle | New title is metadata of the next version; a title-only change creates a version with the same body (title is part of the version) |
| Delete | Soft: `deleted_at` set; page disappears from lists and search; URL returns `gone` to managers with a restore hint, `not_found` to everyone else (§12.9); purged after 30 days (§18.4) |
| Restore | Clears `deleted_at`; aliases and grants intact |

## 7.9 Web edits

v0.x has no rich editor. Two browser-side writes still produce versions through the same path:

- **Revert** to an older version (creates a new version with that body; base = live).
- **Accept a suggestion** (v0.5+, §20).

Both carry `via: web` provenance and a base version, so the conflict rule holds for browsers as well.

## 7.10 Forks and merge proposals (v0.7)

Contract: D55; permissions in §12.11; schema `0024_forks`; routes under `forks` in `api/openapi.yaml`.

- **Fork** (`awiki fork <page>[@version]`, `POST /pages/:id/forks`): a new private page owned by the caller, in a space they can create in, whose version 1 is one version of the source (the **base**: the live one by default, or any older one the caller can read). Same body by sha256, kind and title; `base: null`; the caller's provenance. The base is pinned in `page_forks` and never moves. Grants, share links, tokens, comments, handoffs, access requests, subscriptions, folders and links stay behind; assets the base shows stay shown (D44). `html`, `md` and `slides` only. Everything is one transaction, so a refused fork leaves nothing.
- **Publishing on a fork** is the ordinary path (§7.3) on the fork's own page: it never touches the source.
- **Lineage** is shown as `forked_from` only to callers who can read the source now; for everyone else the fork looks like any page (§12.11).
- **Proposal** (`awiki proposal create <fork>`): asks the source (the **target**, always the fork's own source, enforced by a foreign key to `page_forks`) to take one version of the fork (the **head**, pinned). The **merge base** is the fork's base, or the head of its last accepted proposal: the newest version both sides started from, on purpose not the target version that accept made (which may hold the reviewer's resolution; as a base it would make the next head undo it, D55). One open proposal per fork; its head moves only forward.
- **Assets**: a proposal carries the assets its head version shows (`head.assets`, its `version_assets`) and no other asset of the fork. Reviewers see them through `GET /merge-proposals/:id/assets/:asset` and, in the reader, through a content-origin pass for the proposal and head that serves only those. Accepting lets the new target version show those its body names, besides what the accepter can read (D44); nothing is copied or charged to the target's quota.
- **What a closed proposal shows**: `compare` and `content` answer only while it is open. An accepted one keeps the head's title, hash and size, and its assets only as far as the version accepting made shows them, so what the reviewer left out is no longer served. Rejected and withdrawn ones keep only their metadata (the notes included): the head's routes answer `409 proposal_state`, and the proposal itself is deleted 30 days after it closed, as long as a deleted fork waits to be purged (§18.4). A reader pass for the review view isn't checked again (D10), so it keeps serving the old head for up to 10 minutes after the proposal closes or its head moves (D55).
- **Withdraw** needs only `canManage(fork, "share")`: a fork manager who lost the target can still withdraw. Everyone who can't see the proposal is answered `204`, whatever the id names (unknown, or any state), so the answer says nothing about the target or the decision (§12.11). Deleting the fork withdraws with the fork's owner as `closed_by` and no note, like a withdrawal by hand.
- **Accept** is a publish on the target that names both what was reviewed and what it merges onto:

```text
accept(actor, proposal, { head, base_version, content? }):
  BEGIN
  require proposalDecideDenial(actor, target, fork) is null      # canEdit(target)
  p = SELECT … FROM merge_proposals WHERE id = ? (FOR UPDATE on PG)
  if p.state != open                → conflict(proposal_state)
  if p.head != head                 → conflict(stale_head)
  if target.live != base_version    → conflict(stale_base)          # hard rule 4, no force
  body = content ?? merge3(mergeBase(p), live, head)               # D15
  if body has conflicts             → conflict(merge_conflict)
  v = publish(target, body, base = live, provenance.merge_proposal = p.id,   # §7.3; may be unchanged
              also_show = assets of head(p) that body names)               # D44 + carried assets
  UPDATE merge_proposals SET state = accepted, result = v … WHERE id = p.id AND state = open
  insert events(page.published, merge_proposal.updated)
  COMMIT
```

- **Resolving a conflict** (#234) needs no route of its own: `compare` lists the regions (each side's lines) and `content?which=merged` is the same merge with diff3 markers, made from the live version and head its headers name. `splitMerge` in `core/diff/regions.ts` finds the regions in the merge by those lines under this merge's own marker labels (`proposalMarkerLabels`: `target vN`, `base vN`, `proposal mp_… vN`, the ones the server writes), not by marker-looking lines alone, and gives up rather than guess when a copy of a region with the same labels is in the text; a region at the very end gets back a side's missing final line break from that side's body. `resolveMerge` puts a body together from one pick per region (this page's, the proposal's, both, or written text). The reader's review view ("Resolve conflicts") resolves region by region this way, previewing the whole merged text (clean runs as they will be published, each conflict as picked or both sides), with a title field when both sides changed the title, and accepts with `content` (and `title`); "Discard and go back" drops the choices without sending anything. The CLI path is `awiki proposal pull --merged`, edit, `accept --file [--title]`; not accepting cancels it. Both refuse a body that still has marker lines of this merge by the same rule (`proposalMarkerLines` in `core/diff/markers.ts`: lines in the shape of the three labels with any version number, `<<<<<<< target vN`, `||||||| base vN` and `>>>>>>> proposal {this proposal} vN`, so a file pulled before live moved on is still caught, and `=======` after such a `<<<<<<<`; another proposal's `>>>>>>>` line is text); marker-like lines the page already had are text and publish. Either way the body is published as it is, onto the live version and head that were compared (`stale_base` / `stale_head` otherwise: compare again). A kind changed on both sides can't be resolved by the reviewer: `MergeComparison` has no kind, so the reader looks up the three kinds (the live version and a base on the target from the page, a base on the fork from the accepted proposal whose head it is) and blocks before publishing.

Deleting a fork withdraws its open proposal; purging either page removes its lineage rows and proposals (§18.4). An accepted proposal is kept until then, so a reviewer who kept its id learns, at least 30 days after the fork was deleted, that the fork is gone for good, and nothing else about it (D55).

## 7.11 Bilingual pages (v0.6)

Contract: D57; schema `0026_translations`; routes under `translations` in `api/openapi.yaml`; rules in D57, with a reference implementation in `core/lang-tags.ts`, `translations.ts`, `translation-segments.ts` (`translation-markdown.ts`, `translation-html.ts`), `translation-compose.ts`, `translation-align.ts`, `translation-writes.ts`, which nothing calls at runtime before #222. Built by #222 (publish and read a pair) and #224 (stale translations).

- **One version, source and translation.** The body stays the source (kind `md`, `html` or `slides`); a bilingual version also has one **translation document** (a blob by sha256, row in `version_translations`, written with the version, never updated). A version without one is single-language, so everything that reads bodies (diff, merge, forks, rendition, `found_in_live`) is unchanged.
- **Languages**: declared BCP 47 tags (language, optional script and region), sent in any case, stored and answered in canonical case by one rule for translations and anchors (`lang-tags.ts`), source ≠ target; one target per version.
- **Segments**: the source's paragraphs (Markdown paragraphs, headings, list items, quotes, tables; in HTML each run of inline content in a block, so text beside a nested list or an `hr` is kept), each replaced as a whole by its translation, the structure around it kept. Code (also inside list items and quotes), front matter, raw HTML blocks and link reference definitions are **verbatim**: never translated. Text is compared with whitespace normalized, a line break between CJK characters removed, so reflowing changes nothing.
- **Sizes**: the body 10 MiB (D18); the translation document its own 10 MiB; the request's JSON 24 MiB. A carried document over its limit loses `previous` lists from the end first, then is `413 reason: "translation"`.
- **Assets**: images the translated texts name join the body's in `version_assets` (D44), or come back in `missing_assets`.
- **Each entry covers a source text**: the normalized text of the paragraph it was translated from. Equal to the paragraph now → `current`; different → `stale`; no entry → `missing`; a split or join the alignment won't guess at → `ambiguous`, with the earlier translations as `previous`.
- **Publishing the source alone carries the translation over** (`carryTranslation`): unchanged and moved paragraphs keep their key and entry (current), edited ones keep theirs (stale), new ones are missing, splits and joins ambiguous, deleted ones leave. Keys (`s1`, `s2`, …) follow paragraphs and are never reused.
- **Publishing a translation** sends one entry per segment (`TranslationInput`), positional; the server assigns keys. **Updating some paragraphs** (`POST /pages/:id/translation`) names keys, the source text each was translated from (`expect_source`) and the new text, on the live base (no `force`): a source that moved on is `409 source_changed`, and nothing else changes. Sending the same text with the new source **confirms** a stale translation (`current`); an ambiguous run (a split, a join, an edit next to an insertion) is redone segment by segment from its `previous` translations. Each is a new version; `provenance.translation` says `set`, `update`, `remove` or `carry`.
- **Reading**: `Version.translation` (counts), `GET /pages/:id/translation` (per paragraph, with status, previous translation and both sources), `?lang=<target>` on content, rendition, diff and passes for the translated body; a language the version doesn't have serves the source with `lang: null` (single-language) or the source language, except on `diff` (`unknown_lang`). Titles aren't translated (D28). Anchors may name `lang` and `segment` (§11.2).

```text
publish(actor, page, { content, translation? }):        # §7.3, inside the same transaction
  segs = translationSegments(kind, content)
  if translation is object  → doc = buildTranslation(…, base = live)   # 400 on any refusal
  elif translation is null  → doc = none                               # op: remove
  elif live has a doc       → doc = carryTranslation(liveSegs, liveDoc, segs)   # op: carry
                              doc = fitTranslationDocument(doc) ?? 413 translation   # drops previous from the end
  any doc over 10 MiB       → 413 { reason: "translation" }
  assets = assetRefs(content) ∪ translationAssetRefs(doc)                # version_assets, missing_assets (D44)
  unchanged iff same body, kind, title and serialize(doc)
  insert versions(…) ; if doc: blobs.put(serialize(doc)) before BEGIN; insert version_translations(counts)

updateTranslation(actor, page, { base_version, segments[] }):
  require canEdit ; base_version == live else conflict(stale_base)     # no force
  r = applyTranslationUpdate(live body, live doc, segments)           # 400 / 409 source_changed
  publish(live body, kind, title, doc = r.doc, provenance.translation = { op: update, segments: r.changed })
```
