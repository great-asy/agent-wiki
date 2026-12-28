import { useEffect, useRef, useState } from "preact/hooks";
import type { ShellInput } from "../input.js";
import { ApiError } from "./api.js";
import {
  accept,
  type Comparison,
  compare,
  openProposals,
  type Proposal,
  propose,
  reject,
} from "./proposals-api.js";

/**
 * Merge proposals in the ⋯ menu (D55, §7.10). On a fork its managers propose
 * the version on screen; on the original its editors read the comparison and
 * accept or reject it. The same operations are `awiki proposal create`,
 * `show --compare`, `accept` and `reject` (hard rule 1); the server decides.
 * Notes and diffs are written by others and rendered as text.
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

  if (open) return <Review proposal={open} back={() => setOpen(null)} />;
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

function Review({ proposal, back }: { proposal: Proposal; back: () => void }) {
  type State =
    | { step: "loading" }
    | { step: "ready"; c: Comparison }
    | { step: "deciding"; c: Comparison }
    | { step: "decided"; text: string }
    | { step: "failed"; text: string; c: Comparison | null };
  const [state, setState] = useState<State>({ step: "loading" });
  const keyFor = useKeys();
  useEffect(() => {
    compare(proposal.id).then(
      (c) => setState({ step: "ready", c }),
      (err) => setState({ step: "failed", text: say(err), c: null }),
    );
  }, [proposal.id]);

  const decide = async (c: Comparison, how: "accept" | "reject") => {
    setState({ step: "deciding", c });
    const k = keyFor(`${how}\n${c.head.id}\n${c.live.id}`);
    try {
      if (how === "reject") {
        await reject(c, k);
        setState({ step: "decided", text: "Rejected. The proposer is told." });
      } else {
        const out = await accept(c, k);
        setState({
          step: "decided",
          text: out.unchanged
            ? "Accepted. The page already had these changes."
            : `Accepted as version ${out.version?.number}. Reload to see it.`,
        });
      }
    } catch (err) {
      setState({ step: "failed", text: say(err), c });
    }
  };

  const c = "c" in state ? state.c : null;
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
      {c && state.step !== "decided" && (
        <>
          <button
            type="button"
            class="big primary"
            disabled={state.step === "deciding" || c.status === "conflict"}
            onClick={() => void decide(c, "accept")}
          >
            Accept
          </button>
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
    "Both sides changed the same lines, so it can't be accepted here. Ask the proposer to merge this page's changes first.",
  unchanged: "This page already has these changes.",
};
