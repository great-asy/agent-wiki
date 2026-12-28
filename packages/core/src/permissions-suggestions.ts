/**
 * Who may suggest an edit, see one, discuss it, decide it and withdraw it
 * (design §12.12, D56).
 *
 * These are built only from the predicates of `permissions.ts` (`readDenial`,
 * `editDenial`, `commentDenial`); they add no rule of their own about pages
 * (AGENTS.md hard rule 6). A suggestion is a comment thread with a proposed
 * replacement, so it is seen by exactly those who can read the page, and is
 * discussed by replying, which is `commentDenial` unchanged. Nothing here, and
 * nothing that follows from it, gives anyone access: accepting writes a
 * version of the page as the person who accepts.
 */
import {
  type Actor,
  type CommentsMode,
  commentDenial,
  type Denial,
  editDenial,
  hasScope,
  type PageAccess,
  readDenial,
} from "./permissions.js";

/**
 * Why `actor` may not suggest an edit on `page`, or null: the same as starting
 * a thread (`commentDenial`: read access, a signed-in user, the page's
 * `display.comments` = `on`, and for tokens the `comment` scope). A suggestion
 * changes nothing until an editor accepts it, so it needs neither edit access
 * nor `write`. Which kinds and anchors can be suggested on is
 * `isSuggestableKind` and `suggestionQuote` in `suggestions.ts`.
 */
export function suggestDenial(
  actor: Actor,
  page: PageAccess,
  comments: CommentsMode,
): Denial | null {
  return commentDenial(actor, page, comments);
}

/**
 * Why `actor` may not see a suggestion on `page` (its quote, replacement,
 * state, comparison, events and notifications), or null: `canRead`, exactly as
 * for its thread. Unreadable is `not_found`, the same as an unknown id; a
 * deleted page is `gone` to its managers (§12.9).
 */
export function suggestionViewDenial(actor: Actor, page: PageAccess): Denial | null {
  return readDenial(actor, page);
}

/**
 * Why `actor` may not accept or decline a suggestion on `page`, or null:
 * `canEdit`, as publishing a version does (tokens need `write`). Accepting is
 * a publish; declining decides what the page's text should be, which is the
 * editors' call. A reader is told `forbidden` with `need: "edit"`.
 */
export function suggestionDecideDenial(actor: Actor, page: PageAccess): Denial | null {
  return editDenial(actor, page);
}

/**
 * Why `actor` may not withdraw a suggestion on `page` made by `authorId`, or
 * null: only its author, while they can still read the page (as for editing
 * their own comment), with the `comment` scope for tokens. The page's
 * `display.comments` doesn't matter: taking a suggestion back is always
 * allowed. Others who can read the page are told `forbidden` with `need:
 * "author"`; editors decline instead, managers may delete the thread.
 */
export function suggestionWithdrawDenial(
  actor: Actor,
  page: PageAccess,
  authorId: string,
): Denial | null {
  const read = readDenial(actor, page);
  if (read) return read;
  if (actor.kind === "anonymous" || actor.userId !== authorId)
    return { code: "forbidden", need: "author" };
  if (!hasScope(actor, "comment")) return { code: "forbidden", need: "comment", reason: "scope" };
  return null;
}

export function canSuggest(actor: Actor, page: PageAccess, comments: CommentsMode): boolean {
  return suggestDenial(actor, page, comments) === null;
}

export function canViewSuggestion(actor: Actor, page: PageAccess): boolean {
  return suggestionViewDenial(actor, page) === null;
}

export function canDecideSuggestion(actor: Actor, page: PageAccess): boolean {
  return suggestionDecideDenial(actor, page) === null;
}

export function canWithdrawSuggestion(actor: Actor, page: PageAccess, authorId: string): boolean {
  return suggestionWithdrawDenial(actor, page, authorId) === null;
}
