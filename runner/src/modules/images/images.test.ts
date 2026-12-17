// The images module against real temporary files: only a path the session's replies name (as a
// whole), only an image by its bytes, never through a link at the
// end, never the kernel's files, a FIFO doesn't block, the size cap, and chunks of one version.

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_IMAGE_CHUNK, LOCAL_IMAGE_MAX, type LocalImageRead } from "../../../../shared/localImages";
import type { Msg } from "../../../../shared/transcript";
import { EventBus } from "../../core/bus";
import { OpRegistry } from "../../core/ops";
import { imagesModule } from ".";
import { NOT_A_PATH, NOT_NAMED, readLocalImage, sniffImage } from "./read";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6364f8cf00000301010018dd8db40000000049454e44ae426082", "hex");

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
  // Text with an <svg> somewhere in it isn't an SVG.
  expect((await read(w, "page.svg", said("![](page.svg)"))).kind).toBe("notImage");
  // Asking for a later chunk doesn't skip the check.
  expect((await read(w, "notes.png", said("![](notes.png)"), { offset: LOCAL_IMAGE_CHUNK, version: "x" })).kind).toBe("notImage");
  const svg = await read(w, "pic.svg", said("![](pic.svg)"));
  expect(svg.kind === "image" && svg.mime).toBe("image/svg+xml");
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
  const bytes = Buffer.concat([PNG.subarray(0, PNG.length - 12), Buffer.alloc(LOCAL_IMAGE_CHUNK * 2, 7), PNG.subarray(-12)]);
  writeFileSync(p, bytes);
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
  writeFileSync(p, Buffer.concat([Buffer.from("more"), bytes]).subarray(4));
  utimesSync(p, new Date(), new Date(Date.now() + 5000));
  await expect(read(w, "large.png", said("![](large.png)"), { offset: LOCAL_IMAGE_CHUNK, version: first.version })).rejects.toThrow("changed");
});

const JPEG = Buffer.concat([Buffer.from("ffd8ffe000104a46494600010100000100010000", "hex"), Buffer.from("ffda000c03010002110311003f00", "hex"), Buffer.alloc(20, 0x55), Buffer.from("ffd9", "hex")]);
const GIF = Buffer.from("474946383961010001000000002c00000000010001000002024401003b", "hex");
const webp = (extra = 0) => {
  const body = Buffer.concat([Buffer.from("WEBPVP8 "), Buffer.alloc(14, 1)]);
  const head = Buffer.from("RIFF\0\0\0\0");
  head.writeUInt32LE(body.length + extra, 4);
  return Buffer.concat([head, body]);
};

test("sniffImage knows the types it shows, by their headers", () => {
  expect(sniffImage(PNG)).toBe("image/png");
  expect(sniffImage(JPEG)).toBe("image/jpeg");
  expect(sniffImage(GIF)).toBe("image/gif");
  expect(sniffImage(webp())).toBe("image/webp");
  expect(sniffImage(Buffer.from("\ufeff  <svg viewBox='0 0 1 1'/>"))).toBe("image/svg+xml");
  expect(sniffImage(Buffer.from("<svgfoo>"))).toBeUndefined();
  expect(sniffImage(Buffer.from("<!-- <svg> --><html>"))).toBeUndefined();
  expect(sniffImage(Buffer.from("BM not a bitmap"))).toBeUndefined();
  expect(sniffImage(Buffer.alloc(0))).toBeUndefined();
  // Only a signature: no image header after it.
  expect(sniffImage(Buffer.concat([PNG.subarray(0, 8), Buffer.from("TOKEN=abc secret text")]))).toBeUndefined();
  expect(sniffImage(Buffer.from("\xff\xd8\xffTOKEN=abc secret text", "latin1"))).toBeUndefined();
  expect(sniffImage(Buffer.from("GIF89a"))).toBeUndefined();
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
