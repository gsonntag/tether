// Images a reply names by a path on its runner (SPEC §10 "Images on the runner"), fetched from the
// runner (`localImage`, chunk by chunk) and kept per session: a row scrolled away and back, or the
// same image twice, doesn't read it again. Raster images become blob: URLs; an SVG becomes a data:
// URL, so even opened on its own (a new tab) its scripts never run as the app (a data: URL has no
// origin; a blob: URL would have the app's).

import { LOCAL_IMAGE_CHUNK, type LocalImageRead } from "../../shared/localImages";

export type LocalImage =
  | { ok: true; url: string; mime: string; size: number; path: string }
  | { ok: false; why: "missing"; path: string }
  | { ok: false; why: "tooBig"; size: number; max: number; path: string }
  | { ok: false; why: "notImage"; path: string }
  | { ok: false; why: "error"; error: string };

type Read = (args: { sessionId: string; src: string; offset?: number; version?: string }) => Promise<LocalImageRead>;

/** At most this many images are kept; the oldest goes first (its blob URL released). */
const KEEP = 120;
const cache = new Map<string, Promise<LocalImage>>();
const keyOf = (runnerId: string, sessionId: string, src: string) => `${runnerId}\u0000${sessionId}\u0000${src}`;

function b64Bytes(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Every chunk, of one version; a file that changed meanwhile is read again once. */
async function fetchWhole(read: Read, sessionId: string, src: string, again = true): Promise<LocalImage> {
  const first = await read({ sessionId, src });
  if (first.kind === "missing" || first.kind === "notImage") return { ok: false, why: first.kind, path: first.path };
  if (first.kind === "tooBig") return { ok: false, why: "tooBig", size: first.size, max: first.max, path: first.path };
  const chunks = [first.data];
  try {
    for (let at = first.offset + LOCAL_IMAGE_CHUNK; at < first.size; at += LOCAL_IMAGE_CHUNK) {
      const r = await read({ sessionId, src, offset: at, version: first.version });
      if (r.kind !== "image" || r.version !== first.version || r.mime !== first.mime) throw new Error("The image changed while it loaded.");
      chunks.push(r.data);
    }
  } catch (e) {
    if (again && /changed/.test(String((e as Error)?.message ?? e))) return fetchWhole(read, sessionId, src, false);
    throw e;
  }
  // Every chunk but the last is a multiple of 3 bytes: their base64 joins into the whole's.
  const url = first.mime === "image/svg+xml" ? `data:image/svg+xml;base64,${chunks.join("")}` : URL.createObjectURL(new Blob(chunks.map(b64Bytes), { type: first.mime }));
  return { ok: true, url, mime: first.mime, size: first.size, path: first.path };
}

/**
 * The image `src` names in a session's reply, read once per session (a failure to reach the runner
 * isn't kept: the next look tries again). `fresh` reads it again (Retry).
 */
export function loadLocalImage(read: Read, runnerId: string, sessionId: string, src: string, fresh = false): Promise<LocalImage> {
  const key = keyOf(runnerId, sessionId, src);
  if (fresh) forget(key);
  const had = cache.get(key);
  if (had) {
    // Most recently used last.
    cache.delete(key);
    cache.set(key, had);
    return had;
  }
  const p = fetchWhole(read, sessionId, src).catch((e: unknown): LocalImage => {
    if (cache.get(key) === p) cache.delete(key);
    return { ok: false, why: "error", error: e instanceof Error ? e.message : String(e) };
  });
  cache.set(key, p);
  while (cache.size > KEEP) forget(cache.keys().next().value!);
  return p;
}

function forget(key: string) {
  const p = cache.get(key);
  cache.delete(key);
  void p?.then((r) => r.ok && r.url.startsWith("blob:") && URL.revokeObjectURL(r.url));
}

/** Tests: start empty. */
export function clearLocalImages() {
  for (const k of [...cache.keys()]) forget(k);
}
