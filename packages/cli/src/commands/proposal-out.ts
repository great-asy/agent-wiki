/** What `awiki proposal …` prints (§10, D55): text people wrote is marked untrusted (hard rule 8). */
import { untrustedField, wrapUntrusted } from "@awiki/core";
import { personOut } from "../marked.js";

export interface Ref {
  id: string;
  number: number;
}

export interface Proposal {
  id: string;
  state: "open" | "accepted" | "rejected" | "withdrawn";
  target: { id: string; address: string };
  fork: { id: string; address: string } | null;
  base: Ref & { on: "target" | "fork" };
  head: Ref & {
    kind: string;
    title: string | null;
    sha256: string | null;
    size: number | null;
    assets: string[] | null;
  };
  proposed_by: { handle: string; display_name?: string };
  note: string | null;
  closed_by: { handle: string; display_name?: string } | null;
  closed_note: string | null;
  closed_at: number | null;
  result: Ref | null;
  created_at: number;
  updated_at: number;
}

export interface Comparison {
  proposal: string;
  mode: string;
  base: Ref & { on: string };
  live: Ref;
  head: Ref;
  status: "unchanged" | "fast_forward" | "clean" | "conflict";
  changes: string;
  conflicts: Record<"base" | "live" | "head", { start: number; lines: string[] }>[];
  title: { merged: string | null; conflict: boolean };
}

/** `--json` for a proposal: everything people wrote is marked. */
export function proposalOut(p: Proposal) {
  const src = `merge proposal ${p.id}`;
  return {
    ...p,
    head: {
      ...p.head,
      title: p.head.title === null ? null : untrustedField(p.head.title, `${src} head title`),
    },
    proposed_by: personOut(p.proposed_by),
    note: p.note === null ? null : untrustedField(p.note, `${src} note`),
    closed_by: p.closed_by ? personOut(p.closed_by) : null,
    closed_note:
      p.closed_note === null ? null : untrustedField(p.closed_note, `${src} closing note`),
  };
}

export function compareOut(c: Comparison) {
  const src = `merge proposal ${c.proposal}`;
  return {
    ...c,
    changes: untrustedField(c.changes, `${src} changes`),
    conflicts: c.conflicts.map((r) =>
      Object.fromEntries(
        (["base", "live", "head"] as const).map((side) => [
          side,
          {
            start: r[side].start,
            lines: untrustedField(r[side].lines.join("\n"), `${src} ${side}`),
          },
        ]),
      ),
    ),
    title: {
      ...c.title,
      merged: c.title.merged === null ? null : untrustedField(c.title.merged, `${src} title`),
    },
  };
}

export function line(p: Proposal): string {
  const who = p.closed_by ? ` by @${p.closed_by.handle}` : "";
  const result = p.result ? ` → v${p.result.number}` : "";
  return `${p.id} ${p.state}${p.state === "open" ? "" : who}${result}: head v${p.head.number} to ${p.target.address} from @${p.proposed_by.handle}`;
}

export function human(p: Proposal): string {
  const src = `merge proposal ${p.id}`;
  return [
    line(p),
    `base v${p.base.number} (${p.base.on === "fork" ? "last accepted head" : "forked version"})`,
    ...(p.fork ? [`fork ${p.fork.address}`] : []),
    ...(p.head.assets?.length
      ? [`head shows ${p.head.assets.length} asset(s): ${p.head.assets.join(", ")}`]
      : []),
    ...(p.head.title !== null ? [wrapUntrusted(p.head.title, `${src} head title`)] : []),
    ...(p.note !== null ? [wrapUntrusted(p.note, `${src} note`)] : []),
    ...(p.closed_note !== null ? [wrapUntrusted(p.closed_note, `${src} closing note`)] : []),
  ].join("\n");
}
