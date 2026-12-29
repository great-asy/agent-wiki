import type { Anchor } from "@awiki/core/anchors";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ShellInput } from "../input.js";
import { inWords } from "../part-name.js";
import { About } from "./Pick.js";
import { Composer } from "./Thread.js";
import type { CommentsState } from "./useComments.js";

/**
 * The composer of a new thread (§11.1), with the @ picker that sends it to the
 * page author's agent as well (§11.5, #225). Only a choice in this picker
 * starts a handoff: `@Agent` typed or pasted into the text stays text, and
 * nothing the page sends can choose it (D11). Offered to editors only, never
 * in local review; the server re-checks both writes.
 */
export function NewThread({ s, input }: { s: CommentsState; input: ShellInput }) {
  const draft = s.draft;
  const [chosen, setChosen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  // A new draft starts without a recipient.
  useEffect(() => setChosen(false), [draft]);
  if (!draft) return null;
  const canSend = !input.local && input.viewer.can_edit;
  const toAgent = chosen && canSend;
  const focusText = () =>
    requestAnimationFrame(() => wrap.current?.querySelector("textarea")?.focus());
  return (
    <div class="awiki-thread active awiki-draft" ref={wrap}>
      {draft.anchor && <About anchor={draft.anchor} local={Boolean(input.local)} />}
      <Composer
        placeholder={
          !draft.anchor
            ? "Comment on the whole page"
            : draft.anchor.type === "text"
              ? "Comment on the selected text"
              : "Comment on this part"
        }
        autoFocus
        cancel={s.cancelDraft}
        label={toAgent ? "Comment and send to author's agent" : "Comment"}
        above={
          toAgent && (
            <Recipient
              anchor={draft.anchor}
              remove={() => {
                setChosen(false);
                focusText();
              }}
            />
          )
        }
        tools={
          canSend &&
          !toAgent && (
            <AgentPicker
              choose={() => {
                setChosen(true);
                focusText();
              }}
            />
          )
        }
        submit={(body) => s.actions.post(body, draft.anchor, toAgent)}
      />
    </div>
  );
}

/** The @ button and its menu. Buttons, so a click, a tap, Enter or Space choose alike. */
export function AgentPicker({ choose }: { choose: () => void }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const item = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (open) item.current?.focus();
  }, [open]);
  return (
    <span
      class="awiki-mention"
      onFocusOut={(e) => {
        const to = e.relatedTarget as Node | null;
        if (to && !(e.currentTarget as HTMLElement).contains(to)) setOpen(false);
      }}
    >
      <button
        type="button"
        ref={button}
        class="awiki-c-btn awiki-mention-btn"
        aria-label="Send to…"
        title="Send this comment to an agent too"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        @
      </button>
      {open && (
        <span
          class="awiki-mention-menu"
          role="menu"
          aria-label="Send to"
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
            button.current?.focus();
          }}
        >
          <button
            type="button"
            role="menuitem"
            class="awiki-mention-item"
            ref={item}
            onClick={() => {
              setOpen(false);
              choose();
            }}
          >
            <strong>Author's agent</strong>
            <span class="awiki-c-muted">
              The agent that published this page acts on your comment
            </span>
          </button>
        </span>
      )}
    </span>
  );
}

const clip = (t: string) => (t.length > 80 ? `${t.slice(0, 79)}…` : t);

/** Who the comment goes to and what it is about, before it is sent; removable. */
export function Recipient({ anchor, remove }: { anchor: Anchor | null; remove: () => void }) {
  const words = anchor ? inWords(anchor) : null;
  const about = words?.text ? `“${clip(words.text)}”` : words ? words.what : "the whole page";
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would need a legend and form styling.
    <div class="awiki-recipient" role="group" aria-label="Recipient">
      <span>
        To <strong>Author's agent</strong>, with {about}
      </span>
      <button
        type="button"
        class="awiki-c-link"
        aria-label="Don't send to the author's agent"
        title="Don't send to the author's agent"
        onClick={remove}
      >
        ✕
      </button>
    </div>
  );
}
