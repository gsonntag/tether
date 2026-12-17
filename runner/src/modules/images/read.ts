// Reading an image an agent's reply names by a path on this computer (SPEC §10 "Images on the
// runner"), for a browser that isn't here. What's read, and only that:
// - the source must be a path (shared/localImages.ts localTarget) that is exactly the destination
//   of a Markdown image or link in the text of one of the session's agent replies (namedSources:
//   not a path merely mentioned, nor in code, a tool's output, or a message another session or a
//   channel added), so the op can't be pointed at any other file;
// - the file itself, never a link: opened O_NOFOLLOW | O_NONBLOCK (a FIFO never blocks), then it
//   must be a regular file, and where the handle really is (Linux: /proc/self/fd/N; elsewhere the
//   path resolved again, the same file) must not be /proc, /sys or /dev. Folders on the way may be
//   links (macOS's /tmp is one);
// - an image by its bytes (PNG, JPEG, GIF or WebP; never SVG, a document), whatever its name says,
//   well formed from start to end with the image data its format requires (imageType: the whole
//   file is read and checked, and its chunks served from those very bytes): anything else answers
//   `notImage` and none of its bytes;
// - at most LOCAL_IMAGE_MAX bytes, LOCAL_IMAGE_CHUNK per answer. Every chunk is checked afresh,
//   bytes included, and must be of the same file as the first (`version`).
// Never writes. Opens, stats and readlinks are waited on 5 s at most (the files module's `timed`).
// At most READS_MAX whole files are read at once (WAITING_MAX more wait; beyond that it's BUSY),
// and requests for a file being read wait for that read.

import { constants, existsSync, type Stats } from "node:fs";
import { open, readlink, realpath, stat, type FileHandle } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { LOCAL_IMAGE_CHUNK, LOCAL_IMAGE_MAX, localTarget, namedSources, type LocalImageRead } from "../../../../shared/localImages";
import type { Msg } from "../../../../shared/transcript";
import { timed } from "../files/fs";

const PROC_FD = process.platform === "linux" && existsSync("/proc/self/fd");
/** Where no image is: the kernel's own files. */
const SYSTEM = ["/proc", "/sys", "/dev"];

export const NOT_NAMED = "That image isn't named in this session's messages.";
export const NOT_A_PATH = "That isn't a path on this computer.";

const inSystem = (p: string) => SYSTEM.some((d) => p === d || p.startsWith(d + "/"));

/**
 * The image type a whole file is, if it's one this shows: not just its first bytes, its structure
 * from start to end. A PNG's chunks from IHDR to IEND at the end; a JPEG's segments to its image
 * data, and EOI at the end (padding aside); a GIF's blocks to its trailer at the end; a WebP's RIFF
 * chunks filling its size; each with the image data its format requires (PNG IDAT, a JPEG frame,
 * a GIF image, a WebP bitstream). (What an image carries inside, its pixels or metadata, is the
 * image's: a well-formed image is one.)
 */
export function imageType(b: Buffer): string | undefined {
  if (png(b)) return "image/png";
  if (jpeg(b)) return "image/jpeg";
  if (gif(b)) return "image/gif";
  if (webp(b)) return "image/webp";
  // No SVG: it's a document (scripts, links) whose well-formedness this can't vouch for.
  return undefined;
}
/** For the tests. */
export const sniffImage = imageType;

const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
/** More chunks, blocks or segments than any real image has: a file built to make the walk slow. */
const PIECES_MAX = 100_000;
const fourCC = (b: Buffer, at: number) => /^[A-Za-z0-9 ]{4}$/.test(b.toString("latin1", at, at + 4));

function png(b: Buffer): boolean {
  if (b.length < 8 + 25 + 12 || !b.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  let at = 8;
  let data = false;
  for (let n = 0; n < PIECES_MAX && at + 12 <= b.length; n++) {
    const len = b.readUInt32BE(at);
    const type = b.toString("latin1", at + 4, at + 8);
    if (!/^[A-Za-z]{4}$/.test(type) || len > 0x7fffffff) return false;
    if (n === 0 && (type !== "IHDR" || len !== 13)) return false;
    if (n > 0 && type === "IHDR") return false;
    const next = at + 12 + len;
    if (next > b.length) return false;
    if (type === "IDAT" && len > 0) data = true;
    if (type === "IEND") return data && len === 0 && next === b.length;
    at = next;
  }
  return false;
}

function jpeg(b: Buffer): boolean {
  if (b.length < 6 || b[0] !== 0xff || b[1] !== 0xd8) return false;
  let i = 2;
  let sos = false;
  let frame = false;
  for (let n = 0; n < PIECES_MAX && i + 4 <= b.length; n++) {
    if (b[i] !== 0xff) return false;
    const marker = b[i + 1]!;
    if (marker === 0xff) {
      i++;
      continue;
    }
    // Markers without a length: none may come before SOS but these.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    if (marker < 0xc0 || marker === 0xd8 || marker === 0xd9) return false;
    const len = b.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > b.length) return false;
    // A frame header (SOF0–SOF15 but DHT, JPG and DAC), with its size and components, before the scan.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (len < 11 || b.readUInt16BE(i + 5) === 0 || b.readUInt16BE(i + 7) === 0 || len !== 8 + 3 * b[i + 9]!) return false;
      frame = true;
    }
    if (marker === 0xda) {
      if (!frame || len < 8 || len !== 6 + 2 * b[i + 4]!) return false;
      sos = true;
      i += 2 + len;
      break;
    }
    i += 2 + len;
  }
  // Image data after the scan's header, then EOI.
  if (!sos || i >= b.length - 2) return false;
  // EOI at the end, then at most some padding (zeros, 0xFF, white space) that some writers leave.
  let end = b.length;
  while (end > i && (b[end - 1] === 0 || b[end - 1] === 0xff || b[end - 1] === 0x0a || b[end - 1] === 0x0d || b[end - 1] === 0x20) && b.length - end < 4096) end--;
  return end >= 2 && b[end - 2] === 0xff && b[end - 1] === 0xd9;
}

function gif(b: Buffer): boolean {
  const sig = b.toString("latin1", 0, 6);
  if (b.length < 14 || (sig !== "GIF87a" && sig !== "GIF89a")) return false;
  let i = 13;
  const table = (packed: number) => (packed & 0x80 ? 3 * 2 ** ((packed & 7) + 1) : 0);
  i += table(b[10]!);
  const subBlocks = () => {
    for (let n = 0; n < PIECES_MAX; n++) {
      if (i >= b.length) return false;
      const size = b[i++]!;
      if (size === 0) return true;
      i += size;
    }
    return false;
  };
  let images = 0;
  for (let n = 0; n < PIECES_MAX; n++) {
    if (i >= b.length) return false;
    const kind = b[i]!;
    if (kind === 0x3b) return images > 0 && i === b.length - 1;
    if (kind === 0x21) {
      i += 2;
      if (!subBlocks()) return false;
    } else if (kind === 0x2c) {
      if (i + 10 > b.length) return false;
      if (b.readUInt16LE(i + 5) === 0 || b.readUInt16LE(i + 7) === 0) return false;
      const packed = b[i + 9]!;
      i += 10 + table(packed);
      // The LZW code size, then image data.
      if (i >= b.length || b[i]! < 2 || b[i]! > 11) return false;
      i++;
      if (i >= b.length || b[i] === 0) return false;
      if (!subBlocks()) return false;
      images++;
    } else return false;
  }
  return false;
}

function webp(b: Buffer): boolean {
  if (b.length < 20 || b.toString("latin1", 0, 4) !== "RIFF" || b.toString("latin1", 8, 12) !== "WEBP") return false;
  const end = 8 + b.readUInt32LE(4);
  if (end !== b.length && end + 1 !== b.length) return false;
  if (!/^VP8[ LX]$/.test(b.toString("latin1", 12, 16))) return false;
  let at = 12;
  let bitstream = false;
  for (let n = 0; n < PIECES_MAX && at < end; n++) {
    if (at + 8 > end || !fourCC(b, at)) return false;
    const type = b.toString("latin1", at, at + 4);
    const len = b.readUInt32LE(at + 4);
    if (at + 8 + len > end) return false;
    // A lossy frame starts with its start code; a lossless one with its signature byte.
    if (type === "VP8 " && len >= 10 && b[at + 11] === 0x9d && b[at + 12] === 0x01 && b[at + 13] === 0x2a) bitstream = true;
    if (type === "VP8L" && len >= 5 && b[at + 8] === 0x2f) bitstream = true;
    if (type === "ANMF" && len > 16) bitstream = true;
    at += 8 + len + (len & 1);
  }
  return bitstream && (at === end || at === end + 1);
}

/**
 * Files looked at lately, by version (device, inode, size, mtime) and path: the bytes that were
 * checked and their type (null: no image), so an image's chunks come from the bytes that were
 * checked, never from what's on disk now. Kept HELD_MS, HELD_BYTES in all.
 */
const held = new Map<string, { mime: string | null; bytes?: Buffer; at: number }>();
const HELD_MS = 60_000;
const HELD_BYTES = 64 * 1024 * 1024;
function hold(key: string, v: { mime: string | null; bytes?: Buffer; at: number }) {
  held.delete(key);
  held.set(key, v);
  let total = 0;
  for (const [k, e] of [...held].reverse()) {
    total += e.bytes?.length ?? 0;
    if (total > HELD_BYTES || Date.now() - e.at > HELD_MS) held.delete(k);
  }
}

/** Whole-file reads at once (each up to LOCAL_IMAGE_MAX in memory), and how many may wait for one. */
const READS_MAX = 2;
const WAITING_MAX = 32;
export const BUSY = "Too many images are loading from this computer: try again in a moment.";
let reading = 0;
const waiting: (() => void)[] = [];
/** Reads going on now, by file (version and path): a second request for one waits for it. */
const inFlight = new Map<string, Promise<{ mime: string | null; bytes?: Buffer; at: number }>>();
/** For the tests: how many whole files were read. */
export const stats = { wholeReads: 0 };

/** `f` in one of READS_MAX slots, waiting for one (at most WAITING_MAX wait; more are refused). */
export async function inSlot<T>(f: () => Promise<T>): Promise<T> {
  if (reading >= READS_MAX) {
    if (waiting.length >= WAITING_MAX) throw new Error(BUSY);
    // The slot is handed over by the one leaving it (no one can take it in between).
    await new Promise<void>((go) => waiting.push(go));
  } else reading++;
  try {
    return await f();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else reading--;
  }
}

const errno = (e: unknown) => (e as NodeJS.ErrnoException).code;

/** Up to `n` bytes from `at`. */
async function readAt(fh: FileHandle, at: number, n: number): Promise<Buffer> {
  const buf = Buffer.alloc(n);
  let got = 0;
  while (got < n) {
    const { bytesRead } = await fh.read(buf, got, n - got, at + got);
    if (!bytesRead) break;
    got += bytesRead;
  }
  return buf.subarray(0, got);
}

/** Where an open handle really is; throws when it's the kernel's files or (not Linux) it moved meanwhile. */
async function placeOf(fh: FileHandle, path: string, st: Stats): Promise<string> {
  if (process.platform === "linux") {
    if (!PROC_FD) throw new Error("Images can't be read here: /proc isn't mounted, so where a file really is can't be checked.");
    const at = (await timed(readlink(`/proc/self/fd/${fh.fd}`))).replace(/ \(deleted\)$/, "");
    if (inSystem(at)) throw new Error("That isn't an image file.");
    return at;
  }
  const again = await timed(realpath(path)).catch(() => "");
  const now = again && (await timed(stat(again)).catch(() => undefined));
  if (!again || !now || now.ino !== st.ino || now.dev !== st.dev) throw new Error("It changed while it was opened.");
  if (inSystem(again)) throw new Error("That isn't an image file.");
  return again;
}

/** The paths a source may be, in order: as written, then with %XX decoded (a Markdown-encoded name). */
export function candidates(src: string, folder: string, home: string): string[] {
  const t = localTarget(src);
  if (!t) return [];
  const at = (p: string) => (t.form === "home" ? resolve(home, p) : t.form === "relative" ? resolve(folder, p) : resolve(p));
  const out = [at(t.path)];
  if (t.form !== "file" && /%[0-9a-f]{2}/i.test(t.path)) {
    try {
      const d = decodeURIComponent(t.path);
      // eslint-disable-next-line no-control-regex -- %00 and friends name nothing
      if (!/[\x00-\x1f\x7f]/.test(d)) out.push(at(d));
    } catch {}
  }
  return out.filter((p) => isAbsolute(p));
}

export interface ReadArgs {
  src: unknown;
  /** the session's folder (a relative source is under it) */
  folder: string;
  /** this computer's home folder (`~/`) */
  home: string;
  /** the session's transcript */
  messages: readonly Msg[];
  /** its replies' link and image destinations (namedSources), when already known */
  named?: ReadonlySet<string>;
  offset?: unknown;
  /** the first chunk's `version`, for every later one */
  version?: unknown;
}

/** The image a session's messages name at `src`, one chunk of it from `offset`. */
export async function readLocalImage(a: ReadArgs): Promise<LocalImageRead> {
  if (typeof a.src !== "string" || !localTarget(a.src)) throw new Error(NOT_A_PATH);
  const src = a.src.trim();
  const named = a.named ?? namedSources(a.messages);
  if (!named.has(a.src) && !named.has(src)) throw new Error(NOT_NAMED);
  const offset = typeof a.offset === "number" && Number.isSafeInteger(a.offset) && a.offset >= 0 ? a.offset : 0;
  if (offset % LOCAL_IMAGE_CHUNK) throw new Error("That offset isn't a chunk's.");
  if (offset > 0 && typeof a.version !== "string") throw new Error("A later chunk needs the first one's version.");
  const paths = candidates(src, a.folder, a.home);
  if (!paths.length) throw new Error(NOT_A_PATH);
  let fh: FileHandle | undefined;
  let path = paths[0]!;
  for (const p of paths) {
    try {
      fh = await timed(open(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK), undefined, (h) => h.close().catch(() => {}));
      path = p;
      break;
    } catch (e) {
      const code = errno(e);
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      if (code === "ELOOP") throw new Error("That's a link: only an image file itself is shown.");
      if (code === "EACCES" || code === "EPERM") throw new Error("Not allowed to read it.");
      if (code === "ENAMETOOLONG") throw new Error("That path is too long.");
      throw e instanceof Error ? e : new Error(String(e));
    }
  }
  if (!fh) return { kind: "missing", path };
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error("That isn't a file.");
    await placeOf(fh, path, st);
    if (st.size > LOCAL_IMAGE_MAX) return { kind: "tooBig", size: st.size, max: LOCAL_IMAGE_MAX, path };
    const version = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
    if (offset > 0 && a.version !== version) throw new Error("The image changed while it loaded.");
    if (offset >= st.size && st.size > 0) throw new Error("That's past the image's end.");
    // The whole file (at most LOCAL_IMAGE_MAX) is read and checked, and its chunks served from
    // those bytes: a file rewritten meanwhile (even to the same size and mtime) can't slip through.
    const key = `${version}\u0000${path}`;
    let got = held.get(key);
    if (!got || Date.now() - got.at > HELD_MS) {
      const handle = fh;
      let p = inFlight.get(key);
      if (!p) {
        p = inSlot(async () => {
          stats.wholeReads++;
          const bytes = await readAt(handle, 0, st.size);
          const mime = (bytes.length === st.size && imageType(bytes)) || null;
          const v = { mime, ...(mime ? { bytes } : {}), at: Date.now() };
          hold(key, v);
          return v;
        }).finally(() => inFlight.delete(key));
        inFlight.set(key, p);
      }
      got = await p;
    }
    if (!got.mime || !got.bytes) return { kind: "notImage", path };
    const mime = got.mime;
    const data = got.bytes.subarray(offset, offset + Math.min(LOCAL_IMAGE_CHUNK, st.size - offset));
    return { kind: "image", mime, size: st.size, offset, data: data.toString("base64"), version, path };
  } finally {
    await fh.close().catch(() => {});
  }
}
