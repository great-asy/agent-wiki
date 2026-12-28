/** What a notification is (§15.4, D40); worked out in `list.ts`. */
import type { MergeProposalState } from "@awiki/core";
import type { PagesTable } from "../db/schema.js";

export type NotificationKind =
  | "mention"
  | "reply"
  | "comment"
  | "resolved"
  | "handoff"
  | "handoff_result"
  | "published"
  | "shared"
  | "access_request"
  | "merge_proposal"
  | "merge_proposal_result";

export interface Notification {
  id: string;
  kind: NotificationKind;
  createdAt: number;
  page: PagesTable;
  actorId: string;
  thread: string | null;
  comment: string | null;
  excerpt: string | null;
  handoff: string | null;
  version: { id: string; number: number } | null;
  scope: "read" | "edit" | null;
  /** `merge_proposal`, `merge_proposal_result`: the proposal and its state now (D55). */
  proposal: { id: string; state: MergeProposalState } | null;
}

/** Where a page of the list ended: newest first, then by id. */
export interface NotificationCursor {
  t: number;
  i: string;
}
