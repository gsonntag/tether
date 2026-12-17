// The loader: chunks joined into one image, of one version (read again once when it changed),
// only raster types (a blob: URL has the app's origin), kept per session, failures to reach the
// runner not kept.

import { beforeEach, expect, test } from "bun:test";
import { LOCAL_IMAGE_CHUNK, type LocalImageRead } from "../../shared/localImages";
import { clearLocalImages, loadLocalImage } from "./localImages";

beforeEach(() => clearLocalImages());

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

/** A runner with one file; `reads` counts the chunks asked for. */
function runner(bytes: Uint8Array, mime = "image/png", version = () => "v1") {
  const calls: { offset?: number; version?: string }[] = [];
  const read = async (a: { sessionId: string; src: string; offset?: number; version?: string }): Promise<LocalImageRead> => {
    calls.push({ offset: a.offset, version: a.version });
    const at = a.offset ?? 0;
    return { kind: "image", mime, size: bytes.length, offset: at, data: b64(bytes.subarray(at, at + LOCAL_IMAGE_CHUNK)), version: version(), path: "/p/a.png" };
  };
  return { read, calls };
}

test("chunks join into the whole image, each with the first's version", async () => {
  const bytes = new Uint8Array(LOCAL_IMAGE_CHUNK * 2 + 10).map((_, i) => i % 251);
  const r = runner(bytes);
  const got = await loadLocalImage(r.read, "r", "s", "/p/a.png");
  if (!got.ok) throw new Error(got.why);
  expect(got.url.startsWith("blob:")).toBe(true);
  const back = new Uint8Array(await (await fetch(got.url)).arrayBuffer());
  expect(back.length).toBe(bytes.length);
  expect(Buffer.from(back).equals(Buffer.from(bytes))).toBe(true);
  expect(r.calls).toEqual([{ offset: undefined, version: undefined }, { offset: LOCAL_IMAGE_CHUNK, version: "v1" }, { offset: LOCAL_IMAGE_CHUNK * 2, version: "v1" }]);
});

test("kept per session: the same image isn't read twice; another session reads its own", async () => {
  const r = runner(new Uint8Array([1, 2, 3]));
  const [a, b] = await Promise.all([loadLocalImage(r.read, "r", "s", "/p/a.png"), loadLocalImage(r.read, "r", "s", "/p/a.png")]);
  expect(a).toBe(b);
  expect(r.calls.length).toBe(1);
  await loadLocalImage(r.read, "r", "s2", "/p/a.png");
  expect(r.calls.length).toBe(2);
  await loadLocalImage(r.read, "r", "s", "/p/a.png", true);
  expect(r.calls.length).toBe(3);
});

test("only PNG, JPEG, GIF and WebP: anything else a runner answers isn't shown", async () => {
  for (const mime of ["image/svg+xml", "text/html", "image/png; charset=x"]) {
    clearLocalImages();
    const got = await loadLocalImage(runner(new TextEncoder().encode("<svg onload=alert(1)/>"), mime).read, "r", "s", "/p/a.svg");
    expect(got).toEqual({ ok: false, why: "notImage", path: "/p/a.png" });
  }
});

test("missing, too big, not an image: said, and kept", async () => {
  let n = 0;
  const answers: LocalImageRead[] = [{ kind: "missing", path: "/p/a.png" }, { kind: "tooBig", size: 20e6, max: 15e6, path: "/p/b.png" }, { kind: "notImage", path: "/p/c.png" }];
  const read = async () => answers[n++]!;
  expect(await loadLocalImage(read, "r", "s", "/p/a.png")).toEqual({ ok: false, why: "missing", path: "/p/a.png" });
  expect(await loadLocalImage(read, "r", "s", "/p/b.png")).toEqual({ ok: false, why: "tooBig", size: 20e6, max: 15e6, path: "/p/b.png" });
  expect(await loadLocalImage(read, "r", "s", "/p/c.png")).toEqual({ ok: false, why: "notImage", path: "/p/c.png" });
  await loadLocalImage(read, "r", "s", "/p/a.png");
  expect(n).toBe(3);
});

test("a failure to reach the runner isn't kept; a file that changed is read again once", async () => {
  let fail = true;
  const ok = runner(new Uint8Array([1]));
  const read = async (a: { sessionId: string; src: string }) => {
    if (fail) throw new Error("That runner is offline.");
    return ok.read(a);
  };
  expect(await loadLocalImage(read, "r", "s", "/p/a.png")).toEqual({ ok: false, why: "error", error: "That runner is offline." });
  fail = false;
  expect((await loadLocalImage(read, "r", "s", "/p/a.png")).ok).toBe(true);

  // The second chunk is of another version on the first try only: read again, whole.
  let v = 0;
  const flaky = runner(new Uint8Array(LOCAL_IMAGE_CHUNK + 1), "image/png", () => (v++ === 1 ? "v2" : "v1"));
  expect((await loadLocalImage(flaky.read, "r", "s", "/p/f.png")).ok).toBe(true);
  expect(flaky.calls.length).toBe(4);
  // Changing every time: said.
  const always = runner(new Uint8Array(LOCAL_IMAGE_CHUNK + 1), "image/png", () => `v${v++}`);
  const got = await loadLocalImage(always.read, "r", "s", "/p/g.png");
  expect(got.ok ? "" : got.why).toBe("error");
});
