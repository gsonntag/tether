// The images module against real temporary files: only a path the session's replies name (as a
// whole), only an image by its bytes, never through a link at the
// end, never the kernel's files, a FIFO doesn't block, the size cap, and chunks of one version.

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { LOCAL_IMAGE_CHUNK, LOCAL_IMAGE_MAX, type LocalImageRead } from "../../../../shared/localImages";
import type { Msg } from "../../../../shared/transcript";
import { EventBus } from "../../core/bus";
import { OpRegistry } from "../../core/ops";
import { imagesModule } from ".";
import { BUSY, inSlot, NOT_A_PATH, NOT_NAMED, readLocalImage, sniffImage, stats } from "./read";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
/** A PNG chunk, its CRC and all. */
const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "latin1"), data])) >>> 0);
  return Buffer.concat([len, Buffer.from(type, "latin1"), data, crc]);
};
/** A 1×1 RGBA PNG. */
const PNG = Buffer.concat([
  Buffer.from("89504e470d0a1a0a", "hex"),
  chunk("IHDR", Buffer.from("0000000100000001080600000000", "hex").subarray(0, 13)),
  chunk("IDAT", deflateSync(Buffer.from([0, 255, 0, 0, 255]))),
  chunk("IEND", Buffer.alloc(0)),
]);

function world() {
  const base = mkdtempSync(join(tmpdir(), "tether-images-"));
  dirs.push(base);
  const home = join(base, "home");
  const proj = join(home, "proj");
  mkdirSync(join(proj, "shots"), { recursive: true });
  writeFileSync(join(home, "secret.png"), PNG);
  writeFileSync(join(home, "a b.png"), PNG);
  writeFileSync(join(proj, "shots", "f.png"), PNG);
  writeFileSync(join(proj, "notes.png"), "TOKEN=abc, not an image\n");
  writeFileSync(join(proj, "page.svg"), "<html><body>TOKEN=abc <svg></svg></body></html>");
  writeFileSync(join(proj, "pic.svg"), '<?xml version="1.0"?>\n<!-- made by hand -->\n<!DOCTYPE svg>\n<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  writeFileSync(join(proj, "secret.txt"), "TOKEN=abc\n");
  symlinkSync(join(home, "secret.png"), join(proj, "link.png"));
  symlinkSync(join(proj, "secret.txt"), join(proj, "textlink.png"));
  symlinkSync(join(proj, "shots"), join(proj, "shotlink"));
  return { base, home, proj };
}

let n = 0;
const msg = (role: Msg["role"], text: string, extra: Partial<Msg> = {}): Msg => ({ id: `m${n++}`, role, ts: 0, parts: [{ type: "text", text }], ...extra });
const said = (text: string) => [msg("assistant", text)];

const read = (w: ReturnType<typeof world>, src: string, messages: Msg[], more: { offset?: unknown; version?: unknown } = {}) =>
  readLocalImage({ src, folder: w.proj, home: w.home, messages, ...more });

test("an image a reply names: absolute, file://, ~/, relative, with a space", async () => {
  const w = world();
  const abs = join(w.home, "secret.png");
  const ok = async (src: string, text: string) => {
    const r = await read(w, src, said(text));
    expect(r.kind).toBe("image");
    if (r.kind !== "image") return;
    expect(r.mime).toBe("image/png");
    expect(Buffer.from(r.data, "base64").equals(PNG)).toBe(true);
    expect(r.size).toBe(PNG.length);
  };
  await ok(abs, `Here: ![logo](${abs})`);
  await ok(`file://${abs}`, `![logo](file://${abs})`);
  await ok(`~/secret.png`, `![](~/secret.png)`);
  await ok(`shots/f.png`, `![](shots/f.png)`);
  await ok(`./shots/f.png`, `see ![](./shots/f.png "a title")`);
  await ok(join(w.home, "a b.png"), `![x](<${join(w.home, "a b.png")}>)`);
  // Markdown-encoded: the name with a space.
  await ok(join(w.home, "a%20b.png"), `![x](${join(w.home, "a%20b.png")})`);
  await ok(`file://${join(w.home, "a%20b.png")}`, `[it](file://${join(w.home, "a%20b.png")})`);
  // Markdown escapes in the text: `\_` there, `_` in the source the browser has.
  writeFileSync(join(w.proj, "a_b.png"), PNG);
  await ok("a_b.png", "![](a\\_b.png)");
});

test("not named, named only inside a longer path, or only where nobody chose it: refused", async () => {
  const w = world();
  const abs = join(w.home, "secret.png");
  await expect(read(w, abs, said("nothing here"))).rejects.toThrow(NOT_NAMED);
  await expect(read(w, abs, said(`![](/x${abs})`))).rejects.toThrow(NOT_NAMED);
  await expect(read(w, abs, said(`![](${abs}.bak)`))).rejects.toThrow(NOT_NAMED);
  await expect(read(w, "secret.png", said(`![](${abs})`))).rejects.toThrow(NOT_NAMED);
  // Mentioned, not shown: in prose, in code, in a code block.
  await expect(read(w, abs, said(`I saved it at ${abs} for you.`))).rejects.toThrow(NOT_NAMED);
  await expect(read(w, abs, said(`Run \`open ![](${abs})\``))).rejects.toThrow(NOT_NAMED);
  await expect(read(w, abs, said(`\`\`\`md\n![](${abs})\n\`\`\``))).rejects.toThrow(NOT_NAMED);
  // A reference definition does count (`![x][logo]`).
  expect((await read(w, abs, said(`![x][logo]\n\n[logo]: ${abs}`))).kind).toBe("image");
  // A tool's output, thinking, what a person typed, another session's message, a relayed one, a notice: none counts.
  const tool: Msg = { id: "t", role: "assistant", ts: 0, parts: [{ type: "tool", id: "c", name: "Bash", input: {}, output: `![](${abs})`, status: "done" } as never] };
  const thinking: Msg = { id: "th", role: "assistant", ts: 0, parts: [{ type: "thinking", text: `![](${abs})` }] };
  for (const m of [tool, thinking, msg("user", `look at ![](${abs})`), msg("user", `![](${abs})`, { origin: { kind: "session", name: "other" } }), msg("user", `![](${abs})`, { relay: "delivered" }), msg("notice", `![](${abs})`)]) {
    await expect(read(w, abs, [m])).rejects.toThrow(NOT_NAMED);
  }
});

test("only paths: URLs and odd sources are refused", async () => {
  const w = world();
  for (const src of ["https://example.com/a.png", "//example.com/a.png", "data:image/png;base64,AAAA", "~root/a.png", "#x", "file://evil.example/etc/a.png", "a\u0000.png", "javascript:alert(1)"]) {
    await expect(read(w, src, said(`![](${src})`))).rejects.toThrow(NOT_A_PATH);
  }
});

test("a traversal the reply doesn't name is refused; one it names is the file it names", async () => {
  const w = world();
  await expect(read(w, "../secret.png", said("![](shots/f.png)"))).rejects.toThrow(NOT_NAMED);
  await expect(read(w, "shots/../../secret.png", said("![](shots/f.png)"))).rejects.toThrow(NOT_NAMED);
  expect((await read(w, "../secret.png", said("![](../secret.png)"))).kind).toBe("image");
});

test("a link at the end is refused, to an image or not; a linked folder on the way is followed", async () => {
  const w = world();
  await expect(read(w, "link.png", said("![](link.png)"))).rejects.toThrow("That's a link");
  await expect(read(w, "textlink.png", said("![](textlink.png)"))).rejects.toThrow("That's a link");
  expect((await read(w, "shotlink/f.png", said("![](shotlink/f.png)"))).kind).toBe("image");
});

test("not an image by its bytes: notImage, and none of its bytes", async () => {
  const w = world();
  expect(await read(w, "notes.png", said("![](notes.png)"))).toEqual({ kind: "notImage", path: join(w.proj, "notes.png") });
  expect((await read(w, "page.svg", said("![](page.svg)"))).kind).toBe("notImage");
  // Asking for a later chunk doesn't skip the check: without the first's version it's refused, with it still notImage.
  await expect(read(w, "notes.png", said("![](notes.png)"), { offset: LOCAL_IMAGE_CHUNK, version: "x" })).rejects.toThrow("changed");
  // SVG never shows: its scripts and links aren't an image's.
  expect((await read(w, "pic.svg", said("![](pic.svg)"))).kind).toBe("notImage");
});

test("the kernel's files, folders, FIFOs and what isn't there", async () => {
  const w = world();
  await expect(read(w, "/proc/self/environ", said("![](/proc/self/environ)"))).rejects.toThrow();
  await expect(read(w, "/dev/zero", said("![](/dev/zero)"))).rejects.toThrow();
  await expect(read(w, "shots", said("![](shots)"))).rejects.toThrow("That isn't a file.");
  const fifo = join(w.proj, "pipe.png");
  Bun.spawnSync(["mkfifo", fifo]);
  const t = Date.now();
  await expect(read(w, "pipe.png", said("![](pipe.png)"))).rejects.toThrow("That isn't a file.");
  expect(Date.now() - t).toBeLessThan(2000);
  expect(await read(w, "gone.png", said("![](gone.png)"))).toEqual({ kind: "missing", path: join(w.proj, "gone.png") });
});

test("too big: its size, and none of it", async () => {
  const w = world();
  const big = join(w.proj, "big.png");
  writeFileSync(big, PNG);
  truncateSync(big, LOCAL_IMAGE_MAX + 1);
  expect(await read(w, "big.png", said("![](big.png)"))).toEqual({ kind: "tooBig", size: LOCAL_IMAGE_MAX + 1, max: LOCAL_IMAGE_MAX, path: big });
});

test("chunks: each of the same version, from a chunk's start", async () => {
  const w = world();
  const p = join(w.proj, "large.png");
  // A PNG with a big chunk of its own (an ancillary `zzZz`) before its end.
  const bytes = Buffer.concat([PNG.subarray(0, PNG.length - 12), chunk("zzZz", Buffer.alloc(LOCAL_IMAGE_CHUNK * 2, 7)), PNG.subarray(-12)]);
  writeFileSync(p, bytes);
  utimesSync(p, 1_700_000_000, 1_700_000_000);
  const first = await read(w, "large.png", said("![](large.png)"));
  if (first.kind !== "image") throw new Error(first.kind);
  expect(Buffer.from(first.data, "base64").length).toBe(LOCAL_IMAGE_CHUNK);
  const parts = [Buffer.from(first.data, "base64")];
  for (let at = LOCAL_IMAGE_CHUNK; at < first.size; at += LOCAL_IMAGE_CHUNK) {
    const r = (await read(w, "large.png", said("![](large.png)"), { offset: at, version: first.version })) as Extract<LocalImageRead, { kind: "image" }>;
    parts.push(Buffer.from(r.data, "base64"));
  }
  expect(Buffer.concat(parts).equals(bytes)).toBe(true);
  // The chunks' base64 joins into the whole file's.
  await expect(read(w, "large.png", said("![](large.png)"), { offset: LOCAL_IMAGE_CHUNK })).rejects.toThrow("version");
  await expect(read(w, "large.png", said("![](large.png)"), { offset: 5, version: first.version })).rejects.toThrow("chunk");
  // Rewritten in place to the same size and mtime: the chunks still come from the bytes that were checked.
  const swapped = Buffer.from(bytes);
  swapped.fill(0x41, LOCAL_IMAGE_CHUNK, LOCAL_IMAGE_CHUNK * 2);
  writeFileSync(p, swapped);
  utimesSync(p, 1_700_000_000, 1_700_000_000);
  const again = (await read(w, "large.png", said("![](large.png)"), { offset: LOCAL_IMAGE_CHUNK, version: first.version })) as Extract<LocalImageRead, { kind: "image" }>;
  expect(Buffer.from(again.data, "base64").equals(bytes.subarray(LOCAL_IMAGE_CHUNK, LOCAL_IMAGE_CHUNK * 2))).toBe(true);
  writeFileSync(p, Buffer.concat([Buffer.from("more"), bytes]).subarray(4));
  utimesSync(p, new Date(), new Date(Date.now() + 5000));
  await expect(read(w, "large.png", said("![](large.png)"), { offset: LOCAL_IMAGE_CHUNK, version: first.version })).rejects.toThrow("changed");
});

/** APP0, a frame (SOF0, 1×1, one component), a scan of it, its data, EOI. */
const JPEG = Buffer.concat([Buffer.from("ffd8ffe000104a46494600010100000100010000", "hex"), Buffer.from("ffc0000b080001000101011100", "hex"), Buffer.from("ffda000801010000003f00", "hex"), Buffer.alloc(20, 0x55), Buffer.from("ffd9", "hex")]);
const GIF = Buffer.from("474946383961010001000000002c00000000010001000002024401003b", "hex");
/** A WebP: RIFF, then one VP8L chunk (odd, so padded), its RIFF size `extra` off. */
const webp = (extra = 0) => {
  const chunk = Buffer.concat([Buffer.from("VP8L"), Buffer.from([5, 0, 0, 0]), Buffer.from([0x2f, 0, 0, 0, 0]), Buffer.alloc(1)]);
  const head = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")]);
  head.writeUInt32LE(4 + chunk.length + extra, 4);
  return Buffer.concat([head, chunk]);
};

test("sniffImage knows the types it shows, by their headers", () => {
  expect(sniffImage(PNG)).toBe("image/png");
  expect(sniffImage(JPEG)).toBe("image/jpeg");
  expect(sniffImage(GIF)).toBe("image/gif");
  expect(sniffImage(webp())).toBe("image/webp");
  // Never SVG: a document, not just an image.
  expect(sniffImage(Buffer.from("\ufeff  <svg viewBox='0 0 1 1'/>"))).toBeUndefined();
  expect(sniffImage(Buffer.from("BM not a bitmap"))).toBeUndefined();
  expect(sniffImage(Buffer.alloc(0))).toBeUndefined();
  // Only a signature: no image header after it.
  expect(sniffImage(Buffer.concat([PNG.subarray(0, 8), Buffer.from("TOKEN=abc secret text")]))).toBeUndefined();
  expect(sniffImage(Buffer.from("\xff\xd8\xffTOKEN=abc secret text", "latin1"))).toBeUndefined();
  expect(sniffImage(Buffer.from("GIF89a"))).toBeUndefined();
  // Well formed at both ends, not between: a PNG whose chunks don't add up, a GIF with a bad block, a WebP whose chunks overrun.
  const badPng = Buffer.from(PNG);
  badPng.writeUInt32BE(9999, 33);
  expect(sniffImage(badPng)).toBeUndefined();
  expect(sniffImage(Buffer.concat([GIF.subarray(0, 13), Buffer.from("TOKEN=abc secret"), Buffer.from([0x3b])]))).toBeUndefined();
  expect(sniffImage(webp(4))).toBeUndefined();
  // Well formed, but no image in it: a PNG without IDAT, a JPEG without a frame, a GIF without an image, a WebP without a bitstream.
  expect(sniffImage(Buffer.concat([PNG.subarray(0, 33), chunk("tEXt", Buffer.from("k\0TOKEN=abc secret")), PNG.subarray(-12)]))).toBeUndefined();
  expect(sniffImage(Buffer.from("ffd8ffda0002" + Buffer.from("TOKEN=abc secret").toString("hex") + "ffd9", "hex"))).toBeUndefined();
  expect(sniffImage(Buffer.concat([GIF.subarray(0, 13), Buffer.from([0x3b])]))).toBeUndefined();
  const empty = Buffer.concat([Buffer.from("RIFF"), Buffer.from([12, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(4)]);
  expect(sniffImage(empty)).toBeUndefined();
});

test("a file that only starts like an image isn't one: it must end like one too", async () => {
  const w = world();
  const cases: [string, Buffer][] = [
    ["png-tail.png", Buffer.concat([PNG.subarray(0, PNG.length - 12), Buffer.from("TOKEN=abc secret\n")])],
    ["jpeg-tail.jpg", Buffer.concat([JPEG.subarray(0, JPEG.length - 2), Buffer.from("TOKEN=abc secret\n")])],
    ["gif-tail.gif", Buffer.concat([GIF.subarray(0, GIF.length - 1), Buffer.from("TOKEN=abc secret\n")])],
    ["webp-tail.webp", Buffer.concat([webp(), Buffer.from("TOKEN=abc secret\n")])],
  ];
  for (const [name, bytes] of cases) {
    writeFileSync(join(w.proj, name), bytes);
    expect((await read(w, name, said(`![](${name})`))).kind).toBe("notImage");
  }
  for (const [name, bytes] of [["ok.jpg", JPEG], ["ok.gif", GIF], ["ok.webp", webp()], ["padded.jpg", Buffer.concat([JPEG, Buffer.alloc(9)])]] as [string, Buffer][]) {
    writeFileSync(join(w.proj, name), bytes);
    expect((await read(w, name, said(`![](${name})`))).kind).toBe("image");
  }
});

test("many at once for one file: one read", async () => {
  const w = world();
  writeFileSync(join(w.proj, "same.png"), PNG);
  const before = stats.wholeReads;
  const same = await Promise.all(Array.from({ length: 10 }, () => read(w, "same.png", said("![](same.png)"))));
  expect(same.every((r) => r.kind === "image")).toBe(true);
  expect(stats.wholeReads - before).toBe(1);
});

test("whole-file reads: 2 at once, 32 waiting, the rest told to try again", async () => {
  let running = 0;
  let most = 0;
  const gates: (() => void)[] = [];
  const job = () =>
    inSlot(async () => {
      running++;
      most = Math.max(most, running);
      await new Promise<void>((go) => gates.push(go));
      running--;
    });
  const jobs = Array.from({ length: 34 }, job);
  const late = job();
  await expect(late).rejects.toThrow(BUSY);
  await Bun.sleep(0);
  expect(gates.length).toBe(2);
  // Let them all through, a gate at a time: never more than 2 at once.
  while (gates.length) {
    gates.shift()!();
    await Bun.sleep(1);
  }
  await Promise.all(jobs);
  expect(most).toBe(2);
  expect(running).toBe(0);
  await inSlot(async () => {});
});

test("the op: the session's own transcript and folder, args checked", async () => {
  const w = world();
  const ops = new OpRegistry();
  const look = { summary: { projectPath: w.proj } } as never;
  const transcripts: Record<string, Msg[]> = { s: said("![](shots/f.png)"), other: said("nothing") };
  await imagesModule.start({ ops, bus: new EventBus(), dataDir: w.base, log: () => {}, session: () => look, sessions: { open: async () => look, list: () => [], messages: async (id: string) => transcripts[id] ?? [] } } as never);
  const r = await ops.handle("localImage", { sessionId: "s", src: "shots/f.png" });
  expect(r.ok && (r.data as LocalImageRead).kind).toBe("image");
  expect(await ops.handle("localImage", { sessionId: "other", src: "shots/f.png" })).toEqual({ ok: false, error: NOT_NAMED });
  expect(await ops.handle("localImage", { sessionId: "", src: "shots/f.png" })).toEqual({ ok: false, error: "sessionId is required." });
  expect(await ops.handle("localImage", { sessionId: "s", src: 5 })).toEqual({ ok: false, error: NOT_A_PATH });
});
