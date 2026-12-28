/**
 * Conflict marker lines left in a resolved body (D55): the one rule both
 * `awiki proposal accept --file` and the reader's "Publish merge" use to
 * refuse a body that still has them, so the browser and the CLI agree.
 */

const OPEN = /^<{7}(?: |$)/;
const MIDDLE = /^={7}$/;
const CLOSE = /^>{7}(?: |$)/;

/**
 * 1-based lines of `text` that are conflict markers as a merge writes them
 * (`<<<<<<< target vN`, `=======`, `>>>>>>> proposal … vN`). A `=======` line
 * counts only after a `<<<<<<<` line: alone it is a Markdown heading underline.
 */
export function conflictMarkerLines(text: string): number[] {
  const found: number[] = [];
  let opened = false;
  text.split(/\r?\n/).forEach((l, i) => {
    if (OPEN.test(l)) opened = true;
    if (OPEN.test(l) || CLOSE.test(l) || (opened && MIDDLE.test(l))) found.push(i + 1);
  });
  return found;
}

/** `lines` as a message names them: the first five, then "…". */
export const markerLinesText = (lines: readonly number[]) =>
  `line${lines.length === 1 ? "" : "s"} ${lines.slice(0, 5).join(", ")}${lines.length > 5 ? ", …" : ""}`;
