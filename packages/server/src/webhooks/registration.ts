import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { type Actor, AwikiError, hasScope, isModerator, tokenSpace } from "@awiki/core";
import { isPublicAddress } from "../browser/public-fetch.js";
import type { SpacesTable } from "../db/schema.js";
import { spaceAccessFor } from "../routes/folders.js";
import { canManageSpace } from "../routes/spaces.js";
import type { Ctx } from "../store/context.js";

/** Check the live actor and live scope on both management and delivery (D53). */
export async function canAdministerWebhook(ctx: Ctx, actor: Actor, space: SpacesTable | null) {
  if (actor.kind !== "user" || !hasScope(actor, "read") || !hasScope(actor, "write")) return false;
  const restricted = tokenSpace(actor);
  if (restricted !== null && restricted !== space?.id) return false;
  if (!space) return isModerator(actor);
  return canManageSpace(actor, await spaceAccessFor(ctx, actor, space));
}

const localSuffixes = new Set([
  "arpa",
  "corp",
  "example",
  "home",
  "internal",
  "intranet",
  "invalid",
  "lan",
  "local",
  "localdomain",
  "localhost",
  "onion",
  "test",
]);
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Validates the registration without resolving a hostname. Delivery must check
 * every address used to connect. Diagnostics must never include the receiver URL. */
export function webhookDestination(raw: unknown): URL {
  const invalid = () =>
    new AwikiError(
      "invalid_argument",
      "A webhook needs a public HTTPS destination without credentials or a fragment.",
      {
        hint: "Use a public receiver such as https://hooks.example.org/events.",
        details: { field: "url" },
      },
    );
  if (
    typeof raw !== "string" ||
    raw.length > 2048 ||
    !raw.startsWith("https://") ||
    /[\s\\#]/u.test(raw) ||
    !/^https:\/\/[^/?#@]+(?:[/?]|$)/.test(raw)
  )
    throw invalid();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid();
  }
  if (url.username || url.password || url.hash) throw invalid();
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIP(host)) {
    if (!isPublicAddress(host)) throw invalid();
  } else {
    const labels = host.split(".");
    if (
      host.length > 253 ||
      labels.length < 2 ||
      !labels.every((l) => label.test(l)) ||
      localSuffixes.has(labels.at(-1) ?? "")
    )
      throw invalid();
  }
  return url;
}

/** The returned UTF-8 string is the receiver's signing key. It is never persisted. */
export function webhookSecret(passKey: Uint8Array, webhookId: string): string {
  return createHmac("sha256", passKey)
    .update("awiki-webhook-signing-key\0")
    .update(webhookId)
    .digest("base64url");
}
