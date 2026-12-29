/**
 * Language tags and alignment keys of bilingual pages (D57), in one place so
 * that translations, anchors and the server accept and store exactly the same
 * values. No dependencies: `anchors.ts` imports this without pulling in the
 * segmenter.
 */

/**
 * Language tags (D57, to confirm): BCP 47 language, optional script and region,
 * nothing else (`en`, `zh-CN`, `zh-Hans`, `pt-BR`, `es-419`), in canonical case:
 * language lower, script title, region upper. This is what is stored and
 * answered; requests may use any case (`LANG_TAG_INPUT`), and `canonicalLang`
 * turns them into this. The server never detects a language.
 */
export const LANG_TAG = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|[0-9]{3}))?$/;

/** A `LANG_TAG` in any case (`zh-cn`, `ZH-hant-tw`): what requests may send. */
export const LANG_TAG_INPUT = /^[A-Za-z]{2,3}(?:-[A-Za-z]{4})?(?:-(?:[A-Za-z]{2}|[0-9]{3}))?$/;

/** The canonical form of a tag in any case, or null when it isn't one we accept. */
export function canonicalLang(tag: string): string | null {
  if (!LANG_TAG_INPUT.test(tag)) return null;
  const [lang, ...rest] = tag.split("-");
  const out = [(lang as string).toLowerCase()];
  for (const p of rest) {
    out.push(
      /^[A-Za-z]{4}$/.test(p)
        ? (p[0] as string).toUpperCase() + p.slice(1).toLowerCase()
        : p.toUpperCase(),
    );
  }
  const c = out.join("-");
  return LANG_TAG.test(c) ? c : null;
}

/**
 * Alignment keys: `s1`, `s2`, …, never reused within a page's history (D57,
 * "Alignment"). Up to 15 digits, so `next_key` stays a safe JSON integer and a
 * page can't run out of keys: 5,000 new paragraphs a version for 10^11 versions.
 */
export const SEGMENT_KEY = /^s[1-9][0-9]{0,14}$/;
export const MAX_SEGMENT_KEY_NUMBER = 999_999_999_999_999;
