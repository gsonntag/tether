// Local mode (the desktop app's server, local.ts) over real sockets.

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "./app";
import { Relay } from "./relay";
import { cookieValue, LOCAL_KEY_COOKIE, localConfigFrom, localCsp, localIdentify, localRunnerName, TokenFile } from "./local";
import { PROTOCOL_VERSION } from "../../shared/protocol";

const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((f) => f()));

const KEY = "k".repeat(40);
const APP = "a".repeat(40);
const MAC = "m".repeat(40);

function setup(tokens: Record<string, string> = { app: APP, "runner-mac": MAC }, extra: { socket?: boolean; relay?: Relay; sweepMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tether-local-"));
  const file = join(dir, "runner-tokens.json");
  writeFileSync(file, JSON.stringify(tokens), { mode: 0o600 });
  const web = join(dir, "dist");
  mkdirSync(join(web, "assets"), { recursive: true });
  writeFileSync(join(web, "index.html"), "<!doctype html><title>Tether</title>");
  writeFileSync(join(web, "build.json"), JSON.stringify({ build: "b1" }));
  writeFileSync(join(web, "sw.js"), 'importScripts("/swLogic.js");');
  writeFileSync(join(web, "swLogic.js"), "var x = 1;");
  writeFileSync(join(web, "assets", "app-123.js"), "console.log(1)");
  writeFileSync(join(dir, "secret.txt"), "not served");
  writeFileSync(join(web, ".env"), "SECRET=1");
  const logs: string[] = [];
  const socket = extra.socket ? join(dir, "app.sock") : undefined;
  const tokenFile = new TokenFile(file, (l) => logs.push(l));
  const { server, stop } = startApp({
    port: 0,
    hostname: "127.0.0.1",
    identify: localIdentify({ browserKey: KEY, tokens: tokenFile, ownerName: "me" }),
    local: { staticDir: web, tokens: tokenFile, tokenCheckMs: 30, ...(socket ? { socket } : {}) },
    log: (l) => logs.push(l),
    ...(extra.relay ? { relay: extra.relay } : {}),
    ...(extra.sweepMs ? { sweepMs: extra.sweepMs } : {}),
  });
  stops.push(stop);
  const port = server.port!;
  return { dir, file, base: `127.0.0.1:${port}`, port, logs, socket };
}

const cookie = (key = KEY) => ({ Cookie: `other=1; ${LOCAL_KEY_COOKIE}=${key}` });

function open(url: string, init?: object): Promise<{ ws: WebSocket; frames: any[]; closed: { code?: number; reason?: string } }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, init as any);
    const frames: any[] = [];
    const closed: { code?: number; reason?: string } = {};
    ws.onmessage = (e) => frames.push(JSON.parse(String(e.data)));
    ws.addEventListener("close", (e) => Object.assign(closed, { code: e.code, reason: e.reason }));
    ws.onopen = () => resolve({ ws, frames, closed });
    ws.onerror = () => reject(new Error("refused"));
    stops.push(() => ws.close());
  });
}

const until = async (cond: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await Bun.sleep(5);
  }
};

const hello = (id: string) => ({ t: "hello", runner: { id, name: "mac", hostname: "mac", version: "0", protocol: PROTOCOL_VERSION, harnesses: [] } });
const upgrade = { Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13" };

describe("browser key", () => {
  test("missing or wrong key: 401 on HTTP and on the upgrade; the right key is the owner", async () => {
    const { base } = setup();
    for (const headers of [{}, cookie("wrong".repeat(8)), cookie(KEY + "x")]) {
      expect((await fetch(`http://${base}/api/me`, { headers })).status).toBe(401);
      expect((await fetch(`http://${base}/api/ws-ticket`, { headers })).status).toBe(401);
      expect((await fetch(`http://${base}/api/ws`, { headers: { ...headers, ...upgrade } })).status).toBe(401);
      await expect(open(`ws://${base}/api/ws`, { headers })).rejects.toThrow();
    }
    const me = await fetch(`http://${base}/api/me`, { headers: cookie() });
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({ name: "me", email: "", role: "owner", allowed: true, dev: false, local: true });
    expect((await fetch(`http://${base}/api/ws-ticket`, { headers: cookie() })).status).toBe(200);
    await open(`ws://${base}/api/ws`, { headers: { ...cookie(), Origin: `http://${base}` } });
  });

  test("Bearer dev is nobody: 403 for a runner, 401 for a browser", async () => {
    const { base } = setup();
    expect((await fetch(`http://${base}/api/runner`, { headers: { Authorization: "Bearer dev", ...upgrade } })).status).toBe(403);
    await expect(open(`ws://${base}/api/runner`, { headers: { Authorization: "Bearer dev" } })).rejects.toThrow();
    expect((await fetch(`http://${base}/api/me`, { headers: { Authorization: "Bearer dev" } })).status).toBe(401);
    // A Bearer header decides alone: with a bad one, the key cookie doesn't make the owner.
    expect((await fetch(`http://${base}/api/me`, { headers: { Authorization: "Bearer dev", ...cookie() } })).status).toBe(401);
  });
});

describe("Host and Origin", () => {
  test("a rebinding Host is refused on HTTP and on the upgrade, even with the key", async () => {
    const { base, port } = setup();
    for (const host of ["evil.example", `evil.example:${port}`, `127.0.0.1.evil.example:${port}`, "127.0.0.1", "localhost", `127.0.0.1:${port + 1}`, `[::1]:${port}`]) {
      for (const path of ["/api/me", "/api/health", "/", "/api/ws-ticket"]) expect((await fetch(`http://${base}${path}`, { headers: { Host: host, ...cookie() } })).status).toBe(403);
      expect((await fetch(`http://${base}/api/ws`, { headers: { Host: host, ...cookie(), ...upgrade } })).status).toBe(403);
      await expect(open(`ws://${base}/api/ws`, { headers: { Host: host, ...cookie() } })).rejects.toThrow();
      await expect(open(`ws://${base}/api/runner`, { headers: { Host: host, Authorization: `Bearer ${MAC}` } })).rejects.toThrow();
    }
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) expect((await fetch(`http://${base}/api/me`, { headers: { Host: host, ...cookie() } })).status).toBe(200);
  });

  test("a foreign Origin is refused on HTTP and on the upgrade; another local port too", async () => {
    const { base, port } = setup();
    for (const origin of ["https://evil.example", `http://127.0.0.1:${port + 1}`, `http://localhost:${port + 1}`, `https://127.0.0.1:${port}`, "null", `http://127.0.0.1:${port}.evil.example`]) {
      expect((await fetch(`http://${base}/api/me`, { headers: { Origin: origin, ...cookie() } })).status).toBe(403);
      expect((await fetch(`http://${base}/api/ws-ticket`, { headers: { Origin: origin, ...cookie() } })).status).toBe(403);
      expect((await fetch(`http://${base}/api/ws`, { headers: { Origin: origin, ...cookie(), ...upgrade } })).status).toBe(403);
      await expect(open(`ws://${base}/api/ws`, { headers: { Origin: origin, ...cookie() } })).rejects.toThrow();
    }
    for (const origin of [`http://127.0.0.1:${port}`, `http://localhost:${port}`]) {
      expect((await fetch(`http://${base}/api/me`, { headers: { Origin: origin, ...cookie() } })).status).toBe(200);
      await open(`ws://${base}/api/ws`, { headers: { Origin: origin, ...cookie() } });
    }
  });
});

describe("runner tokens", () => {
  test("runner-<name> may claim runner-<name> and runner-<name>:*, nothing else", async () => {
    const { base } = setup();
    const auth = { headers: { Authorization: `Bearer ${MAC}` } };
    for (const id of ["runner-mac", "runner-mac:x"]) {
      const r = await open(`ws://${base}/api/runner`, auth);
      r.ws.send(JSON.stringify(hello(id)));
      await until(() => r.frames.some((m) => m.t === "welcome"));
      // Never "a cloud app's" here: a local token's name proves nothing about which computer holds it (shared/peerLink.ts isMacPeer).
      expect(r.frames.find((m) => m.t === "welcome").cloud).toBeUndefined();
      r.ws.close();
    }
    for (const id of ["instance-x", "runner-other", "runner-macx", "runner"]) {
      const r = await open(`ws://${base}/api/runner`, auth);
      r.ws.send(JSON.stringify(hello(id)));
      await until(() => r.closed.code !== undefined);
      expect(r.closed.code).toBe(4004);
    }
  });

  test("a token named after an existing runner's id claims exactly that id (and id:*), nothing else", async () => {
    const ADOPT = "i".repeat(40);
    const { base } = setup({ app: APP, "runner-mac": MAC, "instance-20260403-0633": ADOPT });
    const auth = { headers: { Authorization: `Bearer ${ADOPT}` } };
    for (const id of ["instance-20260403-0633", "instance-20260403-0633:x"]) {
      const r = await open(`ws://${base}/api/runner`, auth);
      r.ws.send(JSON.stringify(hello(id)));
      await until(() => r.frames.some((m) => m.t === "welcome"));
      r.ws.close();
    }
    for (const id of ["runner-mac", "instance-20260403-0634", "instance-20260403-06331", "instance", "runner", "app"]) {
      const r = await open(`ws://${base}/api/runner`, auth);
      r.ws.send(JSON.stringify(hello(id)));
      await until(() => r.closed.code !== undefined);
      expect(r.closed.code).toBe(4004);
    }
    // ...and runner-mac's token still can't claim the adopted id.
    const r = await open(`ws://${base}/api/runner`, { headers: { Authorization: `Bearer ${MAC}` } });
    r.ws.send(JSON.stringify(hello("instance-20260403-0633")));
    await until(() => r.closed.code !== undefined);
    expect(r.closed.code).toBe(4004);
  });

  test("tokens named runner or app, or with a malformed name, are never runner tokens", async () => {
    const RUN = "r".repeat(40);
    const BAD = ["b".repeat(40), "c".repeat(40), "d".repeat(40), "e".repeat(40), "f".repeat(40), "g".repeat(40)];
    const { base, file } = setup({
      app: APP,
      runner: RUN,
      "has:colon": BAD[0]!,
      "has space": BAD[1]!,
      "": BAD[2]!,
      ["x".repeat(81)]: BAD[3]!,
      "slash/name": BAD[4]!,
      "émoji": BAD[5]!,
    });
    // `runner` would get the owner token's wildcard (any id not starting with runner-): refused.
    await expect(open(`ws://${base}/api/runner`, { headers: { Authorization: `Bearer ${RUN}` } })).rejects.toThrow();
    for (const t of BAD) await expect(open(`ws://${base}/api/runner`, { headers: { Authorization: `Bearer ${t}` } })).rejects.toThrow();
    // The app token is still the app, never a runner.
    await expect(open(`ws://${base}/api/runner`, { headers: { Authorization: `Bearer ${APP}` } })).rejects.toThrow();
    expect([...new TokenFile(file).current().keys()]).toEqual(["app"]);
  });

  test("localRunnerName: any runner id but app and runner", () => {
    for (const n of ["runner-mac", "instance-20260403-0633", "a", "x.y_z-1", "x".repeat(80)]) expect(localRunnerName(n)).toBe(true);
    for (const n of ["app", "runner", "", "a:b", "a b", "x".repeat(81), "a/b", ".", "..", ".hidden", "-x", "_x"]) expect(localRunnerName(n)).toBe(false);
    expect(localRunnerName("x".repeat(80))).toBe(true);
    expect(localRunnerName("0x")).toBe(true);
  });

  test("the app token is never a runner; a runner token never opens the app", async () => {
    const { base } = setup();
    await expect(open(`ws://${base}/api/runner`, { headers: { Authorization: `Bearer ${APP}` } })).rejects.toThrow();
    expect((await fetch(`http://${base}/api/me`, { headers: { Authorization: `Bearer ${MAC}` } })).json()).resolves.toMatchObject({ allowed: false });
    await expect(open(`ws://${base}/api/ws`, { headers: { Authorization: `Bearer ${MAC}` } })).rejects.toThrow();
  });

  test("the file is read again when it changes; bad names, short tokens and a readable file give nothing", async () => {
    const { base, file, logs } = setup({ app: APP });
    await expect(open(`ws://${base}/api/runner`, { headers: { Authorization: `Bearer ${MAC}` } })).rejects.toThrow();
    writeFileSync(file, JSON.stringify({ app: APP, "runner-mac": MAC, "runner-b:c": "b".repeat(40), runner: "c".repeat(40), "runner-short": "s" }));
    await open(`ws://${base}/api/runner`, { headers: { Authorization: `Bearer ${MAC}` } });
    for (const t of ["b".repeat(40), "c".repeat(40), "s"]) await expect(open(`ws://${base}/api/runner`, { headers: { Authorization: `Bearer ${t}` } })).rejects.toThrow();
    chmodSync(file, 0o644);
    await expect(open(`ws://${base}/api/runner`, { headers: { Authorization: `Bearer ${MAC}` } })).rejects.toThrow();
    expect(logs.some((l) => l.includes("may be read by other users"))).toBe(true);
    chmodSync(file, 0o600);
    await open(`ws://${base}/api/runner`, { headers: { Authorization: `Bearer ${MAC}` } });
  });

  test("a token removed from the file, or rotated, closes the sockets opened with it; others stay", async () => {
    const OTHER = "o".repeat(40);
    const { base, file, logs } = setup({ app: APP, "runner-mac": MAC, "runner-other": OTHER });
    const mac = await open(`ws://${base}/api/runner`, { headers: { Authorization: `Bearer ${MAC}` } });
    const other = await open(`ws://${base}/api/runner`, { headers: { Authorization: `Bearer ${OTHER}` } });
    const app = await open(`ws://${base}/api/ws`, { headers: { Authorization: `Bearer ${APP}` } });
    const browser = await open(`ws://${base}/api/ws`, { headers: cookie() });
    // runner-mac removed, the app's token rotated, runner-other unchanged.
    writeFileSync(file, JSON.stringify({ app: "n".repeat(40), "runner-other": OTHER }));
    await until(() => mac.closed.code !== undefined && app.closed.code !== undefined);
    expect(mac.closed).toEqual({ code: 4005, reason: "token revoked" });
    expect(app.closed).toEqual({ code: 4005, reason: "token revoked" });
    await Bun.sleep(100);
    expect(other.closed.code).toBeUndefined();
    expect(browser.closed.code).toBeUndefined();
    expect(logs.some((l) => l.includes("its token was removed or changed"))).toBe(true);
  });

  test("the token file's names map to their tokens", () => {
    const dir = mkdtempSync(join(tmpdir(), "tether-tok-"));
    const f = join(dir, "t.json");
    const t = new TokenFile(f);
    expect(t.nameOf(MAC)).toBeUndefined();
    writeFileSync(f, JSON.stringify({ "runner-mac": MAC, app: APP }), { mode: 0o600 });
    expect(t.nameOf(MAC)).toBe("runner-mac");
    expect(t.nameOf(APP)).toBe("app");
    expect(t.nameOf(MAC.slice(1))).toBeUndefined();
    writeFileSync(f, "{not json");
    expect(t.nameOf(MAC)).toBeUndefined();
  });
});

describe("the app client", () => {
  test("opens the browser socket with no Origin, manages runners, and renews through /api/ws-ticket", async () => {
    const { base } = setup();
    const auth = { headers: { Authorization: `Bearer ${APP}` } };
    const app = await open(`ws://${base}/api/ws`, auth);
    const runner = await open(`ws://${base}/api/runner`, { headers: { Authorization: `Bearer ${MAC}` } });
    runner.ws.send(JSON.stringify(hello("runner-mac")));
    await until(() => app.frames.some((m) => m.t === "runners" && m.runners.length === 1));
    // An owner: the list carries no `access` (manage).
    expect(app.frames.findLast((m) => m.t === "runners").runners[0].access).toBeUndefined();
    const res = await fetch(`http://${base}/api/ws-ticket`, auth);
    expect(res.status).toBe(200);
    app.ws.send(JSON.stringify({ t: "renew", ticket: (await res.json()).ticket }));
    app.ws.send(JSON.stringify({ t: "rpc", id: "1", runnerId: "runner-mac", op: "stopAll", args: {} }));
    await until(() => runner.frames.some((m) => m.t === "rpc"));
    expect(runner.frames.find((m) => m.t === "rpc")).toMatchObject({ op: "stopAll" });
  });
});

describe("the app client's sign-in", () => {
  test("its socket is closed when it doesn't renew, and stays open when it renews through /api/ws-ticket", async () => {
    const { base } = setup(undefined, { relay: new Relay({ reauthMs: 300 }), sweepMs: 20 });
    const auth = { headers: { Authorization: `Bearer ${APP}` } };
    const idle = await open(`ws://${base}/api/ws`, auth);
    const kept = await open(`ws://${base}/api/ws`, auth);
    const ticket = async () => (await (await fetch(`http://${base}/api/ws-ticket`, auth)).json()).ticket;
    kept.ws.send(JSON.stringify({ t: "renew", ticket: await ticket() }));
    await until(() => idle.closed.code !== undefined);
    expect(idle.closed.code).toBe(4005);
    await Bun.sleep(150);
    expect(kept.closed.code).toBeUndefined();
  });
});

describe("the web build", () => {
  test("files, build.json with a query, the service worker, and the SPA fallback", async () => {
    const { base } = setup();
    const get = (p: string, h: Record<string, string> = {}) => fetch(`http://${base}${p}`, { headers: h });
    // No key needed for the page itself: it then shows the signed-out state.
    const page = await get("/");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("cache-control")).toBe("no-cache");
    expect(await page.text()).toContain("<title>Tether</title>");
    const b = await get(`/build.json?t=${Date.now()}`);
    expect(b.status).toBe(200);
    expect(b.headers.get("cache-control")).toBe("no-cache");
    expect(await b.json()).toEqual({ build: "b1" });
    const sw = await get("/sw.js");
    expect(sw.headers.get("content-type")).toContain("javascript");
    expect(await sw.text()).toContain("swLogic");
    expect((await get("/swLogic.js")).status).toBe(200);
    const asset = await get("/assets/app-123.js");
    expect(asset.headers.get("cache-control")).toContain("immutable");
    for (const p of ["/s/claude:abc", "/settings", "/s/x?y=1"]) expect(await (await get(p)).text()).toContain("<title>Tether</title>");
    for (const p of ["/missing.js", "/assets/gone.css", "/.env", "/api/nope", "/%2e%2e/secret.txt", "/..%2fsecret.txt", "/assets/../../secret.txt"]) expect((await get(p)).status).toBe(404);
    expect((await fetch(`http://${base}/`, { method: "POST" })).status).toBe(405);
  });
});

describe("the Unix socket", () => {
  test("serves runners only, with a token, and no Host check", async () => {
    const { base, socket } = setup(undefined, { socket: true });
    const r = await open(`ws+unix://${socket}:/api/runner`, { headers: { Authorization: `Bearer ${MAC}` } });
    r.ws.send(JSON.stringify(hello("runner-mac:host")));
    await until(() => r.frames.some((m) => m.t === "welcome"));
    const browser = await open(`ws://${base}/api/ws`, { headers: cookie() });
    await until(() => browser.frames.some((m) => m.t === "runners" && m.runners.some((x: any) => x.id === "runner-mac:host")));
    await expect(open(`ws+unix://${socket}:/api/runner`, { headers: { Authorization: "Bearer dev" } })).rejects.toThrow();
    await expect(open(`ws+unix://${socket}:/api/runner`, { headers: { Authorization: `Bearer ${APP}` } })).rejects.toThrow();
    await expect(open(`ws+unix://${socket}:/api/ws`, { headers: cookie() })).rejects.toThrow();
    // Nothing but /api/runner there, not even the health check.
    for (const path of ["/api/health", "/api/me", "/", "/build.json"]) expect((await fetch(`http://localhost${path}`, { unix: socket!, headers: cookie() } as RequestInit)).status).toBe(404);
    const { statSync } = await import("node:fs");
    expect(statSync(socket!).mode & 0o777).toBe(0o600);
  });
});

describe("configuration", () => {
  const env = { TETHER_LOCAL: "1", PORT: "18891", TETHER_LOCAL_KEY: KEY, TETHER_LOCAL_TOKENS: "/x/runner-tokens.json" };
  test("needs a port, a key and a token file; never with Foliation", () => {
    expect(localConfigFrom(env, "/srv/server")).toEqual({ port: 18891, browserKey: KEY, tokensFile: "/x/runner-tokens.json", staticDir: "/srv/web/dist" });
    expect(localConfigFrom({ ...env, TETHER_LOCAL_SOCKET: "/x/app.sock", TETHER_WEB_DIR: "/w" }, "/srv/server")).toMatchObject({ socket: "/x/app.sock", staticDir: "/w" });
    for (const bad of [{ PORT: "" }, { PORT: "0" }, { TETHER_LOCAL_KEY: "" }, { TETHER_LOCAL_KEY: "short" }, { TETHER_LOCAL_KEY: `${KEY};x` }, { TETHER_LOCAL_TOKENS: "" }, { FOLIATION_ISSUER: "https://f" }])
      expect(localConfigFrom({ ...env, ...bad }, "/srv/server")).toHaveProperty("error");
  });

  test("local mode without its own identify, or on any address but 127.0.0.1, refuses to start", () => {
    expect(() => startApp({ port: 0, hostname: "127.0.0.1", local: {} })).toThrow();
    const identify = async () => null;
    for (const hostname of ["0.0.0.0", "localhost", "::1"]) expect(() => startApp({ port: 0, hostname, identify, local: {} })).toThrow("127.0.0.1 only");
  });

  test("TETHER_LOCAL set to anything but 1 refuses to start (never dev mode)", async () => {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("TETHER_") && !k.startsWith("FOLIATION_")));
    for (const v of ["true", "yes", "0", ""]) {
      const proc = Bun.spawn(["bun", "src/index.ts"], { cwd: `${import.meta.dir}/..`, env: { ...clean, TETHER_LOCAL: v, PORT: "0" }, stdout: "pipe", stderr: "pipe" });
      stops.push(() => proc.kill());
      expect(await proc.exited).toBe(1);
      expect(await new Response(proc.stderr).text()).toContain('TETHER_LOCAL must be "1"');
    }
  });

  test("the server started with TETHER_LOCAL=1 refuses dev mode's runner token and answers 401 signed out", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tether-local-idx-"));
    const tokens = join(dir, "runner-tokens.json");
    writeFileSync(tokens, JSON.stringify({ "runner-mac": MAC }), { mode: 0o600 });
    const port = 20000 + Math.floor(Math.random() * 20000);
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("TETHER_") && !k.startsWith("FOLIATION_")));
    const proc = Bun.spawn(["bun", "src/index.ts"], {
      cwd: `${import.meta.dir}/..`,
      env: { ...clean, TETHER_LOCAL: "1", PORT: String(port), TETHER_LOCAL_KEY: KEY, TETHER_LOCAL_TOKENS: tokens, TETHER_WEB_DIR: dir },
      stdout: "pipe",
      stderr: "pipe",
    });
    stops.push(() => proc.kill());
    const base = `127.0.0.1:${port}`;
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      up = await fetch(`http://${base}/api/health`).then((r) => r.ok, () => false);
      if (!up) await Bun.sleep(50);
    }
    expect(up).toBe(true);
    expect((await fetch(`http://${base}/api/me`)).status).toBe(401);
    expect((await fetch(`http://${base}/api/me`, { headers: cookie() })).status).toBe(200);
    expect((await fetch(`http://${base}/api/runner`, { headers: { Authorization: "Bearer dev", ...upgrade } })).status).toBe(403);
    await open(`ws://${base}/api/runner`, { headers: { Authorization: `Bearer ${MAC}` } });
  });

  test("cookie parsing", () => {
    expect(cookieValue("a=1; tether_local_key=xyz; b=2", "tether_local_key")).toBe("xyz");
    expect(cookieValue("xtether_local_key=xyz", "tether_local_key")).toBeUndefined();
    expect(cookieValue(null, "tether_local_key")).toBeUndefined();
  });
});

describe("the content security policy", () => {
  test("every answer in local mode carries it, with this port's WebSocket; dev mode sends none", async () => {
    const { base, port } = setup();
    const csp = localCsp(port);
    expect(csp).toBe(`default-src 'self'; script-src 'self'; style-src-elem 'self' 'unsafe-inline'; style-src-attr 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self' ws://127.0.0.1:${port}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`);
    for (const [path, h] of [["/", {}], ["/s/x", {}], ["/assets/app-123.js", {}], ["/api/me", cookie()], ["/api/me", {}], ["/api/health", {}], ["/missing.js", {}]] as const) {
      const res = await fetch(`http://${base}${path}`, { headers: h });
      expect(res.headers.get("content-security-policy")).toBe(csp);
    }
    // Refusals too (a rebinding Host).
    expect((await fetch(`http://${base}/`, { headers: { Host: "evil.example" } })).headers.get("content-security-policy")).toBe(csp);
    const dev = startApp({ port: 0, hostname: "127.0.0.1", dev: true, log: () => {} });
    stops.push(dev.stop);
    expect((await fetch(`http://127.0.0.1:${dev.server.port}/api/health`)).headers.get("content-security-policy")).toBeNull();
  });
});
