/**
 * Suggested edits: the shared constants and the pure rules of what a
 * suggestion changes (design §11.8, D56). Who may do what is in
 * `permissions-suggestions.ts`; the three-way merge used on accept is `merge3`
 * in `diff/` (D15). The schema is migration 0025, the wire shapes are
 * `api/openapi.yaml`, and `test/contract-suggestions.test.ts` keeps them equal
 * to these.
 *
 * A suggestion is a comment thread whose root quotes one span of one version
 * (the *original version*) and proposes text to put there instead. Finding the
 * quote in the version's stored source is done once, when the suggestion is
 * made, and stored as a span; accepting applies the replacement at that span
 * (`suggestedBody`) and merges the result onto the live version.
 */
import type { Anchor, TextAnchor } from "./anchors.js";
import type { PageKind } from "./rendition/types.js";

/**
 * Kinds whose source a quote can be mapped back to: their body is the text the
 * reader shows (Markdown or HTML). `app` is left out: its body is a manifest of
 * files, and what the reader shows is drawn by the app (D56). Others are `400
 * invalid_argument` with `reason: "unsupported_kind"`, and nothing is created.
 */
export const SUGGESTABLE_KINDS = ["html", "md", "slides"] as const satisfies readonly PageKind[];
export type SuggestableKind = (typeof SUGGESTABLE_KINDS)[number];

export function isSuggestableKind(kind: string): kind is SuggestableKind {
  return (SUGGESTABLE_KINDS as readonly string[]).includes(kind);
}

/**
 * `open` until an editor of the page accepts or declines it, or its author
 * withdraws it (deleting the thread's root withdraws it too). The three closed
 * states are final: a new suggestion is made instead.
 */
export const SUGGESTION_STATES = ["open", "accepted", "declined", "withdrawn"] as const;
export type SuggestionState = (typeof SUGGESTION_STATES)[number];

export type SuggestionAction = "accept" | "decline" | "withdraw";

const CLOSED_BY: Record<SuggestionAction, Exclude<SuggestionState, "open">> = {
  accept: "accepted",
  decline: "declined",
  withdraw: "withdrawn",
};

/**
 * The state an action leaves a suggestion in, or null when it isn't open
 * (`409 conflict`, `reason: "suggestion_state"`). Nothing reopens a suggestion,
 * reopening its thread included.
 */
export function nextSuggestionState(
  state: SuggestionState,
  action: SuggestionAction,
): SuggestionState | null {
  return state === "open" ? CLOSED_BY[action] : null;
}

/**
 * Limits (D18 style): the replacement, and the note of whoever decides. A
 * decline must say why (`decision_note`, at least one non-space character);
 * accept and withdraw may leave the note out (`decisionNoteRefusal`).
 */
export const SUGGESTION_REPLACEMENT_MAX = 2000;
export const SUGGESTION_DECISION_NOTE_MAX = 500;

/**
 * `400 invalid_argument`, `field: "decision_note"`, `reason: "required"`:
 * declining without a reason. "Not blank" is the API's `\S` (a character other
 * than JavaScript whitespace); the 0025 CHECK is a narrower backstop (D56).
 */
export function decisionNoteRefusal(
  action: SuggestionAction,
  note: string | null | undefined,
): "required" | null {
  return action === "decline" && !/\S/.test(note ?? "") ? "required" : null;
}

/**
 * Why a selection can't be suggested on, as the `reason` of `400
 * invalid_argument` (with `field: "anchor"`):
 *
 * - `unsupported_anchor`: not a text quote (a whole-page, element or image
 *   anchor, or a slide without a text quote in it). Comment instead.
 * - `quote_not_in_source`: the quoted text isn't in the original version's
 *   text: drawn by scripts, in a code block or raw HTML, or in a version it
 *   wasn't selected from. Entities are decoded and inline markup is looked
 *   through, so `**p99** latency` and `p99&nbsp;latency` both match "p99
 *   latency".
 * - `quote_ambiguous`: it is there more than once, and its prefix and suffix
 *   don't tell which. Select more text.
 * - `quote_crosses_markup`: the span would cross a block boundary, take in an
 *   image, a line break, a comment, raw HTML or code-block text, or cut an
 *   inline element (part of a link's text and text outside it, or its
 *   address). Select within one paragraph, cell or item, taking an inline
 *   element whole or staying inside it.
 *
 * The rules are `locateQuote` and `spanRefusal` in `suggestion-locate.ts`.
 */
export const SUGGESTION_ANCHOR_REFUSALS = [
  "unsupported_anchor",
  "quote_not_in_source",
  "quote_ambiguous",
  "quote_crosses_markup",
] as const;
export type SuggestionAnchorRefusal = (typeof SUGGESTION_ANCHOR_REFUSALS)[number];

/**
 * Why a replacement is refused, as the `reason` of `400 invalid_argument`
 * (with `field: "replacement"`): `no_changes` when it equals the quote,
 * `multiline_replacement` when it has a line break (a suggestion changes text
 * within one block; structure is edited by publishing), on Markdown pages
 * `html_in_replacement` when it has raw HTML itself (D56), and
 * `replacement_changes_markup` when, put at its span, it changes how anything
 * outside the span reads (`appliedRefusal` in `suggestion-apply.ts`). The
 * first three look at the replacement alone, the last at the result.
 */
export const SUGGESTION_REPLACEMENT_REFUSALS = [
  "no_changes",
  "multiline_replacement",
  "html_in_replacement",
  "replacement_changes_markup",
] as const;
export type SuggestionReplacementRefusal = (typeof SUGGESTION_REPLACEMENT_REFUSALS)[number];

/**
 * Why a target an editor confirms on accept is refused, as the `reason` of
 * `400 invalid_argument` with `field: "target"` (#220): the anchor refusals (a
 * `{ anchor }` target is located by the same rules), and `target_text_differs`
 * when its text isn't the quote while the quote is still on the live version
 * (`confirmTarget` in `suggestion-apply.ts`; #218 "change only the approved
 * range").
 */
export const SUGGESTION_TARGET_REFUSALS = [
  "unsupported_anchor",
  "quote_not_in_source",
  "quote_ambiguous",
  "quote_crosses_markup",
  "target_text_differs",
] as const;

/**
 * New `conflict` reasons of suggestions (`docs/errors.md`): `suggestion_state`
 * (not open any more), `kind_changed` (one of the original and live versions
 * is Markdown and the other HTML, so the replacement can't be put in the live
 * one as it was reviewed) and `replacement_changes_markup` (on accept: at its
 * target on the live version, it would change markup outside the target,
 * `appliedRefusal`). `stale_base` and `merge_conflict` are reused.
 */
export const SUGGESTION_CONFLICT_REASONS = [
  "suggestion_state",
  "kind_changed",
  "replacement_changes_markup",
] as const;

/**
 * The text quote a suggestion is made on: a `text` anchor, or the `text`
 * anchor inside a `slide` anchor (its `index` limits where the quote is looked
 * for to that slide). Anything else is null: `unsupported_anchor`.
 */
export function suggestionQuote(
  anchor: Anchor,
): { quote: TextAnchor; slide: number | null } | null {
  if (anchor.type === "text") return { quote: anchor, slide: null };
  if (anchor.type === "slide" && anchor.anchor?.type === "text")
    return { quote: anchor.anchor, slide: anchor.index };
  return null;
}

/** Line feed, carriage return, line separator, paragraph separator. */
const LINE_BREAKS = new Set([0x0a, 0x0d, 0x2028, 0x2029]);

/**
 * Raw HTML in Markdown: `<` before a letter, `/`, `!` or `?` starts a tag, a
 * comment, a declaration or an autolink (CommonMark). Other `<` (`a < b`,
 * `<5%`) stay text. This looks at the replacement alone; a `<` that makes a
 * tag with the page's text around it is `appliedRefusal`'s.
 */
const MD_TAG = /<[A-Za-z/!?]/;

/**
 * Why `replacement` can't replace `exact` on a page of `kind`, judged on the
 * replacement alone, or null. Length is checked by the schema; what it does
 * where it is put is `appliedRefusal` (both run on create).
 */
export function replacementRefusal(
  kind: SuggestableKind,
  exact: string,
  replacement: string,
): SuggestionReplacementRefusal | null {
  for (let i = 0; i < replacement.length; i++)
    if (LINE_BREAKS.has(replacement.charCodeAt(i))) return "multiline_replacement";
  if (kind === "md" && MD_TAG.test(replacement)) return "html_in_replacement";
  if (replacement === exact) return "no_changes";
  return null;
}

/** Where the quote was found in the original version's body (UTF-16 code units). */
export interface SourceSpan {
  start: number;
  end: number;
}

/**
 * What a suggestion's replacement becomes in the source of a page of `kind`:
 * in Markdown it is inline Markdown, inserted as written (raw HTML in it was
 * refused when it was made, `html_in_replacement`, and so was markup it would
 * make with the text around it, `replacement_changes_markup`); in HTML (and
 * slides) it is text, so `&`, `<` and `>` are escaped. Either way a suggestion never adds an
 * element, an attribute or a script to the page (D56).
 */
export function replacementSource(kind: SuggestableKind, replacement: string): string {
  if (kind === "md") return replacement;
  return replacement.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * The original body with the replacement put at `span`: the "suggested"
 * side of the three-way merge on accept (merge base: the original body; other
 * side: the live version's body). Throws on a span outside the body, which
 * the schema's checks and the immutable version rule out for stored rows.
 */
export function suggestedBody(
  kind: SuggestableKind,
  original: string,
  span: SourceSpan,
  replacement: string,
): string {
  const { start, end } = span;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start)
    throw new RangeError("bad span");
  if (end > original.length) throw new RangeError("span outside the body");
  return original.slice(0, start) + replacementSource(kind, replacement) + original.slice(end);
}
