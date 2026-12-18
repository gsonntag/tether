// Which Markdown images and links are read from the runner: in an agent's reply, paths (absolute,
// file://, ~/, relative) are; http(s) images keep "Load image … from <host>"; other Markdown
// (no `local`) is as before; a reply still being written waits.

import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Msg } from "../../../shared/transcript";

(globalThis as any).location ??= { protocol: "http:", host: "localhost" };
(globalThis as any).document ??= { addEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {} };
(globalThis as any).requestAnimationFrame ??= () => 0;
const { Message } = await import("./Message");
const { Markdown, isLocalImage, isLocalImageLink } = await import("./Markdown");
const { SessionCtx } = await import("./sessionContext");

const inSession = (node: React.ReactNode) => renderToStaticMarkup(<SessionCtx.Provider value={{ runnerId: "r", sessionId: "antigravity:s" }}>{node}</SessionCtx.Provider>);
const reply = (text: string, streaming = false): Msg => ({ id: "a1", role: "assistant", ts: 1, parts: [{ type: "text", text }], ...(streaming ? { streaming: true } : {}) });

test("path forms are local; URLs aren't", () => {
  for (const s of ["/home/ubuntu/.gemini/antigravity-cli/brain/u/foliation_brand_grid_v2_1797462380803.jpg", "file:///tmp/a.png", "~/a.png", "shots/a.png", "./a.png"]) expect(isLocalImage(s)).toBe(true);
  for (const s of ["https://example.com/a.png", "http://example.com/a.png", "//example.com/a.png", "mailto:x@y"]) expect(isLocalImage(s)).toBe(false);
  expect(isLocalImageLink("/tmp/a.jpg")).toBe(true);
  expect(isLocalImageLink("/tmp/notes.txt")).toBe(false);
  expect(isLocalImageLink("https://example.com/a.png")).toBe(false);
});

test("a reply's image at a path on the runner loads from it; an http(s) one still asks", () => {
  const path = "/home/ubuntu/.gemini/antigravity-cli/brain/u/foliation_brand_grid_v2_1797462380803.jpg";
  const out = inSession(<Message msg={reply(`![Foliation logo concepts 1–4](${path})\n\n![remote](https://example.com/x.png)`)} />);
  expect(out).toContain("Loading image “Foliation logo concepts 1–4”");
  expect(out).not.toContain(`src="${path}"`);
  expect(out).toContain("Load image “remote” from example.com");
  for (const src of ["file:///tmp/a.png", "~/a.png", "out/a.png"]) expect(inSession(<Message msg={reply(`![x](${src})`)} />)).toContain("Loading image “x”");
});

test("still being written: the image waits; other Markdown is as before", () => {
  expect(inSession(<Markdown local="later">{"![x](/tmp/a.png)"}</Markdown>)).toContain("Image “x”…");
  // Not a reply (no `local`): a path is no image to load; it shows as a remote one did.
  const plain = inSession(<Markdown>{"![x](/tmp/a.png)"}</Markdown>);
  expect(plain).toContain("Load image “x” from /tmp/a.png");
  expect(plain).not.toContain("Loading image");
  // No session: nothing to read from.
  expect(renderToStaticMarkup(<Markdown local>{"![x](/tmp/a.png)"}</Markdown>)).not.toContain("Loading image");
});

test("a link to an image on the runner stays a link (a press opens it over the app)", () => {
  const out = inSession(<Message msg={reply("[grid.jpg](/tmp/grid.jpg)")} />);
  expect(out).toContain(">grid.jpg</a>");
});
