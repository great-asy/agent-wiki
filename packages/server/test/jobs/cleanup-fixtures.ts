/** Shared fixtures for the cleanup job tests. */
import { newId } from "@awiki/core";
import { type Ctx, type Db, recordBlob, softDeletePage, transaction } from "../../src/index.js";
import { makePage } from "../store/fixtures.js";
import { type TestClock, uniq } from "../store/harness.js";

export const DAY = 24 * 60 * 60 * 1000;
export const quiet = () => {};

export const count = async (
  db: Db,
  table: string,
  column: string,
  value: string,
): Promise<number> => {
  const row = await db.kysely
    // biome-ignore lint/suspicious/noExplicitAny: a table name from the test
    .selectFrom(table as any)
    .select((eb) => eb.fn.countAll<number | string>().as("n"))
    // biome-ignore lint/suspicious/noExplicitAny: a column name from the test
    .where(column as any, "=", value)
    .executeTakeFirstOrThrow();
  return Number(row.n);
};

export const MD = "b".repeat(64);
export const DATA = "c".repeat(64);

/**
 * A page with a row in every table that names a page, a version or a comment,
 * as a published, reviewed, indexed page would have. `linker` links to it.
 */
export async function seedPage(db: Db, clock: TestClock, ownerId: string, otherId: string) {
  const { page, version } = await makePage(db, clock, {
    spaceId: (await personalSpace(db, ownerId)) as string,
    ownerId,
  });
  const linker = await makePage(db, clock, {
    spaceId: (await personalSpace(db, ownerId)) as string,
    ownerId,
  });
  // Forks (D55): the page is a fork of the linker, and has a fork of its own.
  const fork = await makePage(db, clock, {
    spaceId: (await personalSpace(db, otherId)) as string,
    ownerId: otherId,
  });
  await transaction(
    db,
    async (ctx: Ctx) => {
      const now = ctx.now();
      const q = ctx.q;
      await recordBlob(ctx, MD, 5);
      await recordBlob(ctx, DATA, 5);
      await q
        .insertInto("renditions")
        .values({
          version_id: version.id,
          renderer: "test",
          title: null,
          markdown_sha256: MD,
          data_sha256: DATA,
          checks: "[]",
          created_at: now,
        })
        .execute();
      const asset = newId("asset");
      await q
        .insertInto("assets")
        .values({
          id: asset,
          sha256: DATA,
          size: 5,
          mime: "image/png",
          filename: null,
          alt: null,
          owner_id: ownerId,
          space_id: page.space_id,
          page_id: page.id,
          created_at: now,
          deleted_at: null,
        })
        .execute();
      await q
        .insertInto("version_assets")
        .values({ version_id: version.id, asset_id: asset })
        .execute();
      const root = newId("comment");
      const reply = newId("comment");
      await q
        .insertInto("comments")
        .values([
          {
            id: root,
            page_id: page.id,
            thread_id: root,
            parent_id: null,
            author_id: otherId,
            token_id: null,
            body: "root",
            anchor: null,
            anchor_version_id: version.id,
            state: "open",
            resolved_by: null,
            resolved_note: null,
            resolved_at: null,
            created_at: now,
            edited_at: null,
            deleted_at: null,
          },
        ])
        .execute();
      await q
        .insertInto("comments")
        .values({
          id: reply,
          page_id: page.id,
          thread_id: root,
          parent_id: root,
          author_id: ownerId,
          token_id: null,
          body: "reply",
          anchor: null,
          anchor_version_id: null,
          state: null,
          resolved_by: null,
          resolved_note: null,
          resolved_at: null,
          created_at: now,
          edited_at: null,
          deleted_at: null,
        })
        .execute();
      await q
        .insertInto("reactions")
        .values({ comment_id: reply, user_id: otherId, name: "+1", created_at: now })
        .execute();
      await q
        .insertInto("handoffs")
        .values({
          id: newId("handoff"),
          page_id: page.id,
          thread_id: root,
          requested_by: otherId,
          target_user_id: ownerId,
          target_session: null,
          state: "pending",
          note: null,
          agent_note: null,
          claimed_by_token: null,
          claimed_session: null,
          lease_until: null,
          result_version_id: version.id,
          created_at: now,
          updated_at: now,
          expires_at: now + 7 * DAY,
        })
        .execute();
      // Named agent requests (D58): a done question whose reply is on this page,
      // and its retry chain's first attempt. The agent itself is the owner's and stays.
      const agent = newId("agent");
      await q
        .insertInto("agents")
        .values({
          id: agent,
          owner_id: ownerId,
          name: newId("agent").slice(3),
          discoverable: "members",
          state: "active",
          token_id: null,
          bound_at: null,
          last_seen_at: null,
          created_at: now,
          updated_at: now,
          disabled_at: null,
        })
        .execute();
      const group = newId("agent_request_group");
      const failed = newId("agent_request");
      const request = {
        group_id: group,
        page_id: page.id,
        thread_id: root,
        version_id: version.id,
        agent_id: agent,
        target_user_id: ownerId,
        requested_by: otherId,
        note: null,
        agent_note: null,
        claimed_by_token: null,
        lease_until: null,
        result_version_id: null,
        cancel_reason: null,
        created_at: now,
        updated_at: now,
        expires_at: now + 7 * DAY,
      };
      await q
        .insertInto("agent_requests")
        .values({
          ...request,
          id: failed,
          kind: "review",
          state: "failed",
          attempt: 1,
          retry_of: null,
          reply_comment_id: null,
        })
        .execute();
      await q
        .insertInto("agent_requests")
        .values({
          ...request,
          id: newId("agent_request"),
          kind: "review",
          state: "done",
          attempt: 2,
          retry_of: failed,
          reply_comment_id: reply,
        })
        .execute();
      await q
        .insertInto("grants")
        .values({
          page_id: page.id,
          user_id: otherId,
          scope: "read",
          granted_by: ownerId,
          created_at: now,
        })
        .execute();
      await q
        .insertInto("share_links")
        .values({
          id: newId("share_link"),
          page_id: page.id,
          secret_hash: uniq("hash"),
          scope: "read",
          max_uses: 1,
          uses: 1,
          note: null,
          created_by: ownerId,
          created_at: now,
          expires_at: now + 7 * DAY,
          last_used_at: now,
          revoked_at: null,
        })
        .execute();
      await q
        .insertInto("access_requests")
        .values({
          id: newId("access_request"),
          page_id: page.id,
          requester_id: otherId,
          scope: "edit",
          message: "please",
          state: "pending",
          decided_scope: null,
          decided_by: null,
          decided_at: null,
          created_at: now,
        })
        .execute();
      await q
        .insertInto("subscriptions")
        .values({ user_id: otherId, page_id: page.id, created_at: now })
        .execute();
      const folder = newId("folder");
      await q
        .insertInto("folders")
        .values({
          id: folder,
          space_id: page.space_id,
          parent_id: null,
          name: uniq("f"),
          depth: 1,
          created_by: ownerId,
          created_at: now,
        })
        .execute();
      await q
        .insertInto("folder_items")
        .values({ folder_id: folder, page_id: page.id, added_by: ownerId, added_at: now })
        .execute();
      await q
        .insertInto("page_aliases")
        .values({ space_id: page.space_id, slug: uniq("old"), page_id: page.id, created_at: now })
        .execute();
      await q
        .insertInto("search_pages")
        .values({
          page_id: page.id,
          version_id: version.id,
          slug: page.slug,
          indexer: "test",
          indexed_at: now,
        })
        .execute();
      await q
        .insertInto("search_chunks")
        .values({
          page_id: page.id,
          version_id: version.id,
          ordinal: 0,
          heading: null,
          text: "A page",
          terms: "a page",
        })
        .execute();
      await q
        .insertInto("page_vectors")
        .values({
          page_id: page.id,
          version_id: version.id,
          model: "m/2",
          indexer: "test",
          dims: 2,
          hashes: "[]",
          vectors: new Uint8Array([1, 2]),
          created_at: now,
        })
        .execute();
      await q
        .insertInto("page_refs")
        .values([
          { page_id: linker.page.id, target_id: page.id },
          { page_id: page.id, target_id: linker.page.id },
        ])
        .execute();
      await q
        .insertInto("page_links")
        .values({
          page_id: page.id,
          url: "https://example.com/1",
          rel: "issue",
          position: 0,
          created_by: ownerId,
          created_at: now,
        })
        .execute();
      // Read stats (D54): the other user read it, and the linker, on the same day.
      const day = Math.floor(now / DAY);
      await q
        .insertInto("page_readers")
        .values([
          { page_id: page.id, day, user_id: otherId },
          { page_id: linker.page.id, day, user_id: otherId },
        ])
        .execute();
      await q
        .insertInto("page_reads")
        .values([
          { page_id: page.id, day, readers: 1 },
          { page_id: linker.page.id, day, readers: 1 },
        ])
        .execute();
      await q
        .insertInto("page_forks")
        .values([
          {
            page_id: page.id,
            source_page_id: linker.page.id,
            source_version_id: linker.version.id,
            created_by: ownerId,
            created_at: now,
          },
          {
            page_id: fork.page.id,
            source_page_id: page.id,
            source_version_id: version.id,
            created_by: otherId,
            created_at: now,
          },
        ])
        .execute();
      const proposal = (over: {
        fork_page_id: string;
        target_page_id: string;
        head_version_id: string;
        proposed_by: string;
        accepted?: { by: string; result: string };
      }) => ({
        id: newId("merge_proposal"),
        fork_page_id: over.fork_page_id,
        target_page_id: over.target_page_id,
        head_version_id: over.head_version_id,
        state: over.accepted ? ("accepted" as const) : ("open" as const),
        note: null,
        proposed_by: over.proposed_by,
        token_id: null,
        closed_by: over.accepted?.by ?? null,
        closed_note: null,
        closed_at: over.accepted ? now : null,
        result_version_id: over.accepted?.result ?? null,
        created_at: now,
        updated_at: now,
      });
      await q
        .insertInto("merge_proposals")
        .values([
          // The page proposed its v1 to the linker, which took it (as its v1, for the test).
          proposal({
            fork_page_id: page.id,
            target_page_id: linker.page.id,
            head_version_id: version.id,
            proposed_by: ownerId,
            accepted: { by: ownerId, result: linker.version.id },
          }),
          // Its own fork proposes back to it.
          proposal({
            fork_page_id: fork.page.id,
            target_page_id: page.id,
            head_version_id: fork.version.id,
            proposed_by: otherId,
          }),
        ])
        .execute();
    },
    clock,
  );
  return { page, version, linker: linker.page, fork: fork.page };
}

export async function personalSpace(db: Db, userId: string): Promise<string | undefined> {
  const row = await db.kysely
    .selectFrom("spaces")
    .select("id")
    .where("owner_id", "=", userId)
    .where("kind", "=", "personal")
    .executeTakeFirst();
  return row?.id;
}

/** Every row that names the page, by table. */
export async function rowsOf(db: Db, pageId: string, versionId: string) {
  return {
    pages: await count(db, "pages", "id", pageId),
    versions: await count(db, "versions", "page_id", pageId),
    renditions: await count(db, "renditions", "version_id", versionId),
    assets: await count(db, "assets", "page_id", pageId),
    version_assets: await count(db, "version_assets", "version_id", versionId),
    comments: await count(db, "comments", "page_id", pageId),
    handoffs: await count(db, "handoffs", "page_id", pageId),
    agent_requests: await count(db, "agent_requests", "page_id", pageId),
    grants: await count(db, "grants", "page_id", pageId),
    share_links: await count(db, "share_links", "page_id", pageId),
    access_requests: await count(db, "access_requests", "page_id", pageId),
    subscriptions: await count(db, "subscriptions", "page_id", pageId),
    folder_items: await count(db, "folder_items", "page_id", pageId),
    page_aliases: await count(db, "page_aliases", "page_id", pageId),
    search_pages: await count(db, "search_pages", "page_id", pageId),
    search_chunks: await count(db, "search_chunks", "page_id", pageId),
    page_vectors: await count(db, "page_vectors", "page_id", pageId),
    page_refs_from: await count(db, "page_refs", "page_id", pageId),
    page_refs_to: await count(db, "page_refs", "target_id", pageId),
    page_links: await count(db, "page_links", "page_id", pageId),
    page_readers: await count(db, "page_readers", "page_id", pageId),
    page_reads: await count(db, "page_reads", "page_id", pageId),
    page_forks: await count(db, "page_forks", "page_id", pageId),
    page_forks_as_source: await count(db, "page_forks", "source_page_id", pageId),
    merge_proposals_from: await count(db, "merge_proposals", "fork_page_id", pageId),
    merge_proposals_to: await count(db, "merge_proposals", "target_page_id", pageId),
  };
}

export async function softDelete(db: Db, clock: TestClock, pageId: string) {
  return transaction(
    db,
    async (ctx) => {
      const page = await ctx.q
        .selectFrom("pages")
        .selectAll()
        .where("id", "=", pageId)
        .executeTakeFirstOrThrow();
      return softDeletePage(ctx, page);
    },
    clock,
  );
}

export async function blobCount(db: Db): Promise<number> {
  const r = await db.kysely
    .selectFrom("blobs")
    .select((eb) => eb.fn.countAll<number | string>().as("n"))
    .executeTakeFirstOrThrow();
  return Number(r.n);
}

export async function insertKey(db: Db, clock: TestClock, actorId: string) {
  const key = uniq("k");
  const now = clock.now();
  await db.kysely
    .insertInto("idempotency_keys")
    .values({
      actor_id: actorId,
      key,
      method: "POST",
      route: "/pages",
      request_sha256: "x",
      status: 201,
      response: "{}",
      created_at: now,
      expires_at: now + 7 * DAY,
    })
    .execute();
  return key;
}

export const keyExists = async (db: Db, key: string) =>
  (await count(db, "idempotency_keys", "key", key)) > 0;
