/** Errors and small checks the proposal writes share (D55, docs/errors.md). */
import { AwikiError, type Denial, isForkableKind } from "@awiki/core";
import type { MergeProposalsTable, VersionsTable } from "../db/schema.js";
import type { Ctx } from "../store/context.js";
import { getVersion } from "../store/versions.js";
import { proposalNotFound } from "./load.js";

/** A denial from `proposalUpdateDenial`/`proposalDecideDenial`/… as the API's error. */
export function proposalDenialError(id: string, denial: Denial): AwikiError {
  if (denial.code !== "forbidden") return proposalNotFound(id);
  if (denial.reason === "scope") {
    return new AwikiError("forbidden", `This token lacks the \`${denial.need}\` scope.`, {
      hint: `Create a token that includes ${denial.need} (\`awiki token create --scopes …\`), or sign in with \`awiki login <url>\`.`,
      details: { need: denial.need, reason: "scope" },
    });
  }
  return new AwikiError(
    "forbidden",
    denial.need === "edit"
      ? `Only editors of the target page can decide ${id}.`
      : `Only managers of the fork can change ${id}.`,
    {
      hint:
        denial.need === "edit"
          ? "Ask the target page's owner for edit access, or leave the decision to its editors."
          : "Ask the fork's owner to change or withdraw it.",
      details: { need: denial.need },
    },
  );
}

/** `409 stale_head`, naming the proposal's current head. */
export async function staleHead(ctx: Ctx, row: MergeProposalsTable): Promise<AwikiError> {
  const head = await getVersion(ctx, row.head_version_id);
  // `head_version_id` references `versions`, and versions are never deleted alone.
  if (!head) throw new Error(`merge proposal ${row.id} has no head version`);
  return new AwikiError(
    "conflict",
    `${row.id} has a newer head: v${head.number} of the fork, not the one you reviewed.`,
    {
      hint: "Compare the new head, then accept or reject it.",
      next: [`awiki proposal show ${row.id} --compare`],
      details: {
        reason: "stale_head",
        proposal: { id: row.id, state: row.state },
        head: { id: head.id, number: head.number },
      },
    },
  );
}

export function unsupportedKind(kind: string, field = "head"): AwikiError {
  return new AwikiError("invalid_argument", `Versions of kind ${kind} can't be merged.`, {
    hint: "Only html, md and slides versions can be proposed and merged.",
    details: { field, reason: "unsupported_kind", kind },
  });
}

export function assertMergeable(v: VersionsTable, field = "head"): void {
  if (!isForkableKind(v.kind)) throw unsupportedKind(v.kind, field);
}

const bad = (field: string, message: string, reason = "invalid") =>
  new AwikiError("invalid_argument", message, { details: { field, reason } });

/** A string of at most `max` characters, or undefined when absent or null. */
export function optionalText(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || Array.from(value).length > max)
    throw bad(field, `\`${field}\` must be a string of at most ${max} characters.`);
  return value;
}

/** Refuses fields the request schema doesn't have (`additionalProperties: false`). */
export function onlyFields(body: Record<string, unknown>, fields: readonly string[]): void {
  const unknown = Object.keys(body).filter((k) => !fields.includes(k));
  if (unknown.length > 0) {
    throw new AwikiError("invalid_argument", `Unknown field: ${unknown.join(", ")}.`, {
      hint: `Send any of: ${fields.join(", ")}.`,
      details: { field: unknown[0], reason: "unknown" },
    });
  }
}

export function versionIdField(value: unknown, field: string): string {
  if (value === undefined || value === null)
    throw bad(field, `\`${field}\` is required: the version id you reviewed.`, "missing");
  if (typeof value !== "string" || !/^v_[0-9a-hjkmnp-tv-z]{12}$/.test(value))
    throw bad(field, `\`${field}\` must be a version id (v_…).`, "pattern");
  return value;
}
