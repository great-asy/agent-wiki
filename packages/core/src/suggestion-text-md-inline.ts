/**
 * Inline Markdown for `suggestion-text-md.ts` (D56): what a quote may cover
 * whole (emphasis, strikethrough, code spans, links, autolinks, escapes), what
 * it may never take in (images, raw HTML), and entities decoded. A marker it
 * can't pair stays text.
 */
import { TextBuilder } from "./suggestion-text.js";

const AUTOLINK =
  /^<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+)>/;
const RAW_TAG = /^(?:<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>|<!--[\s\S]*?-->)/;
const PUNCT = /^[!-/:-@[-`{-~]$/;
const SPACE = /\s/;

/** One block's content: characters with their source ranges; line joins are "\n". */
export class Chars {
  c: string[] = [];
  s: number[] = [];
  e: number[] = [];
  add(body: string, from: number, to: number): void {
    for (let i = from; i < to; i++) this.push(body[i] as string, i, i + 1);
  }
  push(ch: string, s: number, e: number): void {
    this.c.push(ch);
    this.s.push(s);
    this.e.push(e);
  }
  get length(): number {
    return this.c.length;
  }
  str(from: number, to: number): string {
    return this.c.slice(from, to).join("");
  }
}

type Token =
  | { t: "unit"; ch: string; from: number; to: number }
  | { t: "delim"; ch: string; len: number; at: number; open: boolean; close: boolean };

const isSpace = (ch: string | undefined) => ch === undefined || SPACE.test(ch);
const isWord = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);

/** Inline content of `chars[lo, hi)`: units go to `b` with `block`, elements and atoms too. */
export function inline(
  b: TextBuilder,
  body: string,
  chars: Chars,
  lo: number,
  hi: number,
  block: number,
) {
  for (const tk of tokens(b, body, chars, lo, hi)) {
    if (tk.t === "unit") b.unit(tk.ch, tk.from, tk.to, block);
    else for (let k = 0; k < tk.len; k++) b.unit(tk.ch, tk.at + k, tk.at + k + 1, block);
  }
}

/** Tokens of `chars[lo, hi)` after emphasis is matched; nested links are parsed recursively. */
function tokens(b: TextBuilder, body: string, cs: Chars, lo: number, hi: number): Token[] {
  const out: Token[] = [];
  const unit = (k: number) =>
    out.push({ t: "unit", ch: cs.c[k] as string, from: cs.s[k] as number, to: cs.e[k] as number });
  let k = lo;
  while (k < hi) {
    const ch = cs.c[k] as string;
    if (ch === "\\" && k + 1 < hi && PUNCT.test(cs.c[k + 1] as string)) {
      b.inline.push({
        start: cs.s[k] as number,
        end: cs.e[k + 1] as number,
        inner: { start: cs.s[k + 1] as number, end: cs.e[k + 1] as number },
      });
      unit(k + 1);
      k += 2;
      continue;
    }
    if (ch === "`") {
      const n = run(cs, k, hi, "`");
      const close = closingTicks(cs, k + n, hi, n);
      if (close >= 0) {
        b.inline.push({
          start: cs.s[k] as number,
          end: cs.e[close + n - 1] as number,
          inner: { start: cs.s[k + n] as number, end: cs.s[close] as number },
        });
        for (let j = k + n; j < close; j++) unit(j);
        k = close + n;
        continue;
      }
      for (let j = 0; j < n; j++) unit(k + j);
      k += n;
      continue;
    }
    if (ch === "[" || (ch === "!" && cs.c[k + 1] === "[")) {
      const at = ch === "!" ? k + 1 : k;
      const link = linkAt(cs, at, hi);
      if (link) {
        const start = cs.s[k] as number;
        const end = cs.e[link.end - 1] as number;
        if (ch === "!") b.atoms.push({ start, end });
        else {
          b.inline.push({
            start,
            end,
            inner: { start: cs.s[at + 1] as number, end: cs.s[link.close] as number },
          });
          out.push(...tokens(b, body, cs, at + 1, link.close));
        }
        k = link.end;
        continue;
      }
    }
    if (ch === "<") {
      const rest = cs.str(k, Math.min(hi, k + 2000));
      const auto = AUTOLINK.exec(rest);
      if (auto) {
        const last = k + auto[0].length - 1;
        b.inline.push({
          start: cs.s[k] as number,
          end: cs.e[last] as number,
          inner: { start: cs.s[k + 1] as number, end: cs.s[last] as number },
        });
        for (let j = k + 1; j < last; j++) unit(j);
        k = last + 1;
        continue;
      }
      const tag = RAW_TAG.exec(rest);
      if (tag) {
        b.atoms.push({ start: cs.s[k] as number, end: cs.e[k + tag[0].length - 1] as number });
        k += tag[0].length;
        continue;
      }
    }
    if (ch === "&") {
      const rest = cs.str(k, Math.min(hi, k + 40));
      const m = /^&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/.exec(rest);
      if (m && cs.e[k + m[0].length - 1] === (cs.s[k] as number) + m[0].length) {
        const sub = new TextBuilder();
        sub.text(m[0], cs.s[k] as number, 0);
        if (sub.units.join("") !== m[0])
          for (let j = 0; j < sub.units.length; j++)
            out.push({
              t: "unit",
              ch: sub.units[j] as string,
              from: sub.from[j] as number,
              to: sub.to[j] as number,
            });
        else for (let j = 0; j < m[0].length; j++) unit(k + j);
        k += m[0].length;
        continue;
      }
    }
    if (ch === "*" || ch === "_" || ch === "~") {
      const n = run(cs, k, hi, ch);
      if (ch === "~" && n < 2) {
        unit(k);
        k++;
        continue;
      }
      const before = k > lo ? cs.c[k - 1] : undefined;
      const after = k + n < hi ? cs.c[k + n] : undefined;
      let open = !isSpace(after);
      let close = !isSpace(before);
      if (ch === "_") {
        open &&= !isWord(before);
        close &&= !isWord(after);
      }
      out.push({ t: "delim", ch, len: n, at: cs.s[k] as number, open, close });
      k += n;
      continue;
    }
    unit(k);
    k++;
  }
  return emphasis(b, out);
}

/** Pairs delimiter runs of the same character and length; the rest stay text. */
function emphasis(b: TextBuilder, list: Token[]): Token[] {
  const stack: number[] = [];
  const matched = new Set<number>();
  list.forEach((tk, n) => {
    if (tk.t !== "delim") return;
    if (tk.close) {
      for (let s = stack.length - 1; s >= 0; s--) {
        const o = list[stack[s] as number] as Extract<Token, { t: "delim" }>;
        if (o.ch === tk.ch && o.len === tk.len) {
          b.inline.push({
            start: o.at,
            end: tk.at + tk.len,
            inner: { start: o.at + o.len, end: tk.at },
          });
          matched.add(stack[s] as number);
          matched.add(n);
          stack.length = s;
          return;
        }
      }
    }
    if (tk.open) stack.push(n);
  });
  return list.filter((_, n) => !matched.has(n));
}

function run(cs: Chars, k: number, hi: number, ch: string): number {
  let n = 0;
  while (k + n < hi && cs.c[k + n] === ch) n++;
  return n;
}

function closingTicks(cs: Chars, from: number, hi: number, n: number): number {
  for (let k = from; k < hi; ) {
    if (cs.c[k] !== "`") {
      k++;
      continue;
    }
    const m = run(cs, k, hi, "`");
    if (m === n) return k;
    k += m;
  }
  return -1;
}

/** `[text](dest)` or `[text][ref]` at `k`: where its text closes and where it ends. */
function linkAt(cs: Chars, k: number, hi: number): { close: number; end: number } | null {
  let depth = 0;
  let close = -1;
  for (let j = k; j < hi; j++) {
    const ch = cs.c[j];
    if (ch === "\\") j++;
    else if (ch === "`") {
      const n = run(cs, j, hi, "`");
      const c = closingTicks(cs, j + n, hi, n);
      j = c >= 0 ? c + n - 1 : j + n - 1;
    } else if (ch === "[") depth++;
    else if (ch === "]" && --depth === 0) {
      close = j;
      break;
    }
  }
  if (close < 0) return null;
  const opener = cs.c[close + 1];
  const shut = opener === "(" ? ")" : opener === "[" ? "]" : null;
  if (!shut) return null;
  let paren = 0;
  for (let j = close + 1; j < hi; j++) {
    const ch = cs.c[j];
    if (ch === "\\") j++;
    else if (ch === opener) paren++;
    else if (ch === shut && --paren === 0) return { close, end: j + 1 };
  }
  return null;
}
