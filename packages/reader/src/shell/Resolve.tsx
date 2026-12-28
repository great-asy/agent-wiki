import {
  type ConflictPick,
  type MergePart,
  markerLinesText,
  pickText,
  proposalMarkerLabels,
  proposalMarkerLines,
  resolveMerge,
  splitMerge,
} from "@awiki/core/merge-regions";
import { useEffect, useState } from "preact/hooks";
import { ApiError } from "./api.js";
import {
  type AcceptResult,
  accept,
  bodyEnds,
  type Comparison,
  mergedContent,
} from "./proposals-api.js";

/**
 * Resolving a conflicting merge proposal in the review view (§7.10, D55), one
 * region at a time: keep this page's lines, take the proposal's, both, or
 * write them, with the whole merged text previewed as it will be published.
 * The result is accepted with `content` (and `title` when both sides changed
 * it), exactly what `awiki proposal pull --merged` then `accept --file
 * [--title]` does (hard rule 1), refused like `--file` while it still has
 * this proposal's marker lines, whatever their version numbers
 * (`proposalMarkerLines`, core; lines that only look like markers and were
 * in the page are text). The server publishes it
 * as it is, onto the live version and head that were compared, or answers
 * `stale_base` / `stale_head`. "Discard" drops every choice without sending
 * anything. Every side is text written by others: rendered as text only.
 */

type Conflict = Extract<MergePart, { kind: "conflict" }>;

const PICKS: { pick: Exclude<ConflictPick, object>; label: string }[] = [
  { pick: "ours", label: "Keep this page's" },
  { pick: "theirs", label: "Take the proposal's" },
  { pick: "ours_then_theirs", label: "Both" },
];

/** What a pick is called once made. */
const said = (pick: ConflictPick | null) =>
  pick === null
    ? "not resolved"
    : typeof pick === "object"
      ? "written by you"
      : pick === "ours"
        ? "keeping this page's"
        : pick === "theirs"
          ? "taking the proposal's"
          : pick === "ours_then_theirs"
            ? "both, this page's first"
            : "both, the proposal's first";

/** The last lines of the clean text before a region, to show where it is. */
const before = (parts: MergePart[], at: number) => {
  const prev = parts[at - 1];
  if (prev?.kind !== "clean") return "";
  return prev.text.replace(/\n$/, "").split("\n").slice(-2).join("\n");
};

/** Text of others in a block, or a note that the side is empty. */
const Lines = ({ text }: { text: string }) =>
  text === "" ? <p class="small awiki-empty">(no lines)</p> : <pre class="awiki-diff">{text}</pre>;

function Region(props: {
  c: Comparison;
  part: Conflict;
  n: number;
  of: number;
  context: string;
  pick: ConflictPick | null;
  onPick: (p: ConflictPick) => void;
}) {
  const { c, part, n, of, context, pick } = props;
  const [editing, setEditing] = useState(typeof pick === "object" && pick !== null);
  const label = `Conflict ${n} of ${of}`;
  const edit = () => {
    setEditing(true);
    if (typeof pick !== "object" || pick === null)
      props.onPick({ text: pickText(part, pick ?? "ours_then_theirs") });
  };
  return (
    <section class="awiki-conflict" aria-label={label}>
      <p class="small">
        <strong>{label}</strong>: {said(pick)}
      </p>
      {context && <pre class="awiki-diff awiki-context">{context}</pre>}
      <div class="awiki-sides">
        <div>
          <p class="small">This page (v{c.live.number})</p>
          <Lines text={part.ours} />
        </div>
        <div>
          <p class="small">Proposal (v{c.head.number})</p>
          <Lines text={part.theirs} />
        </div>
      </div>
      <details>
        <summary class="small">Before either change (v{c.base.number})</summary>
        <Lines text={part.base} />
      </details>
      <div class="awiki-picks">
        {PICKS.map((p) => (
          <button
            type="button"
            key={p.pick}
            aria-pressed={pick === p.pick}
            onClick={() => {
              setEditing(false);
              props.onPick(p.pick);
            }}
          >
            {p.label}
          </button>
        ))}
        <button type="button" aria-pressed={editing} onClick={edit}>
          Edit
        </button>
      </div>
      {editing && typeof pick === "object" && pick !== null && (
        <label class="small">
          Text for conflict {n}
          <textarea
            value={pick.text}
            onInput={(e) => props.onPick({ text: (e.target as HTMLTextAreaElement).value })}
          />
        </label>
      )}
    </section>
  );
}

/**
 * The whole merged text as it stands: the clean runs as they will be
 * published, each conflict as its pick or, while unresolved, both sides.
 */
function Preview(props: { c: Comparison; parts: MergePart[]; picks: (ConflictPick | null)[] }) {
  const { c } = props;
  let i = -1;
  return (
    <section class="awiki-merge-preview" aria-label="Merged text">
      <p class="small">
        <strong>Merged text</strong>: what publishing gives, conflicts marked.
      </p>
      {props.parts.map((part, at) => {
        if (part.kind === "clean")
          return (
            <pre key={at} class="awiki-diff awiki-merge-clean" data-part="clean">
              {part.text}
            </pre>
          );
        i++;
        const pick = props.picks[i] ?? null;
        return (
          <div
            key={at}
            class="awiki-merge-region"
            data-part="conflict"
            data-resolved={pick ? "yes" : "no"}
          >
            <p class="small">
              Conflict {i + 1}: {said(pick)}
            </p>
            {pick ? (
              <Lines text={pickText(part, pick)} />
            ) : (
              <>
                <p class="small" data-side="ours">
                  This page (v{c.live.number})
                </p>
                <Lines text={part.ours} />
                <p class="small" data-side="theirs">
                  Proposal (v{c.head.number})
                </p>
                <Lines text={part.theirs} />
              </>
            )}
          </div>
        );
      })}
    </section>
  );
}

export function Resolve(props: {
  c: Comparison;
  /** The target (the page on screen), whose live version is `c.live`. */
  pageId: string;
  /** The page's title now, and the head's, for a title both sides changed. */
  titles: { page: string; head: string | null };
  /** The file name the CLI path suggests (`merged.md` or `merged.html`, as the server's `next`). */
  file: string;
  keyFor: (what: string) => string;
  onAccepted: (out: AcceptResult) => void;
  /** Compare again (after `stale_base` / `stale_head`, or a merge that changed while loading). */
  again: () => void;
  /** Drop every choice and go back to the proposal; nothing is sent. */
  cancel: () => void;
}) {
  const { c, titles } = props;
  // The labels the server's merge writes, as `accept --file` builds them too.
  const labels = proposalMarkerLabels(c.proposal, {
    live: c.live.number,
    base: c.base.number,
    head: c.head.number,
  });
  type Load =
    { step: "loading" } | { step: "ready"; parts: MergePart[] } | { step: "offline"; text: string };
  const [load, setLoad] = useState<Load>({ step: "loading" });
  const [picks, setPicks] = useState<(ConflictPick | null)[]>([]);
  const [title, setTitle] = useState(c.title.conflict ? "" : (c.title.merged ?? ""));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);

  useEffect(() => {
    setLoad({ step: "loading" });
    const offline = (text: string) => setLoad({ step: "offline", text });
    const changed = "The page or the proposal changed while loading. Compare again.";
    const expected = c.conflicts.map((r) => ({
      ours: r.live.lines,
      base: r.base.lines,
      theirs: r.head.lines,
    }));
    (async () => {
      const m = await mergedContent(c.proposal);
      // Resolve only the merge this comparison describes.
      if (m.head !== c.head.id || m.live !== c.live.id) return offline(changed);
      let parts = splitMerge(m.text, expected, { labels });
      if (!parts)
        return offline("This merge can't be resolved here. Resolve it with the CLI (below).");
      if (parts.at(-1)?.kind === "conflict") {
        // A conflict at the very end: put back a side's missing final line break as it was.
        const ends = await bodyEnds(props.pageId, c);
        if (!ends) return offline(changed);
        parts = splitMerge(m.text, expected, { labels, ends });
        if (!parts) return offline(changed);
      }
      setPicks(parts.filter((p) => p.kind === "conflict").map(() => null));
      setLoad({ step: "ready", parts });
    })().catch((err) =>
      offline(err instanceof ApiError ? err.message : "Something went wrong. Try again."),
    );
  }, [c.proposal, c.head.id, c.live.id]);

  const cli = `awiki proposal pull ${c.proposal} --merged --out ${props.file}`;
  const acceptCli = `awiki proposal accept ${c.proposal} --head ${c.head.id} --base ${c.live.id} --file ${props.file}`;
  const discard = (
    <button type="button" class="big" disabled={sending} onClick={props.cancel}>
      Discard and go back
    </button>
  );
  if (load.step === "loading") return <p class="small">Loading the merge…</p>;
  if (load.step === "offline")
    return (
      <div class="awiki-resolve">
        <p class="awiki-share-error">{load.text}</p>
        <p class="small">
          <code>{cli}</code>, resolve the file, then <code>{acceptCli}</code>.
        </p>
        <button type="button" class="big" onClick={props.again}>
          Compare again
        </button>
        {discard}
      </div>
    );

  const { parts } = load;
  const conflicts = parts.filter((p): p is Conflict => p.kind === "conflict");
  const body = resolveMerge(parts, picks);
  const left = picks.filter((p) => p === null).length;
  const needTitle = c.title.conflict && title.trim() === "";
  // The same refusal as `accept --file` (proposal-file.ts): no marker line of this
  // proposal's merge left, whatever version numbers its labels carry.
  const markers = body === null ? [] : proposalMarkerLines(body, c.proposal);
  const ready = body !== null && !needTitle && markers.length === 0 && !sending;

  const publish = async () => {
    if (body === null || markers.length > 0) return;
    setSending(true);
    setError(null);
    const resolved = c.title.conflict ? { content: body, title: title.trim() } : { content: body };
    const k = props.keyFor(`accept\n${c.head.id}\n${c.live.id}\n${resolved.title ?? ""}\n${body}`);
    try {
      props.onAccepted(await accept(c, k, resolved));
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err
          : new ApiError("internal", "Something went wrong. Try again.", null),
      );
      setSending(false);
    }
  };
  // Out of date, or refused as it stands (a kind both sides changed): compare again.
  const blocked =
    error?.reason === "stale_base" ||
    error?.reason === "stale_head" ||
    error?.reason === "proposal_state" ||
    error?.reason === "merge_conflict";

  let i = -1;
  return (
    <div class="awiki-resolve">
      {parts.map((part, at) => {
        if (part.kind !== "conflict") return null;
        i++;
        const n = i;
        return (
          <Region
            key={`${c.live.id}-${n}`}
            c={c}
            part={part}
            n={n + 1}
            of={conflicts.length}
            context={before(parts, at)}
            pick={picks[n] ?? null}
            onPick={(p) => setPicks((all) => all.map((x, j) => (j === n ? p : x)))}
          />
        );
      })}
      {c.title.conflict && (
        <section class="awiki-conflict" aria-label="Title">
          <p class="small">
            <strong>Title</strong>: both sides changed it.
          </p>
          <div class="awiki-picks">
            <button type="button" onClick={() => setTitle(titles.page)}>
              Keep this page's: {titles.page}
            </button>
            {titles.head !== null && (
              <button type="button" onClick={() => setTitle(titles.head ?? "")}>
                Take the proposal's: {titles.head}
              </button>
            )}
          </div>
          <label class="small">
            Title
            <input
              type="text"
              maxLength={500}
              value={title}
              onInput={(e) => setTitle((e.target as HTMLInputElement).value)}
            />
          </label>
        </section>
      )}
      <Preview c={c} parts={parts} picks={picks} />
      {markers.length > 0 && (
        <p class="awiki-share-error">
          The merged text still has conflict marker lines ({markerLinesText(markers)}): remove them
          before publishing.
        </p>
      )}
      {error && <p class="awiki-share-error">{error.message}</p>}
      {blocked ? (
        <button type="button" class="big" onClick={props.again}>
          Compare again
        </button>
      ) : (
        <button type="button" class="big primary" disabled={!ready} onClick={() => void publish()}>
          {sending
            ? "Publishing…"
            : left > 0
              ? `Resolve ${left} more to publish`
              : needTitle
                ? "Choose a title to publish"
                : markers.length > 0
                  ? "Remove the conflict markers to publish"
                  : "Publish merge"}
        </button>
      )}
      {discard}
    </div>
  );
}
