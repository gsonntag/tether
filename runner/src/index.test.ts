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
