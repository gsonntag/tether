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
  return /\.(png|jpe?g|gif|webp|svg)$/i.test(name);
}

/** A character a path's name may go on with: a match next to one is part of a longer path. */
const PATH_CHAR = /[\p{L}\p{N}_\-.~/%+]/u;

/** Markdown's escapes undone (`\_` is `_`, `&amp;` is `&`), as the parser hands a source on. */
function unescaped(text: string): string {
  return text
    .replace(/\\([!-/:-@[-`{-~])/g, "$1")
    .replace(/&(amp|lt|gt|quot|#39|#x27);/g, (_, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", "#x27": "'" })[e] ?? "");
}

function occursWhole(text: string, src: string): boolean {
  for (let i = text.indexOf(src); i !== -1; i = text.indexOf(src, i + 1)) {
    const before = i > 0 ? text[i - 1] : "";
    const after = text[i + src.length] ?? "";
    if ((!before || !PATH_CHAR.test(before)) && (!after || !PATH_CHAR.test(after))) return true;
  }
  return false;
}

/**
 * Whether `text` names `src` as a whole: the source as written (or with Markdown's escapes undone),
 * not as the tail or head of a longer path (`/x/home/a.png` doesn't name `/home/a.png`).
 */
export function names(text: string, src: string): boolean {
  if (!src || !text.includes(src.slice(0, 1))) return false;
  if (occursWhole(text, src)) return true;
  if (!text.includes("\\") && !text.includes("&")) return false;
  return occursWhole(unescaped(text), src);
}

/**
 * A message whose text may name images to show: the agent's own replies (the only Markdown in a
 * transcript that shows images). Not what a person typed (a bubble of plain text), a turn another
 * session, a channel or a subagent added, a notice, a tool's output or thinking.
 */
export function mayNameImages(m: Pick<Msg, "role">): boolean {
  return m.role === "assistant";
}

/** Whether a transcript names `src` in the text of a message that may (mayNameImages). */
export function transcriptNames(messages: readonly Msg[], src: string): boolean {
  for (const m of messages) {
    if (!mayNameImages(m)) continue;
    for (const p of m.parts) if (p.type === "text" && names(p.text, src)) return true;
  }
  return false;
}
