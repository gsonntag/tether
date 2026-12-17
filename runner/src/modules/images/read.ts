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
// - an image by its bytes (PNG, JPEG, GIF, WebP, or a document whose first element is <svg>),
//   whatever its name says, framed as one from start to end (sniffImage, framed): anything else
//   answers `notImage` and none of its bytes;
// - at most LOCAL_IMAGE_MAX bytes, LOCAL_IMAGE_CHUNK per answer. Every chunk is checked afresh,
//   bytes included, and must be of the same file as the first (`version`).
// Never writes. Opens, stats and readlinks are waited on 5 s at most (the files module's `timed`).

import { constants, existsSync, type Stats } from "node:fs";
import { open, readlink, realpath, stat, type FileHandle } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { LOCAL_IMAGE_CHUNK, LOCAL_IMAGE_MAX, localTarget, namedSources, type LocalImageRead } from "../../../../shared/localImages";
import type { Msg } from "../../../../shared/transcript";
import { timed } from "../files/fs";

const PROC_FD = process.platform === "linux" && existsSync("/proc/self/fd");
/** Bytes looked at to tell what an image is (an SVG's first element may come after a long comment). */
const SNIFF_BYTES = 64 * 1024;
/** Where no image is: the kernel's own files. */
const SYSTEM = ["/proc", "/sys", "/dev"];

export const NOT_NAMED = "That image isn't named in this session's messages.";
export const NOT_A_PATH = "That isn't a path on this computer.";

const inSystem = (p: string) => SYSTEM.some((d) => p === d || p.startsWith(d + "/"));

/** The image type its first bytes say, if they are one this shows (the whole file's framing is checked too: framed). */
export function sniffImage(b: Buffer): string | undefined {
  if (b.length >= 16 && b.subarray(0, 8).equals(PNG_SIGNATURE) && b.subarray(12, 16).toString("latin1") === "IHDR") return "image/png";
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff && jpegHead(b)) return "image/jpeg";
  const head = b.subarray(0, 12).toString("latin1");
  if (b.length >= 13 && (head.startsWith("GIF87a") || head.startsWith("GIF89a"))) return "image/gif";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP" && /^VP8[ LX]$/.test(b.subarray(12, 16).toString("latin1"))) return "image/webp";
  if (isSvg(b)) return "image/svg+xml";
  return undefined;
}

const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const PNG_END = Buffer.from("0000000049454e44ae426082", "hex");

/** A JPEG's segments, from its start to its image data (SOS), each where its length says. */
function jpegHead(b: Buffer): boolean {
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return false;
    const marker = b[i + 1]!;
    if (marker === 0xff) {
      i++;
      continue;
    }
    if (marker === 0xda) return true;
    // Markers without a length: none may come before SOS but these.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    if (marker < 0xc0 || marker === 0xd8 || marker === 0xd9) return false;
    const len = b.readUInt16BE(i + 2);
    if (len < 2) return false;
    i += 2 + len;
  }
  // Only a head cut short (SNIFF_BYTES) may end before SOS: what was there was well formed.
  return b.length >= SNIFF_BYTES;
}

/**
 * The file ends as an image of that type does: a PNG with IEND, a GIF with its trailer, a JPEG
 * with EOI (end padding aside), a WebP's RIFF size its own. So a file that merely starts like an
 * image isn't one. (SVG is text: its start says enough.)
 */
async function framed(fh: FileHandle, mime: string, size: number, head: Buffer): Promise<boolean> {
  if (mime === "image/svg+xml") return true;
  if (mime === "image/webp") return head.readUInt32LE(4) + 8 === size || head.readUInt32LE(4) + 9 === size;
  const tail = await readAt(fh, Math.max(0, size - 64), Math.min(size, 64));
  if (mime === "image/png") return tail.subarray(-12).equals(PNG_END);
  if (mime === "image/gif") return tail[tail.length - 1] === 0x3b;
  // JPEG: EOI, then at most some padding (zeros, 0xFF, white space) that some writers leave.
  let end = tail.length;
  while (end > 0 && (tail[end - 1] === 0 || tail[end - 1] === 0xff || tail[end - 1] === 0x0a || tail[end - 1] === 0x0d || tail[end - 1] === 0x20)) end--;
  return end >= 2 && tail[end - 2] === 0xff && tail[end - 1] === 0xd9;
}

/**
 * An SVG document: text whose first element is <svg>, after only a BOM, white space, an XML
 * declaration, comments, processing instructions and a doctype. (Text that merely has "<svg" in it
 * somewhere, an HTML page say, isn't one.)
 */
function isSvg(b: Buffer): boolean {
  if (b.includes(0)) return false;
  let s: string;
  try {
    s = new TextDecoder("utf-8", { fatal: true }).decode(b.subarray(0, SNIFF_BYTES), { stream: true });
  } catch {
    return false;
  }
  s = s.replace(/^﻿/, "");
  for (;;) {
    const t = s.replace(/^\s+/, "");
    const skip = /^<\?[\s\S]*?\?>/.exec(t) ?? /^<!--[\s\S]*?-->/.exec(t) ?? /^<!DOCTYPE[^>[]*(\[[\s\S]*?\])?\s*>/i.exec(t);
    if (!skip) return /^<svg[\s>/]/i.test(t);
    s = t.slice(skip[0].length);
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
    const head = await readAt(fh, 0, Math.min(st.size, SNIFF_BYTES));
    const mime = sniffImage(head);
    if (!mime || !(await framed(fh, mime, st.size, head))) return { kind: "notImage", path };
    const version = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
    if (offset > 0 && a.version !== version) throw new Error("The image changed while it loaded.");
    if (offset >= st.size && st.size > 0) throw new Error("That's past the image's end.");
    const data = offset === 0 && st.size <= head.length ? head : await readAt(fh, offset, Math.min(LOCAL_IMAGE_CHUNK, st.size - offset));
    return { kind: "image", mime, size: st.size, offset, data: data.subarray(0, LOCAL_IMAGE_CHUNK).toString("base64"), version, path };
  } finally {
    await fh.close().catch(() => {});
  }
}
