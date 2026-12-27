/**
 * `awiki reads <page>` (D54, #192): how many people read a page in the last
 * 7 and 30 finished UTC days, as `GET /pages/:id/reads` gives them. The
 * answer names nobody and carries no text written by others, so nothing is
 * wrapped as untrusted. The words are core's `readsSummary`, the same as the
 * reader's ⋯ menu.
 */
import { type ReadCounts, readsSummary } from "@awiki/core";
import { type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, emit, type Output } from "../context.js";
import { resolvePage } from "../target.js";

export const READS_FLAGS = {} as const;

export interface PageReads extends ReadCounts {
  page: string;
}

/** The human output: the span, one line per window, and the note when one is not shown. */
export function readsText(body: PageReads): string {
  const s = readsSummary(body);
  return [
    `${body.page}  ${s.span}`,
    ...s.windows.map((w) => `${`${w.label}:`.padEnd(14)} ${w.text}`),
    ...(s.note ? [s.note] : []),
  ].join("\n");
}

export async function reads(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  const { body } = await t.client.request<PageReads>("GET", `/pages/${t.page}/reads`);
  return emit(ctx, body, readsText(body));
}
