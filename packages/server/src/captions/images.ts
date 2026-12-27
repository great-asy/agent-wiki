import { ASSET_PATH, isId } from "@awiki/core";
import { marked } from "marked";

/** Parse the rendition, including reference images, without treating code examples as images. */
export function missingAltImages(markdown: string): string[] {
  const empty = new Set<string>();
  const described = new Set<string>();
  marked.walkTokens(marked.lexer(markdown), (token) => {
    if (token.type !== "image" || !token.href.startsWith(ASSET_PATH)) return;
    const id = token.href.slice(ASSET_PATH.length);
    if (isId("asset", id)) (token.text.trim() ? described : empty).add(id);
  });
  return [...empty].filter((id) => !described.has(id));
}
