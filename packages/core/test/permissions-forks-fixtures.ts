import type {
  Actor,
  GrantScope,
  PageAccess,
  SpaceAccess,
  TokenScope,
  Visibility,
} from "../src/permissions.js";

// Actors and pages for the fork and merge-proposal predicate tests (§12.11,
// D55): permissions-forks.test.ts (the matrix) and
// permissions-forks-sweep.test.ts (every combination).

export const ME = "usr_me0000000000";
export const OTHER = "usr_other0000000";
export const SOURCE = "pg_source0000000";
export const FORK = "pg_fork000000000";
export const SPACE_S = "sp_srcspace00000";
export const SPACE_F = "sp_frkspace00000";

export type Relation = "none" | "grant_read" | "grant_edit" | "space_editor" | "owner";

export function page(
  id: string,
  spaceId: string,
  rel: Relation,
  visibility: Visibility = "private",
  deleted = false,
  linkEdit = false,
): PageAccess {
  const grant: GrantScope | null =
    rel === "grant_read" ? "read" : rel === "grant_edit" ? "edit" : null;
  return {
    id,
    spaceId,
    ownerId: rel === "owner" ? ME : OTHER,
    visibility,
    linkEdit,
    deleted,
    spaceRole: rel === "space_editor" ? "editor" : null,
    grant,
  };
}

export const session = (
  role: "admin" | "member" | "visitor" = "member",
  unlocked: readonly string[] = [],
): Actor => ({
  kind: "user",
  userId: ME,
  role,
  token: null,
  unlocked,
});
export const token = (scopes: TokenScope[], spaceId: string | null = null): Actor => ({
  kind: "user",
  userId: ME,
  role: "member",
  token: { id: "tk_token00000000", scopes, spaceId },
  unlocked: [],
});
export const anonymous: Actor = { kind: "anonymous", unlocked: [] };

export const mySpace: SpaceAccess = { id: SPACE_F, kind: "personal", ownerId: ME, role: null };
export const othersSpace: SpaceAccess = {
  id: SPACE_F,
  kind: "personal",
  ownerId: OTHER,
  role: null,
};

export const ACTORS: Actor[] = [
  anonymous,
  session("member"),
  session("visitor"),
  session("admin"),
  token(["read"]),
  token(["read", "write"]),
  token(["read", "share"]),
  token(["read", "write", "share", "comment"]),
  token(["read", "write", "share"], SPACE_S),
  token(["read", "write", "share"], SPACE_F),
  // Typed both pages' passwords.
  session("member", [SOURCE, FORK]),
  session("visitor", [SOURCE, FORK]),
];
const RELATIONS: Relation[] = ["none", "grant_read", "grant_edit", "space_editor", "owner"];
const VISIBILITY: Visibility[] = ["private", "password", "internal", "public"];

export interface LabelledPage {
  rel: Relation;
  visibility: Visibility;
  page: PageAccess;
}

/** Every relation × visibility × deleted × link_edit, with how each was made. */
export function labelledPages(id: string, spaceId: string): LabelledPage[] {
  const out: LabelledPage[] = [];
  for (const rel of RELATIONS)
    for (const v of VISIBILITY)
      for (const deleted of [false, true])
        for (const linkEdit of [false, true])
          out.push({ rel, visibility: v, page: page(id, spaceId, rel, v, deleted, linkEdit) });
  return out;
}

/** Every relation × visibility × deleted × link_edit. */
export function pages(id: string, spaceId: string): PageAccess[] {
  return labelledPages(id, spaceId).map((p) => p.page);
}
