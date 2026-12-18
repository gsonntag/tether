import { expect, test } from "bun:test";
import { destinations, isImageName, localTarget, mayNameImages, transcriptNames } from "./localImages";
import type { Msg } from "./transcript";

test("localTarget: the path forms, and URLs left alone", () => {
  expect(localTarget("/home/u/.gemini/brain/x/grid_v2.jpg")).toEqual({ form: "absolute", path: "/home/u/.gemini/brain/x/grid_v2.jpg" });
  expect(localTarget("file:///home/u/a%20b.png")).toEqual({ form: "file", path: "/home/u/a b.png" });
  expect(localTarget("file://localhost/tmp/x.png")).toEqual({ form: "file", path: "/tmp/x.png" });
  expect(localTarget("~/shots/a.png")).toEqual({ form: "home", path: "shots/a.png" });
  expect(localTarget("./out/a.png")).toEqual({ form: "relative", path: "./out/a.png" });
  expect(localTarget("out/a.png")).toEqual({ form: "relative", path: "out/a.png" });
  expect(localTarget("  /tmp/a.png ")).toEqual({ form: "absolute", path: "/tmp/a.png" });
  for (const s of ["https://example.com/a.png", "http://x/a.png", "HTTPS://X/a.png", "//cdn.example/a.png", "data:image/png;base64,AA", "mailto:a@b", "blob:https://x/1", "C:/a.png", "#top", "?q=1", "~", "~/", "~root/a.png", "file://host.example/a.png", "file:///a%00.png", "/a\n.png", "", "x".repeat(5000), 5, null]) {
    expect(localTarget(s)).toBeUndefined();
  }
});

test("isImageName: by extension, query or fragment aside", () => {
  for (const p of ["a.png", "/x/A.JPG", "b.jpeg", "c.gif", "d.webp", "f.png?x=1"]) expect(isImageName(p)).toBe(true);
  for (const p of ["a.txt", "a.png.txt", "png", "/x/y", "a.pdf", "e.svg"]) expect(isImageName(p)).toBe(false);
});

test("destinations: images' and links' (inline, reference definitions), not prose or code", () => {
  expect(destinations("![a](/home/u/a.png)")).toEqual(["/home/u/a.png"]);
  expect(destinations('![a](/home/u/a.png "A title") and [b](</home/u/a b.png>)')).toEqual(["/home/u/a.png", "/home/u/a b.png"]);
  expect(destinations("[x](/tmp/shot(1).png)")).toEqual(["/tmp/shot(1).png"]);
  expect(destinations("![x][logo]\n\n[logo]: ~/logo.png")).toEqual(["~/logo.png"]);
  expect(destinations("[logo]: <~/my logo.png> \"t\"")).toEqual(["~/my logo.png"]);
  // A `]` that closes no `[`, or an escaped one, ends no link text.
  expect(destinations("so ](/home/u/a.png) is it")).toEqual([]);
  expect(destinations("\\[a](/home/u/a.png)")).toEqual([]);
  expect(destinations("[a\\](/home/u/a.png)")).toEqual([]);
  expect(destinations("[a\n\nb](/home/u/a.png)")).toEqual([]);
  expect(destinations("[a [b] c](/home/u/a.png)")).toEqual(["/home/u/a.png"]);
  // Prose and code name nothing.
  expect(destinations("I saved it at /home/u/a.png.")).toEqual([]);
  expect(destinations("`![a](/home/u/a.png)`")).toEqual([]);
  expect(destinations("```md\n![a](/home/u/a.png)\n```\nafter")).toEqual([]);
  expect(destinations("~~~\n[l]: /x.png\n~~~")).toEqual([]);
  // Markdown escapes: the parser hands on `a_b.png` for `a\\_b.png`, `a&b.png` for `a&amp;b.png`.
  expect(destinations("![](a\\_b.png)")).toEqual(["a\\_b.png", "a_b.png"]);
  expect(destinations("![](a&amp;b.png)")).toEqual(["a&amp;b.png", "a&b.png"]);
});

test("transcriptNames: replies' text only", () => {
  const reply = (text: string, extra: Partial<Msg> = {}): Msg => ({ id: "m", role: "assistant", ts: 0, parts: [{ type: "text", text }], ...extra });
  expect(transcriptNames([reply("![](/a.png)")], "/a.png")).toBe(true);
  expect(transcriptNames([reply("![](/x/a.png)")], "/a.png")).toBe(false);
  expect(transcriptNames([reply("![](/a.png.bak)")], "/a.png")).toBe(false);
  expect(transcriptNames([reply("see /a.png")], "/a.png")).toBe(false);
  expect(transcriptNames([{ ...reply(""), role: "user", parts: [{ type: "text", text: "![](/a.png)" }] }], "/a.png")).toBe(false);
  expect(transcriptNames([{ ...reply(""), role: "notice", parts: [{ type: "text", text: "![](/a.png)" }] }], "/a.png")).toBe(false);
  expect(transcriptNames([{ ...reply(""), parts: [{ type: "thinking", text: "![](/a.png)" }] }], "/a.png")).toBe(false);
  expect(mayNameImages({ role: "assistant" })).toBe(true);
  expect(mayNameImages({ role: "user" })).toBe(false);
});
