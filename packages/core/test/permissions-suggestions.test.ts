import { describe, expect, it } from "vitest";
import {
  type Actor,
  type CommentsMode,
  canComment,
  canEdit,
  canRead,
  commentDenial,
  editDenial,
  hasScope,
  readDenial,
} from "../src/permissions.js";
import {
  canDecideSuggestion,
  canSuggest,
  canViewSuggestion,
  canWithdrawSuggestion,
  suggestDenial,
  suggestionDecideDenial,
  suggestionViewDenial,
  suggestionWithdrawDenial,
} from "../src/permissions-suggestions.js";
import {
  ACTORS,
  anonymous,
  labelledPages,
  ME,
  OTHER,
  page,
  session,
  token,
} from "./permissions-forks-fixtures.js";

// Who may suggest, see, decide and withdraw a suggested edit (§12.12, D56).
// The predicates are built from permissions.ts only: the sweep proves they are
// exactly those predicates, the table pins the answers people will see.

const P = "pg_page000000000";
const SP = "sp_space00000000";
const MODES: CommentsMode[] = ["on", "readonly", "off"];

const readable = page(P, SP, "grant_read");
const editable = page(P, SP, "grant_edit");
const owned = page(P, SP, "owner");
const hidden = page(P, SP, "none");
const internal = page(P, SP, "none", "internal");
const internalLinkEdit = page(P, SP, "none", "internal", false, true);
const publicPage = page(P, SP, "none", "public");
const locked = page(P, SP, "none", "password");
const deletedOwned = page(P, SP, "owner", "private", true);

describe("suggestDenial: the same as starting a thread", () => {
  const cases: [string, Actor, typeof readable, CommentsMode, unknown][] = [
    ["a reader", session(), readable, "on", null],
    ["a visitor with a read grant", session("visitor"), readable, "on", null],
    ["a member on an internal page", session(), internal, "on", null],
    ["a token with read and comment (no write)", token(["read", "comment"]), readable, "on", null],
    [
      "a token without comment",
      token(["read", "write"]),
      editable,
      "on",
      { code: "forbidden", need: "comment", reason: "scope" },
    ],
    [
      "anonymous on a public page",
      anonymous,
      publicPage,
      "on",
      { code: "forbidden", need: "comment" },
    ],
    [
      "comments read-only",
      session(),
      owned,
      "readonly",
      { code: "forbidden", need: "comment", reason: "comments_off" },
    ],
    [
      "comments off",
      session(),
      owned,
      "off",
      { code: "forbidden", need: "comment", reason: "comments_off" },
    ],
    ["a page they can't read", session(), hidden, "on", { code: "not_found" }],
    [
      "a locked password page",
      session(),
      locked,
      "on",
      { code: "forbidden", need: "read", reason: "password_required" },
    ],
    ["the owner of a deleted page", session(), deletedOwned, "on", { code: "gone" }],
    [
      "a token for another space",
      token(["read", "comment"], "sp_other00000000"),
      readable,
      "on",
      { code: "not_found" },
    ],
  ];
  it.each(cases)("%s", (_name, actor, p, mode, want) => {
    expect(suggestDenial(actor, p, mode)).toEqual(want);
  });
});

describe("suggestionViewDenial: whoever can read the page, as for its thread", () => {
  it.each([
    ["a reader", session(), readable, null],
    ["a member on an internal page", session(), internal, null],
    ["anonymous on a public page", anonymous, publicPage, null],
    ["a page they can't read", session(), hidden, { code: "not_found" }],
    ["the owner of a deleted page", session(), deletedOwned, { code: "gone" }],
    [
      "a token without read",
      token(["comment"]),
      readable,
      { code: "forbidden", need: "read", reason: "scope" },
    ],
  ] as const)("%s", (_name, actor, p, want) => {
    expect(suggestionViewDenial(actor, p)).toEqual(want);
  });
});

describe("suggestionDecideDenial: editors, with write", () => {
  it.each([
    ["an editor by grant", session(), editable, null],
    ["the owner", session(), owned, null],
    ["a member on an internal link_edit page", session(), internalLinkEdit, null],
    ["a deployment admin on someone's private page", session("admin"), hidden, null],
    ["a reader", session(), readable, { code: "forbidden", need: "edit" }],
    [
      "a visitor on a link_edit page they can't read",
      session("visitor"),
      internalLinkEdit,
      { code: "not_found" },
    ],
    [
      "an editor's token with comment but not write",
      token(["read", "comment"]),
      editable,
      { code: "forbidden", need: "write", reason: "scope" },
    ],
    [
      "an admin's token without the admin scope",
      { ...token(["read", "write"]), role: "admin" } as Actor,
      hidden,
      { code: "not_found" },
    ],
    ["anonymous on a public page", anonymous, publicPage, { code: "forbidden", need: "edit" }],
    ["the owner of a deleted page", session(), deletedOwned, { code: "gone" }],
  ] as const)("%s", (_name, actor, p, want) => {
    expect(suggestionDecideDenial(actor, p)).toEqual(want);
  });
});

describe("suggestionWithdrawDenial: its author, while they can read", () => {
  it.each([
    ["the author, a reader", session(), readable, ME, null],
    ["the author's token with comment", token(["read", "comment"]), readable, ME, null],
    [
      "the author's token without comment",
      token(["read", "write"]),
      readable,
      ME,
      { code: "forbidden", need: "comment", reason: "scope" },
    ],
    [
      "the page's owner, not the author",
      session(),
      owned,
      OTHER,
      { code: "forbidden", need: "author" },
    ],
    [
      "a deployment admin, not the author",
      session("admin"),
      hidden,
      OTHER,
      { code: "forbidden", need: "author" },
    ],
    [
      "anonymous on a public page",
      anonymous,
      publicPage,
      OTHER,
      { code: "forbidden", need: "author" },
    ],
    ["the author after losing access", session(), hidden, ME, { code: "not_found" }],
    ["the author on a deleted page they own", session(), deletedOwned, ME, { code: "gone" }],
  ] as const)("%s", (_name, actor, p, author, want) => {
    expect(suggestionWithdrawDenial(actor, p, author)).toEqual(want);
  });

  it("doesn't depend on display.comments: taking a suggestion back is always allowed", () => {
    // The predicate takes no comments mode; withdrawing with comments off is the same answer.
    expect(suggestionWithdrawDenial.length).toBe(3);
    expect(canWithdrawSuggestion(session(), readable, ME)).toBe(true);
    expect(canSuggest(session(), readable, "off")).toBe(false);
  });
});

describe("every actor × page × comments mode (sweep)", () => {
  const all = labelledPages(P, SP).map((l) => l.page);
  const actors: Actor[] = [
    ...ACTORS,
    token(["read", "comment"]),
    token(["comment"]),
    { ...token(["read", "write", "admin"]), role: "admin" },
  ];

  it("adds no rule of its own: each predicate is the one it is built from", () => {
    for (const a of actors)
      for (const p of all) {
        for (const m of MODES) expect(suggestDenial(a, p, m)).toEqual(commentDenial(a, p, m));
        expect(suggestionViewDenial(a, p)).toEqual(readDenial(a, p));
        expect(suggestionDecideDenial(a, p)).toEqual(editDenial(a, p));
      }
  });

  it("never lets anyone past what they could read, comment or edit anyway", () => {
    for (const a of actors)
      for (const p of all) {
        for (const m of MODES)
          if (canSuggest(a, p, m)) {
            expect(canComment(a, p, m)).toBe(true);
            expect(hasScope(a, "comment")).toBe(true);
          }
        if (canViewSuggestion(a, p)) expect(canRead(a, p)).toBe(true);
        if (canDecideSuggestion(a, p)) {
          expect(canEdit(a, p)).toBe(true);
          expect(hasScope(a, "write")).toBe(true);
        }
        for (const author of [ME, OTHER]) {
          const w = suggestionWithdrawDenial(a, p, author);
          if (w === null) {
            expect(canRead(a, p)).toBe(true);
            expect(a.kind === "user" && a.userId === author).toBe(true);
            expect(hasScope(a, "comment")).toBe(true);
          } else if (readDenial(a, p)) {
            // Can't read: the same answer as for the page, never a hint about the suggestion.
            expect(w).toEqual(readDenial(a, p));
          }
        }
      }
  });

  it("refuses a deleted page to everyone, and answers it as a read would", () => {
    for (const a of actors)
      for (const p of all.filter((x) => x.deleted)) {
        for (const m of MODES) expect(canSuggest(a, p, m)).toBe(false);
        expect(canViewSuggestion(a, p)).toBe(false);
        expect(canDecideSuggestion(a, p)).toBe(false);
        expect(canWithdrawSuggestion(a, p, ME)).toBe(false);
        expect(suggestionWithdrawDenial(a, p, ME)).toEqual(readDenial(a, p));
      }
  });
});
