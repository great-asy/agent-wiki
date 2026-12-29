import { useState } from "preact/hooks";
import type { Handoff } from "./comments-api.js";

/**
 * Where a thread's handoff stands (§11.5): waiting, picked up, working, fixed,
 * failed or expired. Live: handoff events refresh the threads (§8.8). The
 * agent's note is written by an agent from page and comment text, so it is
 * rendered as text like any comment.
 */
export function HandoffRow({ h, pageId }: { h: Handoff; pageId?: string | undefined }) {
  const who = `@${h.target.user.handle}`;
  const fixed = h.state === "done" ? h.result_version : null;
  const text =
    h.state === "pending"
      ? `Handed to ${who}'s agent. Waiting for it to pick this up.`
      : h.state === "claimed"
        ? `${who}'s agent picked this up.`
        : h.state === "working"
          ? "Agent is working on this…"
          : h.state === "done"
            ? "The agent finished this."
            : h.state === "failed"
              ? "The agent couldn't finish this."
              : "No agent picked this up in 7 days.";
  return (
    <div class={`awiki-handoff ${h.state}`} role="status">
      <span class="awiki-handoff-dot" aria-hidden="true" />
      <span>
        {fixed ? (
          // The version the agent published, linked back from the thread (#225).
          <>
            Fixed in{" "}
            {pageId ? (
              <a href={`/p/${pageId}@${fixed.number}`}>v{fixed.number}</a>
            ) : (
              `v${fixed.number}`
            )}
            .
          </>
        ) : (
          text
        )}
        {h.agent_note && h.state !== "pending" && (
          <span class="awiki-handoff-note"> {h.agent_note}</span>
        )}
      </span>
    </div>
  );
}

/** Whether a new handoff can be made: none yet, or the last one is finished. */
export function canHandOffAgain(h: Handoff | null | undefined): boolean {
  return !h || h.state === "done" || h.state === "failed" || h.state === "expired";
}

/**
 * A thread whose comment was saved but whose handoff failed (#225): the
 * error, and a retry that makes only the handoff.
 */
export function HandoffTroubleRow({
  text,
  retry,
}: {
  text: string;
  retry: (() => Promise<unknown>) | null;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <div class="awiki-handoff-trouble" role="alert">
      <p class="awiki-c-error">{text}</p>
      {retry && (
        <button
          type="button"
          class="awiki-c-btn"
          disabled={busy}
          onClick={async (e) => {
            e.stopPropagation();
            setBusy(true);
            await retry();
            setBusy(false);
          }}
        >
          Retry sending to author's agent
        </button>
      )}
    </div>
  );
}
