/**
 * `awiki reads <page>` (D54, #192): how many people read a page in the last
 * 7 and 30 finished UTC days, as `GET /pages/:id/reads` gives them. The
 * answer names nobody and carries no text written by others, so nothing is
 * wrapped as untrusted.
 */
import { type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, emit, type Output } from "../context.js";
import { resolvePage } from "../target.js";

export const READS_FLAGS = {} as const;

type Window = { readers: number; reads: number } | { readers: null; reads: null };

export interface PageReads {
  page: string;
  through: string;
  last_7_days: Window;
  last_30_days: Window;
}

/** `5+ readers, 10+ reads` (counts are rounded down to a multiple of 5), or why there's no number. */
export function windowText(w: Window): string {
  if (w.readers === null) return "not shown (fewer than 6 people read it)";
  return `${w.readers}+ readers, ${w.reads}+ reads`;
}

export async function reads(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  const { body } = await t.client.request<PageReads>("GET", `/pages/${t.page}/reads`);
  const human = [
    `${body.page}  UTC days up to ${body.through}`,
    `last 7 days:   ${windowText(body.last_7_days)}`,
    `last 30 days:  ${windowText(body.last_30_days)}`,
  ].join("\n");
  return emit(ctx, body, human);
}
