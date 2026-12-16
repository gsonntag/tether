import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A runner kept apart from any other on this machine (a production one included): its own config
 * and data folders, its own tmux socket in a private TMUX_TMPDIR (its terminals and readopt see only
 * its own), and the fake harness instead of real ones.
 */
function start(env: Record<string, string>) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("TETHER_") && k !== "TMUX_TMPDIR"));
  const dir = mkdtempSync(join(tmpdir(), "tether-idx-"));
  mkdirSync(join(dir, "tmux"), { mode: 0o700 });
  const proc = Bun.spawn(["bun", "src/index.ts"], {
    cwd: join(import.meta.dir, ".."),
    env: { ...clean, TETHER_CONFIG_DIR: join(dir, "config"), TETHER_DATA_DIR: join(dir, "data"), TETHER_TMUX_SOCKET: "tether-idx-test", TMUX_TMPDIR: join(dir, "tmux"), TETHER_FAKE_HARNESS: "1", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return Object.assign(proc, { dir });
}

test("refuses to start without TETHER_URL and TETHER_TOKEN, naming what's missing", async () => {
  const p = start({});
  expect(await p.exited).toBe(1);
  expect(await new Response(p.stderr).text()).toContain("Set TETHER_URL and TETHER_TOKEN");
  const q = start({ TETHER_URL: "http://127.0.0.1:1" });
  expect(await q.exited).toBe(1);
  expect(await new Response(q.stderr).text()).toContain("Set TETHER_TOKEN");
});

test("TETHER_DEV=1 falls back to the local dev server", async () => {
  const p = start({ TETHER_DEV: "1", TETHER_URL: "http://127.0.0.1:1" });
  // It starts and keeps retrying; read until it says where it dials, then stop it.
  const reader = p.stdout.getReader();
  let out = "";
  const t0 = Date.now();
  while (!out.includes("Tether runner") && Date.now() - t0 < 10_000) {
    const { value, done } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
  }
  p.kill();
  expect(out).toContain("Tether runner");
}, 15_000);

test("TETHER_URL_FILE: starts with no TETHER_URL or TOKEN, waits for the file without exiting, then dials what it says with TETHER_RUNNER_ID", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tether-idx-url-"));
  const file = join(dir, "url.json");
  const hellos: any[] = [];
  const token = `runner-token-${crypto.randomUUID()}`;
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req, srv) => (req.headers.get("authorization") === `Bearer ${token}` && srv.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 403 })),
    websocket: {
      message(ws, raw) {
        const m = JSON.parse(String(raw));
        if (m.t === "hello") (hellos.push(m.runner), ws.send(JSON.stringify({ t: "welcome" })));
      },
    },
  });
  const p = start({ TETHER_URL_FILE: file, TETHER_RUNNER_ID: "runner-desk" });
  try {
    const reader = p.stdout.getReader();
    let out = "";
    const read = async (want: string, ms: number) => {
      const t0 = Date.now();
      while (!out.includes(want) && Date.now() - t0 < ms) {
        const r = await Promise.race([reader.read(), Bun.sleep(ms).then(() => ({ done: true, value: undefined }))]);
        if (r.done) break;
        out += new TextDecoder().decode(r.value);
      }
    };
    await read("no endpoint to dial", 15_000);
    expect(out).toContain("TETHER_URL_FILE");
    expect(out).toContain("fake harness");
    expect(p.exitCode).toBeNull();
    writeFileSync(file, JSON.stringify({ url: `http://127.0.0.1:${s.port}`, token }));
    await read("connected to", 15_000);
    expect(hellos[0]).toMatchObject({ id: "runner-desk", stopAll: true, harnesses: [{ id: "claude", version: "0.0.0-fake" }] });
    // The token is never printed.
    expect(out).not.toContain(token);
    expect(JSON.parse(readFileSync(join(p.dir, "config", "runner.json"), "utf8")).runnerId).toBe("runner-desk");
  } finally {
    p.kill();
    s.stop(true);
  }
}, 40_000);

test("the fake harness can't run in a production-like runner; a desktop runner without its own folders and tmux refuses to start", async () => {
  const p = start({ TETHER_URL: "http://127.0.0.1:1", TETHER_TOKEN: "t" });
  expect(await p.exited).toBe(1);
  expect(await new Response(p.stderr).text()).toContain("TETHER_FAKE_HARNESS=1 is for tests");
  const q = start({ TETHER_URL_FILE: "/nonexistent/url.json", TETHER_TMUX_SOCKET: "tether" });
  expect(await q.exited).toBe(1);
  expect(await new Response(q.stderr).text()).toContain('TETHER_TMUX_SOCKET is the default "tether"');
}, 20_000);

/** Reads a child's stdout until it says `want` (or `ms` pass); returns everything read so far. */
function outputOf(p: ReturnType<typeof start>) {
  const reader = p.stdout.getReader();
  let out = "";
  return {
    get text() {
      return out;
    },
    async until(want: string, ms: number) {
      const t0 = Date.now();
      while (!out.includes(want) && Date.now() - t0 < ms) {
        const r = await Promise.race([reader.read(), Bun.sleep(ms).then(() => ({ done: true, value: undefined }))]);
        if (r.done) break;
        out += new TextDecoder().decode(r.value);
      }
      return out;
    },
  };
}

function helloServer(token: string) {
  const hellos: any[] = [];
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req, srv) => (req.headers.get("authorization") === `Bearer ${token}` && srv.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 403 })),
    websocket: {
      message(ws, raw) {
        const m = JSON.parse(String(raw));
        if (m.t === "hello") (hellos.push(m.runner), ws.send(JSON.stringify({ t: "welcome" })));
      },
    },
  });
  return { s, hellos, url: `http://127.0.0.1:${s.port}` };
}

test("TETHER_UPSTREAMS_DIR: serves the primary and the folder's servers, writes the discovery file (600) and removes it on SIGTERM", async () => {
  const { statSync, existsSync, chmodSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "tether-idx-up-"));
  const A = helloServer("token-a-0123456789abcdef");
  const B = helloServer("token-b-0123456789abcdef");
  const updir = join(dir, "upstreams.d");
  mkdirSync(updir, { mode: 0o700 });
  writeFileSync(join(updir, "desktop-mac.json"), JSON.stringify({ url: B.url, token: "token-b-0123456789abcdef", kind: "desktop", label: "Tether on mac" }), { mode: 0o600 });
  chmodSync(join(updir, "desktop-mac.json"), 0o600);
  const disc = join(dir, "discovery");
  const p = start({ TETHER_DEV: "1", TETHER_URL: A.url, TETHER_TOKEN: "token-a-0123456789abcdef", TETHER_RUNNER_ID: "runner-idx-up", TETHER_UPSTREAMS_DIR: updir, TETHER_DISCOVERY_DIR: disc });
  try {
    const out = outputOf(p);
    await out.until("upstreams:", 15_000);
    expect(out.text).toContain(`upstreams: cloud (127.0.0.1:${A.s.port}), desktop desktop-mac (Tether on mac); more from ${updir}`);
    const t0 = Date.now();
    while ((!A.hellos.length || !B.hellos.length) && Date.now() - t0 < 15_000) await Bun.sleep(20);
    expect(A.hellos[0].id).toBe("runner-idx-up");
    expect(B.hellos[0].id).toBe("runner-idx-up");
    const file = join(disc, "runner-idx-up.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(disc).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ runnerId: "runner-idx-up", pid: p.pid, multiHome: 1, upstreamsDir: updir, configDir: join(p.dir, "config"), desktop: false, protocol: expect.any(Number) });
    // Nothing secret in it.
    expect(readFileSync(file, "utf8")).not.toContain("token-");
    expect(out.text).not.toContain("token-b-0123456789abcdef");
    p.kill("SIGTERM");
    expect(await p.exited).toBe(0);
    expect(existsSync(file)).toBe(false);
  } finally {
    p.kill();
    A.s.stop(true);
    B.s.stop(true);
  }
}, 40_000);

test("without TETHER_UPSTREAMS_DIR: no discovery file, no upstreams line; a relative TETHER_UPSTREAMS_DIR refuses to start", async () => {
  const { existsSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "tether-idx-noup-"));
  const A = helloServer("token-a-0123456789abcdef");
  const disc = join(dir, "discovery");
  const p = start({ TETHER_DEV: "1", TETHER_URL: A.url, TETHER_TOKEN: "token-a-0123456789abcdef", TETHER_RUNNER_ID: "runner-idx-noup", TETHER_DISCOVERY_DIR: disc });
  try {
    const out = outputOf(p);
    await out.until("connected to", 15_000);
    expect(out.text).toContain("connected to");
    expect(out.text).not.toContain("upstreams:");
    expect(out.text).not.toContain("[upstream");
    expect(A.hellos[0].upstreams).toBeUndefined();
    expect(existsSync(disc)).toBe(false);
    expect(existsSync(join(p.dir, "config", "upstreams.d"))).toBe(false);
  } finally {
    p.kill();
    A.s.stop(true);
  }
  const q = start({ TETHER_DEV: "1", TETHER_URL: "http://127.0.0.1:1", TETHER_UPSTREAMS_DIR: "relative/dir", TETHER_DISCOVERY_DIR: disc });
  expect(await q.exited).toBe(1);
  expect(await new Response(q.stderr).text()).toContain("TETHER_UPSTREAMS_DIR must be an absolute path");
}, 40_000);
