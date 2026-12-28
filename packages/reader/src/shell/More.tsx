import { useEffect, useRef, useState } from "preact/hooks";
import type { ShellInput } from "../input.js";
import type { ShellMessage } from "../protocol.js";
import { ApiError, type Pdf, requestPdf } from "./api.js";
import { Files, sizeLabel } from "./Files.js";
import { ForkedFrom, ForkPanel } from "./Fork.js";
import { Icon } from "./Icon.js";
import { ProposePanel, ReviewPanel } from "./Proposals.js";
import { Reads } from "./Reads.js";
import "./more.css";

export { sizeLabel, usedIn } from "./Files.js";

/**
 * The page's ⋯ menu: save as PDF (§14.5) and its files (§14.1, `Files.tsx`).
 * File names are written by people and rendered as text. Files are added
 * with the CLI.
 */

type View = "menu" | "pdf" | "files" | "fork" | "propose" | "review";

const LABELS: Record<View, string> = {
  menu: "More",
  pdf: "Save as PDF",
  files: "Files on this page",
  fork: "Fork this version",
  propose: "Propose merge",
  review: "Merge proposals",
};

export type PdfState =
  | { step: "options" }
  | { step: "making" }
  | { step: "ready"; pdf: Pdf }
  | { step: "failed"; text: string }
  | { step: "unavailable" };

const text = (err: unknown) =>
  err instanceof ApiError ? err.message : "Something went wrong. Try again.";

const POLL_MS = 1200;
const MAX_POLLS = 100;

export function More({ input, send }: { input: ShellInput; send: (m: ShellMessage) => void }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View>("menu");
  const [copied, setCopied] = useState(false);
  // Kept here, so closing the menu doesn't lose a PDF that is being made.
  const [pdf, setPdf] = useState<PdfState>({ step: "options" });
  const button = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const { page, version } = input;
  // Signed-in readers of a page on the server; web apps can't be forked (D55).
  const forkable = input.viewer.me !== null && !input.local && version.kind !== "app";
  // A fork's managers propose it while they can trace it back (D55); editors review proposals.
  const proposable = forkable && input.viewer.can_manage && !!page.forked_from;
  const reviewable = input.viewer.me !== null && !input.local && input.viewer.can_edit;

  // Another version on screen needs another file.
  useEffect(() => setPdf({ step: "options" }), [version.id]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !button.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  useEffect(() => {
    if (open) box.current?.querySelector<HTMLElement>("button:not([data-close])")?.focus();
  }, [open, view]);

  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  const copy = async () => {
    const address = page.address ?? `${location.origin}/p/${page.id}`;
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div class="awiki-more">
      <button
        type="button"
        ref={button}
        class="awiki-icon-btn"
        aria-label="More"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setView("menu");
          setOpen(!open);
        }}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <circle cx="5" cy="12" r="2" />
          <circle cx="12" cy="12" r="2" />
          <circle cx="19" cy="12" r="2" />
        </svg>
      </button>
      {open && (
        <div ref={box} class={`awiki-more-menu ${view}`} role="dialog" aria-label={LABELS[view]}>
          {view === "menu" && (
            <>
              <button type="button" class="item" onClick={() => setView("pdf")}>
                <Icon name="download" />
                Save as PDF
              </button>
              <button type="button" class="item" onClick={() => setView("files")}>
                <Icon name="clip" />
                Files
              </button>
              <button type="button" class="item" onClick={() => void copy()}>
                <Icon name="link" />
                {copied ? "Copied" : "Copy address"}
              </button>
              {forkable && (
                <button type="button" class="item" onClick={() => setView("fork")}>
                  <Icon name="file" />
                  Fork this version
                </button>
              )}
              {proposable && (
                <button type="button" class="item" onClick={() => setView("propose")}>
                  <Icon name="file" />
                  Propose merge
                </button>
              )}
              {reviewable && (
                <button type="button" class="item" onClick={() => setView("review")}>
                  <Icon name="file" />
                  Merge proposals
                </button>
              )}
              <p class="info">
                {version.author.display_name}
                <br />v{version.number},{" "}
                {new Date(version.created_at).toLocaleString(undefined, {
                  dateStyle: "medium",
                  timeStyle: "short",
                })}
                <ForkedFrom input={input} />
                {/* Read counts (D54) are for signed-in readers only. */}
                {input.viewer.me && <Reads pageId={page.id} />}
              </p>
            </>
          )}
          {view === "pdf" && <SavePdf input={input} state={pdf} set={setPdf} send={send} />}
          {view === "files" && <Files input={input} close={close} />}
          {view === "fork" && <ForkPanel input={input} />}
          {view === "propose" && <ProposePanel input={input} />}
          {view === "review" && <ReviewPanel input={input} />}
        </div>
      )}
    </div>
  );
}

function SavePdf({
  input,
  state,
  set,
  send,
}: {
  input: ShellInput;
  state: PdfState;
  set: (s: PdfState) => void;
  send: (m: ShellMessage) => void;
}) {
  const [paper, setPaper] = useState<"a4" | "letter">("a4");
  const [landscape, setLandscape] = useState(false);
  const deck = input.version.kind === "slides";
  const make = async () => {
    set({ step: "making" });
    try {
      for (let i = 0; i < MAX_POLLS; i++) {
        const pdf = await requestPdf(input.page.id, {
          version: input.version.id,
          ...(deck ? {} : { paper, landscape }),
        });
        if (pdf.state === "ready") return set({ step: "ready", pdf });
        if (pdf.state === "failed") break;
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
      set({ step: "failed", text: "This page took too long to draw, so no PDF was made." });
    } catch (err) {
      if (err instanceof ApiError && err.code === "unavailable") set({ step: "unavailable" });
      else set({ step: "failed", text: text(err) });
    }
  };
  const print = (
    <button type="button" class="big" onClick={() => send({ type: "print" })}>
      Print from this browser
    </button>
  );
  if (state.step === "making")
    return (
      <div class="pdf" aria-live="polite">
        <strong>Making the PDF</strong>
        <div class="progress" />
        <p class="small">You can close this. The file will be here when you come back.</p>
      </div>
    );
  if (state.step === "ready")
    return (
      <div class="pdf">
        <strong>PDF ready</strong>
        <p class="file">
          <Icon name="file" size={20} />
          <span>
            <b>{input.page.title}.pdf</b>
            {state.pdf.size !== null && <small>{sizeLabel(state.pdf.size)}</small>}
          </span>
        </p>
        <a class="big primary" href={state.pdf.url ?? "#"} download={`${input.page.title}.pdf`}>
          Download
        </a>
        <button type="button" class="big" onClick={() => set({ step: "options" })}>
          Other options
        </button>
      </div>
    );
  if (state.step === "unavailable")
    return (
      <div class="pdf">
        <strong>Save as PDF</strong>
        <p class="awiki-share-warn">This server can't make PDFs yet. An admin can turn it on.</p>
        {print}
      </div>
    );
  return (
    <div class="pdf">
      <strong>Save as PDF</strong>
      {state.step === "failed" && <p class="awiki-share-error">{state.text}</p>}
      {!deck && (
        <>
          <Choice
            label="Paper"
            options={[
              ["a4", "A4"],
              ["letter", "Letter"],
            ]}
            value={paper}
            set={(v) => setPaper(v as "a4" | "letter")}
          />
          <Choice
            label="Orientation"
            options={[
              ["portrait", "Portrait"],
              ["landscape", "Landscape"],
            ]}
            value={landscape ? "landscape" : "portrait"}
            set={(v) => setLandscape(v === "landscape")}
          />
        </>
      )}
      <button type="button" class="big primary" onClick={() => void make()}>
        {state.step === "failed" ? "Try again" : "Make PDF"}
      </button>
      <p class="small">
        Version {input.version.number}.{" "}
        {deck ? "One slide on each page, without the notes." : "Text can be selected and searched."}
      </p>
    </div>
  );
}

function Choice({
  label,
  options,
  value,
  set,
}: {
  label: string;
  options: [string, string][];
  value: string;
  set: (v: string) => void;
}) {
  return (
    <fieldset class="awiki-seg">
      <legend class="awiki-sr">{label}</legend>
      {options.map(([v, name]) => (
        <button type="button" key={v} aria-pressed={v === value} onClick={() => set(v)}>
          {name}
        </button>
      ))}
    </fieldset>
  );
}
