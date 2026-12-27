import { useEffect, useState } from "preact/hooks";
import type { ShellInput } from "../input.js";
import { ApiError, type Asset, deleteAsset, listAssets } from "./api.js";
import { Icon } from "./Icon.js";

/**
 * The ⋯ menu's list of the page's files (§14.1). File names are written by
 * people and rendered as text. Files are added with the CLI.
 */

export function sizeLabel(bytes: number): string {
  if (bytes < 1024 ** 2) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

/** `used in v5`, `used in v1 to v4`, `used in v1, v3`, `not used`. */
export function usedIn(a: Asset): string {
  const v = [...(a.use?.versions ?? [])].sort((x, y) => x - y);
  const [first, last] = [v[0], v[v.length - 1]];
  if (first === undefined || last === undefined) return "not used";
  if (v.length > 2 && last - first === v.length - 1) return `used in v${first} to v${last}`;
  if (v.length > 4) return `used in ${v.length} versions, last in v${last}`;
  return `used in ${v.map((n) => `v${n}`).join(", ")}`;
}

const text = (err: unknown) =>
  err instanceof ApiError ? err.message : "Something went wrong. Try again.";

export function Files({ input, close }: { input: ShellInput; close: () => void }) {
  const [items, setItems] = useState<Asset[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { id } = input.page;
  useEffect(() => {
    listAssets(id).then(setItems, (err) => {
      setItems([]);
      setError(text(err));
    });
  }, [id]);
  const remove = async (a: Asset) => {
    setError(null);
    try {
      await deleteAsset(a.id);
      setItems((all) => all?.filter((x) => x.id !== a.id) ?? null);
    } catch (err) {
      setError(text(err));
    }
  };
  const total = (items ?? []).reduce((n, a) => n + a.size, 0);
  return (
    <>
      <div class="awiki-share-head">
        <strong>Files on this page</strong>
        <button type="button" class="awiki-icon-btn" aria-label="Close" data-close onClick={close}>
          <Icon name="close" />
        </button>
      </div>
      {error && <p class="awiki-share-error">{error}</p>}
      {items === null && <p class="small pad">Loading…</p>}
      {items && items.length > 0 && (
        <ul class="files">
          {items.map((a) => (
            <FileRow key={a.id} a={a} canEdit={input.viewer.can_edit} remove={remove} />
          ))}
        </ul>
      )}
      <div class="foot">
        {items && (
          <p class="small">
            {items.length === 0
              ? "This page has no files."
              : `${items.length} ${items.length === 1 ? "file" : "files"}, ${sizeLabel(total)}.`}
          </p>
        )}
        {input.viewer.can_edit && <code>awiki asset put chart.png --page {id}</code>}
      </div>
    </>
  );
}

const RASTER = /^image\/(png|jpeg|gif|webp|avif)$/;

function FileRow({
  a,
  canEdit,
  remove,
}: {
  a: Asset;
  canEdit: boolean;
  remove: (a: Asset) => Promise<void>;
}) {
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const name = a.filename ?? a.id;
  const url = `/api/v1/assets/${a.id}/content`;
  const unused = (a.use?.versions.length ?? 0) === 0;
  return (
    <li>
      <span class="preview">
        {RASTER.test(a.mime) ? (
          <img src={url} alt="" loading="lazy" />
        ) : (
          <Icon name={a.mime.startsWith("image/") ? "picture" : "file"} size={18} />
        )}
      </span>
      <span class="name">
        <b title={name}>{name}</b>
        <small>
          {sizeLabel(a.size)} · {usedIn(a)}
        </small>
      </span>
      {sure ? (
        <>
          <button
            type="button"
            class="awiki-c-btn"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await remove(a);
              setBusy(false);
              setSure(false);
            }}
          >
            Delete
          </button>
          <button type="button" class="awiki-c-btn" onClick={() => setSure(false)}>
            Keep
          </button>
        </>
      ) : (
        <>
          {canEdit && unused && (
            <button
              type="button"
              class="awiki-icon-btn"
              aria-label={`Delete ${name}`}
              onClick={() => setSure(true)}
            >
              <Icon name="trash" />
            </button>
          )}
          <a class="awiki-icon-btn" aria-label={`Download ${name}`} href={url} download={name}>
            <Icon name="download" />
          </a>
        </>
      )}
    </li>
  );
}
