import { AwikiError, isId } from "@awiki/core";
import { type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, clientFor, emit, serverFor } from "../context.js";
import { notSignedIn } from "../credentials.js";

export const WEBHOOK_FLAGS = {
  types: "string",
  space: "string",
  limit: "string",
  cursor: "string",
} as const;
export const WEBHOOK_HELP = `Usage: awiki webhook create <https-url> --types <type,...> [--space <name>]
       awiki webhook ls [--space <name>] [--limit <1-200>] [--cursor <token>]
       awiki webhook rm <webhook-id>

Supply a space you administer. Omit --space for deployment-wide registrations
(deployment admin only). API tokens need read and write; deployment authority
also needs admin. The destination must be public HTTPS without credentials or a fragment.
Use exact event types such as page.created, page.published or comment.created.
Save the creation secret now. Listing shows only receiver origins.

  awiki webhook create https://hooks.example.org/events --types page.published,comment.created --space design --json
  awiki webhook ls --space design --json
  awiki webhook rm wh_7f3k2m9qx0ab --json
`;

export async function webhook(ctx: Ctx, args: ParsedArgs) {
  const [action, value, extra] = args.positionals;
  const space = stringFlag(args, "space"),
    types = stringFlag(args, "types"),
    cursor = stringFlag(args, "cursor"),
    rawLimit = stringFlag(args, "limit");
  const usage = () =>
    new AwikiError("invalid_argument", "Invalid webhook command or options.", {
      hint: "Run awiki webhook --help for commands and options.",
    });
  if (
    extra !== undefined ||
    (types !== undefined && action !== "create") ||
    ((cursor !== undefined || rawLimit !== undefined) && action !== "ls") ||
    (space !== undefined && action === "rm")
  )
    throw usage();
  const { server } = await serverFor(ctx, stringFlag(args, "server"));
  const client = await clientFor(ctx, server);
  if (!client.hasToken) throw notSignedIn(server);
  if (action === "create" && value && types) {
    const result = await client.createWebhook({
      url: value,
      types: types.split(",").map((t) => t.trim()),
      ...(space !== undefined && { space }),
    });
    return emit(
      ctx,
      result.body,
      `Created ${result.body.webhook.id} for ${result.body.webhook.origin}\nSigning secret (shown once): ${result.body.secret}`,
    );
  }
  if (action === "ls" && value === undefined) {
    const limit = rawLimit === undefined ? undefined : Number(rawLimit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200))
      throw usage();
    const { body } = await client.listWebhooks({
      ...(space !== undefined && { space }),
      ...(limit !== undefined && { limit }),
      ...(cursor !== undefined && { cursor }),
    });
    const lines = body.items.map((h) => `${h.id}  ${h.origin}  ${h.types.join(",")}`);
    if (body.next_cursor) lines.push(`Next cursor: ${body.next_cursor}`);
    return emit(ctx, body, lines.join("\n") || "No webhook registrations.");
  }
  if (action === "rm" && value && isId("webhook", value)) {
    await client.deleteWebhook(value);
    return emit(ctx, { id: value, deleted: true }, `Removed ${value}.`);
  }
  throw usage();
}
