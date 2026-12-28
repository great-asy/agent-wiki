import { useEffect, useRef, useState } from "preact/hooks";
import type { ShellInput } from "../input.js";
import { ApiError } from "./api.js";
import {
  type AcceptResult,
  accept,
  type Comparison,
  compare,
  getProposal,
  kindConflict,
  type MergeKinds,
  mergedFile,
  mergeKinds,
  openProposals,
  type Proposal,
  propose,
  reject,
} from "./proposals-api.js";
import { Resolve } from "./Resolve.js";

/**
 * Merge proposals in the ⋯ menu (D55, §7.10). On a fork its managers propose
 * the version on screen; on the original its editors read the comparison and
 * accept or reject it, resolving conflicts one region at a time (`Resolve`).
 * The same operations are `awiki proposal create`, `show --compare`, `pull
 * --merged`, `accept [--file] [--title]` and `reject` (hard rule 1); the server
 * decides. Notes, diffs and bodies are written by others and rendered as text.
 */

const say = (err: unknown) =>
  err instanceof ApiError ? err.message : "Something went wrong. Try again.";

/** One key per thing tried, so retrying after a lost answer replays the first try. */
function useKeys() {
  const keys = useRef(new Map<string, string>());
  return (what: string) => {
    let k = keys.current.get(what);
    if (!k) {
      const c = globalThis.crypto;
      k = `mp-${c?.randomUUID ? c.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`}`;
      keys.current.set(what, k);
    }
    return k;
  };
}

export function ProposePanel({ input }: { input: ShellInput }) {
  type State =
    | { step: "ask" }
    | { step: "sending" }
    | { step: "done"; proposal: Proposal }
    | { step: "failed"; text: string };
  const [state, setState] = useState<State>({ step: "ask" });
  const [note, setNote] = useState("");
  const keyFor = useKeys();
  const { page, version } = input;
  useEffect(() => setState({ step: "ask" }), [version.id]);
  const from = page.forked_from;

  const go = async () => {
    setState({ step: "sending" });
    try {
      const out = await propose(page.id, version.id, note, keyFor(`${version.id}\n${note.trim()}`));
      setState({ step: "done", proposal: out.proposal });
    } catch (err) {
      setState({ step: "failed", text: say(err) });
    }
  };

  if (state.step === "done")
    return (
      <div class="pdf" aria-live="polite">
        <strong>Proposed</strong>
        <p class="small">
          The editors of {from?.page.address ?? "the original"} can now review version{" "}
          {version.number}. You'll be told when they decide.
        </p>
        <p class="small">
          Withdraw it with <code>awiki proposal withdraw {state.proposal.id}</code>.
        </p>
      </div>
    );
  return (
    <div class="pdf">
      <strong>Propose merge</strong>
      <p class="small">
        Asks the editors of {from?.page.address ?? "the original"} to merge version {version.number}{" "}
        of this copy. They see this version and its pictures, not the rest of your copy.
      </p>
      <label class="small">
        Note for the reviewers (optional)
        <textarea
          maxLength={2000}
          value={note}
          onInput={(e) => setNote((e.target as HTMLTextAreaElement).value)}
        />
      </label>
      {state.step === "failed" && <p class="awiki-share-error">{state.text}</p>}
      <button
        type="button"
        class="big primary"
        disabled={state.step === "sending"}
        onClick={() => void go()}
      >
        {state.step === "sending"
          ? "Proposing…"
          : state.step === "failed"
            ? "Try again"
            : "Propose"}
      </button>
    </div>
  );
}

export function ReviewPanel({ input }: { input: ShellInput }) {
  const [list, setList] = useState<Proposal[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Proposal | null>(null);
  useEffect(() => {
    openProposals(input.page.id).then(setList, (err) => setError(say(err)));
  }, [input.page.id]);

  if (open) return <Review input={input} proposal={open} back={() => setOpen(null)} />;
  if (error) return <p class="awiki-share-error">{error}</p>;
  if (!list) return <p class="small">Loading…</p>;
  if (list.length === 0) return <p class="small">No open merge proposals.</p>;
  return (
    <div class="pdf">
      <strong>Merge proposals</strong>
      {list.map((p) => (
        <button type="button" class="item" key={p.id} onClick={() => setOpen(p)}>
          {p.proposed_by?.display_name ?? "Someone"}: v{p.head.number} on v{p.base.number}
          {p.note ? ` — ${p.note}` : ""}
        </button>
      ))}
    </div>
  );
}

/** What accepting did, in a sentence. */
const acceptedText = (out: AcceptResult) => {
  const missing = out.missing_assets?.length
    ? ` ${out.missing_assets.length} picture${out.missing_assets.length === 1 ? "" : "s"} it names can't be shown.`
    : "";
  return out.unchanged
    ? "Accepted. The page already had these changes."
    : `Accepted as version ${out.version?.number}. Reload to see it.${missing}`;
};

/** A comparison that is out of date: the page or the proposal moved, or it was decided. */
const isStale = (err: unknown) =>
  err instanceof ApiError &&
  (err.reason === "stale_base" || err.reason === "stale_head" || err.reason === "proposal_state");

/** One proposal under review; exported for tests. */
export function Review({
  input,
  proposal: listed,
  back,
}: {
  input: ShellInput;
  proposal: Proposal;
  back: () => void;
}) {
  type State =
    | { step: "loading" }
    | { step: "ready"; c: Comparison }
    | { step: "deciding"; c: Comparison }
    | { step: "decided"; text: string }
    | { step: "failed"; text: string; c: Comparison | null; stale: boolean };
  const [state, setState] = useState<State>({ step: "loading" });
  const [round, setRound] = useState(0);
  // The proposal as of the last comparison: its head (and title) may have moved.
  const [proposal, setProposal] = useState(listed);
  const [kinds, setKinds] = useState<MergeKinds | null>(null);
  const [resolving, setResolving] = useState(false);
  const keyFor = useKeys();
  const pageId = input.page.id;
  // `round` asks for a fresh comparison, and the proposal again with it.
  useEffect(() => {
    // A round that a newer one replaced (Compare again while loading) sets nothing.
    let over = false;
    setState({ step: "loading" });
    setResolving(false);
    (async () => {
      const [c, p] = await Promise.all([compare(listed.id), getProposal(listed.id)]);
      // The kinds only decide what to offer: without them the review goes on (the
      // server still refuses a kind both sides changed).
      const k = await mergeKinds(pageId, c, p).catch(() => null);
      if (over) return;
      setProposal(p);
      setKinds(k);
      setState({ step: "ready", c });
    })().catch((err) => {
      if (!over) setState({ step: "failed", text: say(err), c: null, stale: false });
    });
    return () => {
      over = true;
    };
  }, [listed.id, pageId, round]);
  const again = () => setRound((r) => r + 1);

  const decide = async (c: Comparison, how: "accept" | "reject") => {
    setState({ step: "deciding", c });
    const k = keyFor(`${how}\n${c.head.id}\n${c.live.id}`);
    try {
      if (how === "reject") {
        await reject(c, k);
        setState({ step: "decided", text: "Rejected. The proposer is told." });
      } else {
        setState({ step: "decided", text: acceptedText(await accept(c, k)) });
      }
    } catch (err) {
      setState({ step: "failed", text: say(err), c, stale: isStale(err) });
    }
  };

  const c = "c" in state ? state.c : null;
  // A kind both sides changed can't be resolved by the reviewer (D55), here or with
  // --file: the server refuses it. Known from the kinds, or when nothing else conflicts.
  const kindBlocked =
    c?.status === "conflict" &&
    ((kinds !== null && kindConflict(kinds) === true) ||
      (c.conflicts.length === 0 && !c.title.conflict));
  // The merged file is named after the live kind, as the server's `next` names it.
  const file = mergedFile(kinds?.live ?? input.version.kind ?? "html");
  return (
    <div class="pdf awiki-review">
      <button type="button" class="item" onClick={back}>
        ← Proposals
      </button>
      <strong>
        v{proposal.head.number} from {proposal.proposed_by?.display_name ?? "someone"}
      </strong>
      {proposal.note && <p class="small">{proposal.note}</p>}
      {state.step === "loading" && <p class="small">Comparing…</p>}
      {c && (
        <>
          <p class="small">
            {STATUS[c.status]} Changes since v{c.base.number}, onto live v{c.live.number}:
          </p>
          <pre class="awiki-diff">{c.changes || "(no changes)"}</pre>
        </>
      )}
      {state.step === "decided" && <p aria-live="polite">{state.text}</p>}
      {state.step === "failed" && <p class="awiki-share-error">{state.text}</p>}
      {state.step === "failed" && state.stale && (
        <button type="button" class="big" onClick={again}>
          Compare again
        </button>
      )}
      {c && state.step !== "decided" && !(state.step === "failed" && state.stale) && (
        <>
          {c.status === "conflict" && kindBlocked ? (
            <div class="awiki-resolve">
              <p class="awiki-share-error">
                Both sides changed what kind of page this is
                {kinds && kinds.base !== null
                  ? ` (from ${kinds.base}: this page is ${kinds.live} now, the proposal ${kinds.head})`
                  : ""}
                . That can't be resolved here or with the CLI: ask the fork's managers to merge this
                page's changes into a new version of their copy and propose it, then compare again.
              </p>
              <button type="button" class="big" onClick={again}>
                Compare again
              </button>
            </div>
          ) : c.status === "conflict" && resolving ? (
            <Resolve
              c={c}
              pageId={input.page.id}
              titles={{ page: input.page.title, head: proposal.head.title }}
              file={file}
              keyFor={keyFor}
              onAccepted={(out) => setState({ step: "decided", text: acceptedText(out) })}
              again={again}
              cancel={() => setResolving(false)}
            />
          ) : c.status === "conflict" ? (
            <>
              {kinds && kindConflict(kinds) === null && (
                <p class="small">
                  The proposal changes what kind of page this is ({kinds.live} here, {kinds.head} in
                  the proposal). If this page's kind changed too since the fork, publishing is
                  refused.
                </p>
              )}
              <p class="small">
                Or resolve with the CLI:{" "}
                <code>
                  awiki proposal pull {c.proposal} --merged --out {file}
                </code>
              </p>
              <button type="button" class="big primary" onClick={() => setResolving(true)}>
                Resolve conflicts
              </button>
            </>
          ) : (
            <button
              type="button"
              class="big primary"
              disabled={state.step === "deciding"}
              onClick={() => void decide(c, "accept")}
            >
              Accept
            </button>
          )}
          <button
            type="button"
            class="big"
            disabled={state.step === "deciding"}
            onClick={() => void decide(c, "reject")}
          >
            Reject
          </button>
        </>
      )}
    </div>
  );
}

const STATUS: Record<Comparison["status"], string> = {
  fast_forward: "Nothing changed here since the fork: accepting publishes the proposed version.",
  clean: "Both sides changed, without overlapping: accepting publishes the merge.",
  conflict:
    "Both sides changed the same lines: choose what to keep in each conflict below, then publish the merge.",
  unchanged: "This page already has these changes.",
};
