/**
 * MCP tools for merge proposals (D55): one per `awiki proposal` action, so
 * the tools and the CLI give the same results and errors (§17.3).
 */
import { PROPOSAL_FLAGS } from "../commands/proposal.js";
import type { ToolDef } from "./tools.js";

const ID = { name: "proposal", about: "The proposal's id (mp_…).", required: true };
const PAGE = {
  name: "page",
  about:
    "A page id (pg_…), an awiki://space/slug address, a /p/<id> URL, or the path of a local file published or pulled before.",
  required: true,
};

/** Every `proposal` flag except `keep`, each left out with why. */
function omitAllBut(...keep: (keyof typeof PROPOSAL_FLAGS)[]): Record<string, string> {
  return Object.fromEntries(
    Object.keys(PROPOSAL_FLAGS)
      .filter((f) => !keep.includes(f as keyof typeof PROPOSAL_FLAGS))
      .map((f) => [f, "for another proposal action"]),
  );
}

export const PROPOSAL_TOOLS: ToolDef[] = [
  {
    name: "propose_merge",
    title: "Propose a fork back to its source",
    command: "proposal",
    prefix: ["create"],
    about:
      "Asks the page a fork was made from to take one version of the fork (the live one, or `head`). Its editors see that version only. Keep proposal.id from the result: it is how the user withdraws it later. Ask the user before proposing: it shows their fork's content to the source's editors.",
    positionals: [PAGE],
    omit: omitAllBut("head", "note"),
    annotations: { destructiveHint: false },
  },
  {
    name: "list_proposals",
    title: "List merge proposals",
    command: "proposal",
    prefix: ["ls"],
    about: "Proposals to a page the user edits (`as: target`), or from their fork (`as: fork`).",
    positionals: [PAGE],
    omit: omitAllBut("as", "state", "limit", "cursor"),
    annotations: { readOnlyHint: true },
  },
  {
    name: "show_proposal",
    title: "Show and compare a merge proposal",
    command: "proposal",
    prefix: ["show"],
    about:
      "With `compare`, the diff of what the head changes and how it merges into the target now; accept with the head and live version it names.",
    positionals: [ID],
    omit: omitAllBut("compare", "rendered"),
    annotations: { readOnlyHint: true },
  },
  {
    name: "pull_proposal",
    title: "Get a proposal's head or merge",
    command: "proposal",
    prefix: ["pull"],
    about:
      "The head's body, or with `merged` the merge with conflict markers: one <<<<<<< target / ||||||| base / ======= / >>>>>>> proposal block per region of show_proposal's comparison.conflicts, in order. To resolve, keep the lines wanted in each block, delete the marker lines, then accept_proposal with `file`. Pulling changes nothing: to cancel, don't accept (delete the file). Use absolute paths.",
    positionals: [ID],
    omit: omitAllBut("merged", "out", "assets"),
    annotations: { destructiveHint: false },
  },
  {
    name: "update_proposal",
    title: "Move a proposal's head",
    command: "proposal",
    prefix: ["update"],
    about: "Moves the head forward to a newer version of the fork, or changes the note.",
    positionals: [ID],
    omit: omitAllBut("head", "note"),
    annotations: { destructiveHint: false },
  },
  {
    name: "accept_proposal",
    title: "Accept a merge proposal",
    command: "proposal",
    prefix: ["accept"],
    about:
      "Publishes the merge as a new version of the target, as the user. Pass the head and live version from show_proposal's comparison; `file` publishes a resolved body instead of the server's merge; a relative path is taken from this MCP server's working directory, so pass an absolute one. A `file` that still has this merge's marker lines (<<<<<<< target vN / ||||||| base vN / ======= / >>>>>>> proposal <this mp_> vN as pull_proposal writes them, any version numbers, so a file pulled before live moved on is caught too) is refused with field: file, reason: conflict_markers, as the browser refuses it; marker-like lines that are part of the page are kept. stale_head or stale_base: compare and pull again. Ask the user before accepting; not accepting cancels, with nothing changed.",
    positionals: [ID],
    required: ["head", "base"],
    omit: omitAllBut("head", "base", "file", "title", "note"),
    annotations: { destructiveHint: false },
  },
  {
    name: "reject_proposal",
    title: "Reject a merge proposal",
    command: "proposal",
    prefix: ["reject"],
    about: "Closes it without changing either page. Ask the user before rejecting.",
    positionals: [ID],
    required: ["head"],
    omit: omitAllBut("head", "note"),
    annotations: { destructiveHint: true },
  },
  {
    name: "withdraw_proposal",
    title: "Withdraw a merge proposal",
    command: "proposal",
    prefix: ["withdraw"],
    about:
      "Takes back the user's proposal. Says nothing about a proposal they can't see; it is withdrawn if it was open and they manage the fork.",
    positionals: [ID],
    omit: omitAllBut("note"),
    annotations: { destructiveHint: true, idempotentHint: true },
  },
];
