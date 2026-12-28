/**
 * What putting a replacement at a span does to the rest of the page, and which
 * spans an editor may confirm as a new target (D56, §11.8, #218, #220). Pure
 * and shared, like `suggestion-locate.ts`: the server runs these on create and
 * on accept, the reader to warn before sending, the CLI to explain a refusal.
 *
 * - `appliedRefusal`: the replacement may change only what is inside the
 *   span. The body is read before and after (`sourceText`); outside the span
 *   every text unit (with its source range and block), every inline element
 *   and every atom must be the same, shifted by the change in length. So an
 *   unpaired `**`, backtick or `](url)` that pairs with markup around the span,
 *   a `<` that makes a tag with the letters after it, or a `&am` + `p;` that
 *   makes an entity, is refused, whatever the replacement looks like alone.
 * - `confirmTarget`: a span on the live version where an editor puts the
 *   replacement instead of merging (#220). Its text must be the quote; only
 *   when the quote is gone from the live version (`changed` with a `region`,
 *   or `missing`) may it be other text, which is then recorded and shown.
 */
import type { Span } from "./find-text.js";
import type { PageKind } from "./rendition/types.js";
import {
  normalizedQuote,
  type Quote,
  sourceText,
  spanRefusal,
  suggestionTarget,
} from "./suggestion-locate.js";
import type { SourceText } from "./suggestion-text.js";
import { type SuggestableKind, suggestedBody } from "./suggestions.js";

/**
 * Accept or create: `400 invalid_argument`, `field: "replacement"`, on
 * create; `409 conflict` on accept, when the live text around the span makes
 * the same replacement change markup outside it (D56).
 */
export type AppliedRefusal = "replacement_changes_markup";

/**
 * A `<` that, with the character after it, starts a tag, a comment, a
 * declaration or an autolink (CommonMark), as `MD_TAG` in `suggestions.ts`.
 */
const TAG_START = /<[A-Za-z/!?]/;

/**
 * Why `replacement` can't be put at `span` of `body`, or null: whether, once
 * applied, anything outside the span reads differently (see above). Also run
 * on accept, on the live body at the span the replacement goes to (the
 * unchanged target, or the one an editor confirmed). Throws on a bad span,
 * as `suggestedBody`.
 */
export function appliedRefusal(
  kind: SuggestableKind,
  body: string,
  span: Span,
  replacement: string,
): AppliedRefusal | null {
  const after = suggestedBody(kind, body, span, replacement);
  const len = after.length - body.length + (span.end - span.start);
  // Markdown shows `<x` as raw HTML whether or not a parser here pairs it: no
  // new `<` + letter pair across or inside the span (its two neighbours included).
  if (
    kind === "md" &&
    TAG_START.test(after.slice(Math.max(0, span.start - 1), span.start + len + 1))
  )
    return "replacement_changes_markup";
  const was = outside(sourceText(kind, body), span, len - (span.end - span.start));
  const now = outside(sourceText(kind, after), { start: span.start, end: span.start + len }, 0);
  return was !== null && now !== null && was === now ? null : "replacement_changes_markup";
}

/**
 * Everything of `t` outside `s`, as one comparable string: text units (with
 * their source ranges and blocks, renumbered in order of appearance), inline
 * elements and atoms; positions after `s` moved by `delta`. Null when an
 * element or unit is cut by `s` (never for a span `spanRefusal` accepts).
 */
function outside(t: SourceText, s: Span, delta: number): string | null {
  const at = (p: number) => (p <= s.start ? p : p >= s.end ? p + delta : Number.NaN);
  const parts: string[] = [];
  const blocks = new Map<number, number>();
  for (let u = 0; u < t.from.length; u++) {
    const from = t.from[u] as number;
    const to = t.to[u] as number;
    if (from === to) continue; // a separator between blocks: the block ids carry it
    if (to > s.start && from < s.end) {
      if (from < s.start || to > s.end) return null;
      continue;
    }
    const b = t.block[u] as number;
    if (!blocks.has(b)) blocks.set(b, blocks.size);
    parts.push(`u${at(from)}-${at(to)}:${blocks.get(b)}:${t.text[u]}`);
  }
  const els: string[] = [];
  for (const el of t.inline) {
    if (el.start >= s.start && el.end <= s.end) continue;
    const e = [el.start, el.end, el.inner.start, el.inner.end].map(at);
    if (e.some(Number.isNaN)) return null;
    els.push(`i${e.join(",")}`);
  }
  for (const a of t.atoms) {
    if (a.start >= s.start && a.end <= s.end) continue;
    const e = [a.start, a.end].map(at);
    if (e.some(Number.isNaN)) return null;
    els.push(`a${e.join(",")}`);
  }
  return `${parts.join("|")}#${els.sort().join("|")}`;
}

/** `400 invalid_argument`, `field: "target"`: the span's text isn't the quote, where it must be. */
export type TargetRefusal = "quote_crosses_markup" | "target_text_differs";

export type ConfirmedTarget =
  /** `replaced`: the live source the replacement takes the place of, when it isn't the quote. */
  { span: Span; replaced: string | null } | { refusal: TargetRefusal };

/**
 * Whether an editor may put the replacement at `target` on the live version
 * (#218 "change only the approved range", #220). The span must pass
 * `spanRefusal`, and its text, normalized as quotes are (whitespace collapsed,
 * trimmed; for Markdown its source or its rendered text), must be the quote's
 * `exact`. Other text is allowed only where the quote is gone from the live
 * version: `suggestionTarget` is `changed` with a `region` (then the span must
 * lie in that region) or `missing`. Then `replaced` is the live source the
 * span covers, stored with the target and shown with the decision.
 */
export function confirmTarget(input: {
  originalKind: PageKind;
  original: string;
  span: Span;
  liveKind: PageKind;
  live: string;
  quote: Quote;
  target: Span;
}): ConfirmedTarget {
  const { live, target } = input;
  if (
    !Number.isInteger(target.start) ||
    !Number.isInteger(target.end) ||
    target.start < 0 ||
    target.end > live.length
  )
    return { refusal: "quote_crosses_markup" };
  const t = sourceText(input.liveKind, live);
  if (spanRefusal(t, target)) return { refusal: "quote_crosses_markup" };
  const want = normalizedQuote(input.quote.exact);
  const raw = live.slice(target.start, target.end);
  let shown = "";
  for (let u = 0; u < t.from.length; u++)
    if ((t.from[u] as number) >= target.start && (t.to[u] as number) <= target.end)
      shown += t.text[u];
  if ((input.liveKind === "md" && normalizedQuote(raw) === want) || normalizedQuote(shown) === want)
    return { span: target, replaced: null };
  const now = suggestionTarget(input);
  const inRegion =
    now.status === "changed" &&
    now.region !== null &&
    target.start >= now.region.start &&
    target.end <= now.region.end;
  if (inRegion || now.status === "missing") return { span: target, replaced: raw };
  return { refusal: "target_text_differs" };
}
