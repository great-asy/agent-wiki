import { useState } from "preact/hooks";
import type { ShellInput } from "../input.js";
import { ApiError, type Fork, forkPage } from "./api.js";

/**
 * "Fork this version" in the ⋯ menu (§7.10, D55): a private copy of the
 * version on screen, in the viewer's personal space. The same operation is
 * `awiki fork <page>@<n>` (hard rule 1); the server re-checks everything.
 */
export function ForkPanel({ input }: { input: ShellInput }) {
  type State =
    | { step: "ask" }
    | { step: "forking" }
    | { step: "done"; fork: Fork }
    | { step: "failed"; text: string };
  const [state, setState] = useState<State>({ step: "ask" });
  // One key for this panel, so trying again after a lost answer replays the first fork.
  const [key] = useState(() => newKey());
  const { page, version } = input;

  const go = async () => {
    setState({ step: "forking" });
    try {
      setState({ step: "done", fork: await forkPage(page.id, version.id, key) });
    } catch (err) {
      setState({
        step: "failed",
        text: err instanceof ApiError ? err.message : "Something went wrong. Try again.",
      });
    }
  };

  if (state.step === "done")
    return (
      <div class="pdf" aria-live="polite">
        <strong>Forked</strong>
        <p class="small">
          Your copy is private: only you can open it until you share it. Changes to it don't change
          this page.
        </p>
        <a class="big primary" href={`/p/${state.fork.page.id}`}>
          Open your copy
        </a>
        <p class="small">
          Edit it with <code>awiki pull {state.fork.page.id}</code> and <code>awiki publish</code>.
        </p>
      </div>
    );
  return (
    <div class="pdf">
      <strong>Fork this version</strong>
      <p class="small">
        Makes a private copy of version {version.number} in your space, with its pictures. Comments,
        sharing and followers stay here. The owner isn't told.
      </p>
      {state.step === "failed" && <p class="awiki-share-error">{state.text}</p>}
      <button
        type="button"
        class="big primary"
        disabled={state.step === "forking"}
        onClick={() => void go()}
      >
        {state.step === "forking" ? "Forking…" : state.step === "failed" ? "Try again" : "Fork"}
      </button>
    </div>
  );
}

/** Where a fork came from, when the viewer may know (the server sends it only then). */
export function ForkedFrom({ input }: { input: ShellInput }) {
  const from = input.page.forked_from;
  if (!from) return null;
  return (
    <>
      <br />
      Forked from{" "}
      <a href={`/p/${from.page.id}@${from.version.number}`}>
        {from.page.address} v{from.version.number}
      </a>
    </>
  );
}

function newKey(): string {
  const c = globalThis.crypto;
  if (c?.randomUUID) return `fork-${c.randomUUID()}`;
  return `fork-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
