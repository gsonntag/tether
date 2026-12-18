// Images an agent's reply names by a path on its runner (SPEC §10 "Images on the runner"): Markdown
// like `![logo](/home/me/out/logo.png)`, `![](file:///…)`, `![](~/shots/a.png)` or a path relative
// to the session's folder. The browser isn't on that computer, so the runner reads the file for it
// (the images module's `localImage`), and only a file a reply of that session names, only an
// image by its bytes, only up to LOCAL_IMAGE_MAX. This file says which sources are such paths and
// whether a transcript's text names one, for the web and the runner alike.

import type { Msg } from "./transcript";

/** The largest image read (bytes). */
export const LOCAL_IMAGE_MAX = 15 * 1024 * 1024;
/** Bytes per `localImage` answer: base64 of it stays well under a frame (shared/limits.ts FRAME_BYTES_MAX). A multiple of 3, so the chunks' base64 joins into one. */
export const LOCAL_IMAGE_CHUNK = 768 * 1024;
/** The types shown (never SVG: a document, with scripts and links, not just an image). */
export const LOCAL_IMAGE_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];
/** A longer source isn't looked at. */
export const LOCAL_SRC_MAX = 4096;

/** What `localImage` answers. `version` names the file as it was read (its chunks must agree). */
export type LocalImageRead =
  | { kind: "image"; mime: string; size: number; offset: number; data: string; version: string; path: string }
  | { kind: "missing"; path: string }
  | { kind: "tooBig"; size: number; max: number; path: string }
  | { kind: "notImage"; path: string };

/**
 * Where a source points on the runner: `absolute` and `file` paths as they are, `home` under the
 * runner's home folder (`~/…`, the rest given), `relative` under the session's folder.
 */
export type LocalTarget = { form: "absolute" | "file" | "home" | "relative"; path: string };

/**
 * The runner path an image or link source names, or undefined when it's a URL (http(s), mailto,
 * data, …), a `//host` URL, a fragment or query only, `~user`, or odd (control characters, too long).
 */
export function localTarget(src: unknown): LocalTarget | undefined {
  if (typeof src !== "string") return undefined;
  const s = src.trim();
  // eslint-disable-next-line no-control-regex -- a path with a control character in it isn't one
  if (!s || s.length > LOCAL_SRC_MAX || /[\x00-\x1f\x7f]/.test(s)) return undefined;
  if (/^file:/i.test(s)) {
    let u: URL;
    try {
      u = new URL(s);
    } catch {
      return undefined;
    }
    if (u.host && u.hostname !== "localhost") return undefined;
    let path: string;
    try {
      path = decodeURIComponent(u.pathname);
    } catch {
      return undefined;
    }
    // eslint-disable-next-line no-control-regex -- %00 and the like decode to nothing usable
    if (!path.startsWith("/") || /[\x00-\x1f\x7f]/.test(path)) return undefined;
    return { form: "file", path };
  }
  // Any other scheme (and "C:" too: no Windows paths here).
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return undefined;
  if (s.startsWith("//") || s.startsWith("#") || s.startsWith("?")) return undefined;
  if (s.startsWith("/")) return { form: "absolute", path: s };
  if (s.startsWith("~")) return s.startsWith("~/") && s.length > 2 ? { form: "home", path: s.slice(2) } : undefined;
  return { form: "relative", path: s };
}

/** Names an image by its extension (a link to one opens it as an image; anything else stays a link). */
export function isImageName(path: string): boolean {
  const name = path.replace(/[?#].*$/, "");
  return /\.(png|jpe?g|gif|webp)$/i.test(name);
}

/** Markdown's escapes undone (`\_` is `_`, `&amp;` is `&`), as the parser hands a destination on. */
function unescaped(text: string): string {
  return text
    .replace(/\\([!-/:-@[-`{-~])/g, "$1")
    .replace(/&(amp|lt|gt|quot|#39|#x27);/g, (_, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", "#x27": "'" })[e] ?? "");
}

/** An inline link's or image's destination: `](<a b.png>)` or `](a.png "title")` (a pair of parentheses and escapes inside). */
const INLINE = /\]\([ \t]*(?:<([^<>\n]*)>|((?:[^\s()\\]|\\.|\((?:[^\s()\\]|\\.)*\))+))/g;
/** A link reference definition's: `[logo]: /a.png` (for `![x][logo]`). */
const DEFINITION = /^ {0,3}\[[^\]\n]+\]:[ \t]*\n?[ \t]*(?:<([^<>\n]*)>|(\S+))/gm;

/** Escaped: an odd number of backslashes before `i`. */
function escapedAt(text: string, i: number): boolean {
  let n = 0;
  while (i - 1 - n >= 0 && text[i - 1 - n] === "\\") n++;
  return n % 2 === 1;
}

/** The `]` at `close` ends link text: not escaped, with its `[` before it in the same paragraph (brackets balanced between). */
function opened(text: string, close: number): boolean {
  if (escapedAt(text, close)) return false;
  let depth = 0;
  for (let i = close - 1; i >= 0 && close - i <= 4000; i--) {
    const c = text[i];
    if (c === "\n" && text[i - 1] === "\n") return false;
    if ((c !== "[" && c !== "]") || escapedAt(text, i)) continue;
    if (c === "]") depth++;
    else if (depth === 0) return true;
    else depth--;
  }
  return false;
}

/**
 * The destinations of the links and images Markdown `text` has (inline, and reference
 * definitions), as the parser hands them on (escapes undone) and as written. Not a path that's
 * merely mentioned in the prose, nor anything in code.
 */
export function destinations(text: string): string[] {
  if (!text.includes("](") && !text.includes("]:")) return [];
  // Code shows as code: no image or link in it.
  text = text.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*$|(?![\s\S]))/gm, "").replace(/(`+)[^`][\s\S]*?\1/g, "");
  const out: string[] = [];
  for (const re of [INLINE, DEFINITION]) {
    for (const m of text.matchAll(re)) {
      // An inline one's `]` closes a `[` (neither escaped), as the parser's link text does.
      if (re === INLINE && !opened(text, m.index)) continue;
      const d = (m[1] ?? m[2] ?? "").trim();
      if (!d) continue;
      out.push(d);
      const u = unescaped(d);
      if (u !== d) out.push(u);
    }
  }
  return out;
}

/**
 * A message whose text may name images to show: the agent's own replies (the only Markdown in a
 * transcript that shows images). Not what a person typed (a bubble of plain text), a turn another
 * session, a channel or a subagent added, a notice, a tool's output or thinking.
 */
export function mayNameImages(m: Pick<Msg, "role">): boolean {
  return m.role === "assistant";
}

/**
 * Every link and image destination in the text of the messages that may name images
 * (mayNameImages). `known`: each text part's, kept (a part is replaced, never changed, when its
 * text does), so a transcript isn't parsed again for every request.
 */
export function namedSources(messages: readonly Msg[], known?: WeakMap<object, string[]>): Set<string> {
  const out = new Set<string>();
  for (const m of messages) {
    if (!mayNameImages(m)) continue;
    for (const p of m.parts) {
      if (p.type !== "text") continue;
      let ds = known?.get(p);
      if (!ds) {
        ds = destinations(p.text);
        known?.set(p, ds);
      }
      for (const d of ds) out.add(d);
    }
  }
  return out;
}

/** Whether a link or image of a reply in the transcript has `src` as its destination, exactly. */
export function transcriptNames(messages: readonly Msg[], src: string): boolean {
  return namedSources(messages).has(src);
}
