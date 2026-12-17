import { expect, test } from "bun:test";
import { isImageName, localTarget, mayNameImages, names, transcriptNames } from "./localImages";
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
  for (const p of ["a.png", "/x/A.JPG", "b.jpeg", "c.gif", "d.webp", "e.svg", "f.png?x=1"]) expect(isImageName(p)).toBe(true);
  for (const p of ["a.txt", "a.png.txt", "png", "/x/y", "a.pdf"]) expect(isImageName(p)).toBe(false);
});

test("names: the whole source, not part of a longer path", () => {
  expect(names("![a](/home/u/a.png)", "/home/u/a.png")).toBe(true);
  expect(names("[a](</home/u/a b.png>)", "/home/u/a b.png")).toBe(true);
  expect(names("see /home/u/a.png", "/home/u/a.png")).toBe(true);
  expect(names("`/home/u/a.png`", "/home/u/a.png")).toBe(true);
  expect(names("![a](/x/home/u/a.png)", "/home/u/a.png")).toBe(false);
  expect(names("![a](/home/u/a.png.bak)", "/home/u/a.png")).toBe(false);
  expect(names("![a](/home/u/a.pngx)", "/home/u/a.png")).toBe(false);
  expect(names("![a](shots/a.png)", "a.png")).toBe(false);
  expect(names("![a](my_a.png)", "a.png")).toBe(false);
  expect(names("nothing", "/home/u/a.png")).toBe(false);
  // Markdown escapes: the parser hands on `a_b.png` for `a\_b.png`, `a&b.png` for `a&amp;b.png`.
  expect(names("![](a\\_b.png)", "a_b.png")).toBe(true);
  expect(names("![](a&amp;b.png)", "a&b.png")).toBe(true);
});

test("transcriptNames: replies' text only", () => {
  const reply = (text: string, extra: Partial<Msg> = {}): Msg => ({ id: "m", role: "assistant", ts: 0, parts: [{ type: "text", text }], ...extra });
  expect(transcriptNames([reply("![](/a.png)")], "/a.png")).toBe(true);
  expect(transcriptNames([{ ...reply(""), role: "user", parts: [{ type: "text", text: "![](/a.png)" }] }], "/a.png")).toBe(false);
  expect(transcriptNames([{ ...reply(""), role: "notice", parts: [{ type: "text", text: "![](/a.png)" }] }], "/a.png")).toBe(false);
  expect(transcriptNames([{ ...reply(""), parts: [{ type: "thinking", text: "![](/a.png)" }] }], "/a.png")).toBe(false);
  expect(mayNameImages({ role: "assistant" })).toBe(true);
  expect(mayNameImages({ role: "user" })).toBe(false);
});
