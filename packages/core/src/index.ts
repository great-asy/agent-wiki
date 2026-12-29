/** Version of the agent-wiki packages. Kept in sync across packages at release time. */
export const VERSION = "0.1.0";

/** Prefix of every HTTP API route. */
export const API_PREFIX = "/api/v1";

/** Port the server listens on when none is configured. */
export const DEFAULT_PORT = 7420;

export * from "./anchors.js";
export * from "./app-manifest.js";
export * from "./assets.js";
export * from "./chunks.js";
export * from "./diagrams.js";
export * from "./diff/index.js";
export * from "./errors.js";
export * from "./find-text.js";
export * from "./forks.js";
export * from "./handoffs.js";
export * from "./ids.js";
export * from "./kb.js";
export * from "./kb-sections.js";
// Bilingual pages (D57): the reference implementation of the contract. Nothing
// in the server, reader or CLI calls these until #222 (publish and read) and
// #224 (stale translations); they are exported now so those land on one shared
// implementation. `lang-tags.ts` is used by `anchors.ts` already.
export * from "./lang-tags.js";
export * from "./page-links.js";
export * from "./page-text.js";
export * from "./permissions.js";
export * from "./permissions-forks.js";
export * from "./permissions-sql.js";
export * from "./reads.js";
export * from "./rendition/index.js";
export * from "./search-terms.js";
export * from "./selector.js";
export * from "./translation-align.js";
export * from "./translation-compose.js";
export * from "./translation-segments.js";
export * from "./translation-writes.js";
export * from "./translations.js";
export * from "./untrusted.js";
export * from "./webhooks.js";
