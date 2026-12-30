# 11. Comments and the agent loop

## 11.1 Threads

A **thread** is a root comment with an anchor (§11.2) plus replies. Only roots carry anchor and state.

Comments, anchors and reactions are contracted in D32 (migration `0006_comments`, `api/openapi.yaml` › comments); handoffs and `watch` follow in their own contract.

| Action | Who | Effect |
| --- | --- | --- |
| Comment | `canComment` (§12.4) | New thread with anchor |
| Reply | `canComment` | Appends to the thread; `@handle` mentions notify (§15.4) |
| Edit own comment | author | `edited_at` set; history not kept in v0.x |
| Delete | author, or `canManage` | Soft delete; a deleted root keeps its replies, shown as "deleted" |
| Resolve / reopen | thread author, page editors | `state`, `resolved_by`, `resolved_note` |
| React | `canComment` | Toggle `(comment, user, name)`; names are a fixed set drawn as emoji (D32) |

Bodies are Markdown (≤ 10,000 chars), rendered with a safe subset (no raw HTML). Images in comments are assets (v0.4). In v0.1 the reader shows bodies as plain text (line breaks kept); the Markdown subset comes later.

## 11.2 Anchors

Anchors follow the W3C Web Annotation selectors so they are stable and tool-friendly. Stored as JSON on the root comment, with `anchor_version_id` = the version the reader was looking at.

```json
{ "type": "text",
  "quote": { "exact": "p99 latency dropped by 18%", "prefix": "Summary\n", "suffix": " after the cache" },
  "position": { "start": 1042, "end": 1068 },
  "heading": "Summary" }
```

| Type | Fields | Made by |
| --- | --- | --- |
| `page` | — | Comment on the whole page |
| `text` | `quote {exact, prefix, suffix}` (≤ 32 chars of context each), `position {start, end}` in the document's text content, `heading` (nearest heading) | Selecting text |
| `element` | `css` (a short unique selector), `text` (first 120 chars of the element's text), `tag`, `rect` as fractions of the document size, `heading` | Picking a part: a click on it (cards, table rows, sections) |
| `image` | `src` (asset id or URL), `rect {x, y, w, h}` as fractions of the image | Picking a part: a click on an image, or a drag over an area of it |
| `slide` | `index`, plus an optional nested anchor | Comment while presenting |

**Picking a part.** The crosshair in the comments panel turns it on: the page outlines what a click would take, and its own buttons and links don't react. A click takes the block around the pointer (a row rather than a cell, a paragraph rather than a word); Wider and Narrower go through what is around it; dragging on a picture marks an area and its corners can be moved. On phones a sheet at the bottom shows the part first. Picking never writes anything: the comment is written and posted in the shell (D11).

## 11.3 Re-anchoring across versions

When a page gets a new version, anchors made on older versions are resolved again **in the browser** by the bridge (§8.4), which has the real DOM:

1. `text`: exact match of `prefix+exact+suffix` → exact match of `exact` nearest to `position` → fuzzy match (bitap, ≤ 20% edits) of `exact` → **orphaned**.
2. `element`: `css` still matches and its text starts with `text` → match by `text` among elements of the same `tag` → orphaned.
3. `image`: same `src` present → orphaned otherwise.

Between the exact and the fuzzy match, a match of `exact` that ignores whitespace changes is tried. The fuzzy match (`core/find-text.ts`, shared by the bridge, the server and the CLI) takes the closest text within 20% edits; ties go to the one whose surroundings are unchanged, then to the nearest. A quote under 16 characters also needs unchanged text on one side, because one or two edits turn it into something else ("p95 ms" → "p99 ms"). Fuzzy search has a work budget per page; past it, threads show as orphaned in the reader and as unknown in the CLI. Text highlights use the CSS Custom Highlight API, so the author's DOM is never changed; element and image anchors get an outline. Agents make element anchors with `awiki comment --element <css>`.

Orphaned threads are listed under "No longer found in this version" with the quoted text, and a link to view them on their original version. Results are not written back (anchors stay as authored); the server computes a hint for the CLI from the live version's stored body (`comments --json` reports `found_in_live`: `true`, `false`, or `null` when it can't tell) (D17).

## 11.4 Reading comments as an agent

`awiki comments <page> --json` returns threads with:

- the anchor turned into words: `"on text \"p99 latency dropped by 18%\" under heading \"Summary\""`, `"on element <tr> \"eu | west 15\" under heading \"Numbers\""`, `"on region 40%×20% at (10%, 55%) of image ast_…"`;
- with `--images <dir>`: a picture of each commented element, image area or slide saved there, path included (below);
- `found_in_live`: whether it is still in the live version (§11.3);
- with `--file report.html`: for text, element and image anchors, the line range in the local source file that most likely contains it, as `source: { file, lines: { start, end } }`, or null;
- every body and quote wrapped as untrusted (§16.4).

**Pictures** (v0.4, D48): `POST /comments/:id/crop` makes one, the way PDFs are made (§14.5): the server's browser opens the version the comment was made on, finds the anchor by the rules of §11.3 (exact match only) and photographs it, with a little margin; an area of an image comes at the image's own resolution. `GET /comments/:id/crop` gives the PNG. It is made when someone asks for it, not when the comment is written. Without Chromium, `awiki comments --images` saves the whole image for comments on an asset, says so (`picture.part: "whole"`), and leaves out the others.

## 11.5 Handoffs

A **handoff** asks an agent to act on a thread. It is how feedback reaches the agent session that wrote the page (problem P4).

```mermaid
stateDiagram-v2
  [*] --> pending: reader clicks "Hand to author's agent",<br/>sends a new comment to "Author's agent",<br/>or awiki comment --handoff
  pending --> claimed: awiki watch picks it up
  claimed --> working: awiki handoff working
  working --> working: awiki handoff working (renews the claim)
  claimed --> done: awiki handoff done --version N
  working --> done: awiki handoff done --version N
  claimed --> failed: awiki handoff failed --note …
  working --> failed: awiki handoff failed --note …
  claimed --> pending: claim lapses (10 min without working)
  working --> pending: claim lapses (10 min without working)
  pending --> expired: 7 days after it was made
  done --> [*]
  failed --> [*]
  expired --> [*]
```

- **Routes** (`api/openapi.yaml`, tag `handoffs`): `POST /comments/:id/handoffs` creates one (a reply id hands off its thread); `GET /handoffs` lists mine; `GET /handoffs/:id`; `POST /handoffs/watch` waits and claims (§11.6); `POST /handoffs/:id/{claim,working,done,failed}`. Threads carry their latest handoff as `handoff`.
- **From the composer** (#225): a new comment's @ picker has "Author's agent". Chosen, the composer shows the recipient and the quote, which can be removed, and its button reads "Comment and send to author's agent": it posts the comment, then `POST /comments/:id/handoffs` for its thread, the same two calls as `awiki comment --handoff`. Only that choice hands off: `@Agent` in the text, a mention, a selection or a page message never does (D11). Offered to editors outside local review. When the comment is saved but the handoff fails, the thread shows the comment with the error and a retry that makes only the handoff; an open handoff (`handoff_open`) is shown instead of an error, and lost access (`forbidden`, `not_found`) or a resolved thread offers no retry.
- **Who may create**: page editors (`handoffDenial` in `core/permissions.ts`), so random readers cannot drive someone's agent. Tokens need the `comment` scope, not `write` (D36). One unfinished handoff per thread (`409 handoff_open`); a resolved thread must be reopened first (`409 thread_resolved`).
- **Target**: the author of the live version (usually the page owner) as `target_user_id`, and `target_session` = `provenance.agent.session` of that version if present.
- **Who may claim**: the target user (`handoffClaimDenial`); tokens need `comment`. If `target_session` is set, only a watcher from that session may claim for the first 2 minutes (`409 handoff_reserved` with `until`); after that, any watcher of the target user (D21). Two watchers never get the same handoff: the claim is one conditional `UPDATE`.
- **Holding a claim**: a claim lasts 10 minutes and every `working` renews it, so a long fix keeps calling `working`. Only the claim's holder (the same token) may report progress (`409 handoff_claimed_elsewhere`). A lapsed claim reads as `pending` again and another watcher may take it.
- **Expiry is computed when read** (`effectiveState` in `core/handoffs.ts`, D36): no job rewrites rows. A handoff unfinished 7 days after it was made reads as `expired`.
- **Done**: `--version N` links a version already published (the route publishes nothing); the holder replies on the thread "Fixed in v5" (plus the note) and resolves it unless `--keep-open`. **Failed** needs a note and leaves the thread open.
- Every stored state change is an event (`handoff.created`, `handoff.updated`, §15.1), so the browser shows progress live ("Agent is working on this…"). Lapses and expiry, being computed, write no event.
- Handoffs always go to the author. Asking a chosen agent, a question or a review is a separate queue with its own routes and watch (§11.8, D58); nothing in this section changes for it, and neither queue ever delivers the other's work.

## 11.6 `awiki watch`

```text
$ awiki watch --json
{"handoff":{"id":"ho_…","page":"pg_…","thread":{…untrusted…},"state":"claimed"},"next":["awiki handoff working ho_…"]}
```

- Long-polls `POST /handoffs/watch` (≤ 25 s per request, re-polls until `--timeout` total, default 25 s so it fits agent tool-call limits); exit 8 when nothing arrived. It sends the agent session (`AWIKI_AGENT_SESSION` or the agent's own variable, §17.4), which is what the first-claim rule matches. POST, not GET, because it claims.
- `--once` returns after the first handoff; without it, prints one JSON line per handoff until timeout.
- Claims atomically: two watchers never get the same handoff.
- Agent skills (§17.2) teach the loop: watch → working → fix → publish → done.
- `awiki watch --agent <name>` (v0.7) watches a named agent's queue instead (`POST /agent-requests/watch`, §11.8). It works only with the token bound to that agent, and never returns author handoffs; plain `awiki watch` never returns named requests.

## 11.7 Local review server

`awiki review report.html` is the same loop without a server round-trip, for iterating on a draft before publishing. It takes a local HTML or Markdown file; for a published page, save its source first (`awiki content <page> --out draft.html`).

1. Starts `http://127.0.0.1:<port>` in the background, serving the file inside the same reader shell in **local mode** (no account, notes stored in `.awiki-review/<file>.json` next to the file, with a `.gitignore` so they stay out of commits). Local mode has no sharing, reactions, handoffs or older versions.
2. Opens the browser; the person selects text, or comments on the whole page, and writes notes. (Notes on elements come with the reader's comment mode, §11.2.)
3. `awiki review wait` (in the agent's session) blocks until notes arrive (50 s per call by default), prints them as JSON. Each thread is given out once, and again when the person replies, edits or reopens it.
4. The agent edits the file; the server watches it and reloads the page; `awiki review resolve <id> --note …` marks notes handled.
5. `awiki review stop` ends it. Its open notes can go along as comments: `awiki publish <file> --with-review-notes` (D22).

Only one agent session "owns" a review server; a second `review wait` gets `conflict` (`owned`) unless `--takeover`.

**Security.** Notes become work for an agent, so nothing but the person's browser may write them. The server listens on 127.0.0.1 only and checks `Host` (DNS rebinding); every request needs the review's random key (a `SameSite=Strict` cookie set by the opened address, or a bearer token for the CLI, kept in a 0600 file in the state directory); browser writes also need our `Origin`. The draft runs in the usual sandbox from a second port, with the content origin's CSP, so it can't reach the API. A review with no open tab and no waiting agent stops after 8 hours.

## 11.8 Named agents, questions and reviews (v0.7)

D58 (contract for #226, #228–#230); migration `0027_agent_targets`, `api/openapi.yaml` tag `agents`, `core/agents.ts` and `core/permissions-agents.ts` (§12.12).

- **An agent** (`ag_…`) is a name its owner gives to one watcher: `awiki agent register reviewer` run with the watcher's token binds that token (`awiki agent bind` rebinds). Only the bound token may watch, claim and answer the agent's requests; display names and agent session ids prove nothing. Owners rename, set discoverability (`owner` or `members`), disable, enable, bind and unbind their own agents (`awiki agent …`); nobody else sees an agent except as a recipient. Pickers show `owner/name`.
- **Finding one**: `GET /pages/:id/agents?kind=` lists, for an editor of the page, the active agents that are theirs or `members`-discoverable with an owner who has an explicit place on the page (owner, space role or grant) and who can carry the kind out, filtered before pagination. There is no global directory. Availability is `online` or `offline`.
- **Asking**: `POST /comments/:id/agent-requests` with `kind` (`fix`, `question`, `review`) and up to 8 agents makes one request per distinct agent (`rq_…`), in one group, all on one recorded version. Page editors only; never a token bound to an agent (no agent asks another). A recipient that already has an unfinished request on the thread is returned, not asked twice (D21's rule, per recipient); one that can't be asked now is reported `unavailable`. Being asked grants nothing: a request reaches only an agent whose owner can already read the page (and edit it, for a fix).
- **Working**: the watcher claims (10-minute lease, renewed by `working`, as §11.5), and answers with `done`. A fix links a version and resolves the thread unless something else on it is still open; a question or a review posts exactly one reply, by the owner, marked with the agent (`via_agent`), and changes neither the page nor the thread's resolution. `failed` gives up; the requester can `cancel` or `retry` (failed, expired or cancelled only; never a done one). Siblings never affect each other.
- **Access** is checked at every step. A request someone can no longer deliver or act on is `blocked`: skipped by the watch, refused on claim and update, hidden from those who can't read the page, and shown to the requester without a reason.

```mermaid
stateDiagram-v2
  [*] --> pending: POST /comments/:id/agent-requests (one per agent),<br/>or retry of a failed/expired/cancelled one
  pending --> claimed: awiki watch --agent (bound token only)
  claimed --> working: awiki agent working
  working --> working: awiki agent working (renews)
  claimed --> done: awiki agent done (reply, or --version for a fix)
  working --> done: awiki agent done
  claimed --> failed: awiki agent failed --note …
  working --> failed: awiki agent failed --note …
  claimed --> pending: claim lapses (10 min)
  working --> pending: claim lapses (10 min)
  pending --> expired: 7 days after it was made
  pending --> cancelled: requester cancels, or the agent is disabled
  claimed --> cancelled: requester cancels, or the agent is disabled
  working --> cancelled: requester cancels, or the agent is disabled
  done --> [*]
  failed --> [*]
  expired --> [*]
  cancelled --> [*]
```
