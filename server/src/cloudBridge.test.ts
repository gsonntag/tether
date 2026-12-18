// The desktop app's cloud bridge (cloudBridge.ts) over real sockets: a local-mode server (the Mac) and a
// cloud server (the web app) in one process. The cloud's `identify` stands in for Foliation's edge: an
// app user token (Bearer fol_uat_…) is the owner with `tok`, X-Test-As picks runners and browsers.

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { startApp } from "./app";
import { CloudBridge, parseCloudFile, type CloudBridgeOptions } from "./cloudBridge";
import type { Viewer } from "./identity";
import { LOCAL_KEY_COOKIE, localConfigFrom, localIdentify, TokenFile } from "./local";
import { Relay } from "./relay";
import { Tickets } from "./tickets";
import { PROTOCOL_VERSION } from "../../shared/protocol";
import { parseCloudRunners, parseRunnerMessage } from "../../shared/wire";

const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).reverse().forEach((f) => f()));

const KEY = "k".repeat(40);
const APP = "a".repeat(40);
const MAC = "m".repeat(40);
const DUP = "d".repeat(40);
const GOOD = `fol_uat_${"g".repeat(43)}`;
const OTHER = `fol_uat_${"h".repeat(43)}`;

const svc = (name: string): Viewer => ({ id: `svc:${name}`, email: "", name, role: "editor", service: true, picture: "" });
const people: Record<string, Viewer> = {
  owner: { id: "u-owner", email: "o@x", name: "Owner", role: "owner", service: false, picture: "" },
  editor: { id: "u-ed", email: "ed@x", name: "Ed", role: "editor", service: false, picture: "" },
  runner: svc("runner"),
  "runner-dup": svc("runner-dup"),
  "runner-mac-x": svc("runner-mac-x"),
  "runner-local": svc("runner-local"),
  "runner-alice": svc("runner-alice"),
};
const as = (who: string) => ({ headers: { "X-Test-As": who } });

/** The web app. `edge.tokens`: app user tokens Foliation accepts; `edge.tickets`: whether /api/ws-ticket answers them. */
function cloudApp(more: Partial<Parameters<typeof startApp>[0]> = {}) {
  const edge = { tokens: new Set([GOOD, OTHER]), tickets: true };
  const identify = async (req: Request): Promise<Viewer | null> => {
    const auth = req.headers.get("authorization");
    if (auth?.startsWith("Bearer fol_uat_")) {
      if (!edge.tokens.has(auth.slice(7))) return null;
      if (new URL(req.url).pathname === "/api/ws-ticket" && !edge.tickets) return null;
      return { ...people.owner!, token: true };
    }
    return people[req.headers.get("x-test-as") ?? ""] ?? null;
  };
  const logs: string[] = [];
  const { server, stop, relay } = startApp({ port: 0, hostname: "127.0.0.1", dev: false, identify, log: (l) => logs.push(l), ...more });
  stops.push(stop);
  return { base: `127.0.0.1:${server.port}`, url: `http://127.0.0.1:${server.port}`, edge, relay, logs };
}

function writeCloud(file: string, o: Record<string, unknown>, mode = 0o600) {
  // A new file each time (as the desktop app writes it: temp file, then rename).
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify({ expiresAt: Date.now() + 3_600_000, ...o }), { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, file);
}

/** The Mac: local mode with the bridge reading `file`. */
function localApp(bridge: Partial<CloudBridgeOptions> = {}, opts: { noBridge?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tether-cloud-"));
  stops.push(() => rmSync(dir, { recursive: true, force: true }));
  const tokensPath = join(dir, "runner-tokens.json");
  writeFileSync(tokensPath, JSON.stringify({ app: APP, "runner-local": MAC, "runner-dup": DUP }), { mode: 0o600 });
  const file = join(dir, "cloud.json");
  const logs: string[] = [];
  const log = (l: string) => logs.push(l);
  const tokens = new TokenFile(tokensPath, log);
  const cloud = opts.noBridge ? undefined : new CloudBridge({ file, log, checkMs: 20, retryMinMs: 30, retryMaxMs: 120, ...bridge });
  const { server, stop } = startApp({
    port: 0,
    hostname: "127.0.0.1",
    identify: localIdentify({ browserKey: KEY, tokens, ownerName: "me" }),
    local: { tokens, tokenCheckMs: 30, ...(cloud ? { cloud } : {}) },
    log,
  });
  stops.push(stop);
  return { base: `127.0.0.1:${server.port}`, file, logs, cloud };
}

type Conn = { ws: WebSocket; frames: any[]; closed: { code?: number; reason?: string } };
function open(url: string, init?: object): Promise<Conn> {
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

const until = async (cond: () => boolean, ms = 4000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await Bun.sleep(5);
  }
};

const hello = (id: string) => JSON.stringify({ t: "hello", runner: { id, name: id, hostname: id, version: "0", protocol: PROTOCOL_VERSION, harnesses: [] } });
const send = (c: Conn, m: object) => c.ws.send(JSON.stringify(m));
const window = (local: { base: string }) => open(`ws://${local.base}/api/ws`, { headers: { Cookie: `${LOCAL_KEY_COOKIE}=${KEY}` } });
const appClient = (local: { base: string }) => open(`ws://${local.base}/api/ws`, { headers: { Authorization: `Bearer ${APP}` } });
/** A runner on the Mac (by its token). */
async function macRunner(local: { base: string }, id: string, token: string) {
  const r = await open(`ws://${local.base}/api/runner`, { headers: { Authorization: `Bearer ${token}` } });
  r.ws.send(hello(id));
  await until(() => r.frames.some((m) => m.t === "welcome"));
  return r;
}
/** A runner on the web app. */
async function cloudRunner(cloud: { base: string }, id: string, who = "runner") {
  const r = await open(`ws://${cloud.base}/api/runner`, as(who));
  r.ws.send(hello(id));
  await until(() => r.frames.some((m) => m.t === "welcome"));
  return r;
}
const listed = (c: Conn) => c.frames.filter((m) => m.t === "runners").at(-1)?.runners ?? [];
const ids = (c: Conn) => listed(c).map((r: any) => (r.via ? `${r.id}@${r.via}` : r.id)).sort();
const cloudState = (c: Conn) => c.frames.filter((m) => m.t === "cloud").at(-1);
/** Answers the next rpc this runner gets for `op` with `data`; resolves with that rpc. */
async function answer(r: Conn, op: string, data: unknown = null, from = 0) {
  await until(() => r.frames.slice(from).some((m) => m.t === "rpc" && m.op === op));
  const rpc = r.frames.slice(from).find((m) => m.t === "rpc" && m.op === op);
  send(r, { t: "result", id: rpc.id, ok: true, data });
  return rpc;
}

describe("the sign-in file", () => {
  test("parseCloudFile: an https web app and an app user token; loopback http for tests; nothing else", () => {
    const ok = parseCloudFile(JSON.stringify({ url: "https://tether--org.example.com/", token: GOOD, expiresAt: "2030-01-01T00:00:00Z", macRunnerId: "runner-mac-x" }));
    expect(ok).toEqual({ url: "https://tether--org.example.com", host: "tether--org.example.com", token: GOOD, expiresAt: Date.parse("2030-01-01T00:00:00Z"), macRunnerId: "runner-mac-x" });
    expect(parseCloudFile(JSON.stringify({ url: "http://127.0.0.1:9", token: GOOD, expiresAt: 5 }))).toMatchObject({ url: "http://127.0.0.1:9" });
    const bad = [
      "nope",
      "[]",
      { url: "http://tether.example", token: GOOD, expiresAt: 5 },
      { url: "https://u:p@tether.example", token: GOOD, expiresAt: 5 },
      { url: "https://tether.example/x", token: GOOD, expiresAt: 5 },
      { url: "https://tether.example?a=1", token: GOOD, expiresAt: 5 },
      // a Foliation login or service token is never sent to the web app
      { url: "https://tether.example", token: `fol_pat_${"x".repeat(40)}`, expiresAt: 5 },
      { url: "https://tether.example", token: `fol_svc_${"x".repeat(40)}`, expiresAt: 5 },
      { url: "https://tether.example", token: GOOD },
      { url: "https://tether.example", token: GOOD, expiresAt: "soon" },
      { url: "https://tether.example", token: GOOD, expiresAt: 5, macRunnerId: "runner-local:x" },
    ];
    for (const b of bad) {
      const r = parseCloudFile(typeof b === "string" ? b : JSON.stringify(b));
      expect("error" in r).toBe(true);
      expect(JSON.stringify(r)).not.toContain("x".repeat(40));
    }
  });

  test("local mode's TETHER_LOCAL_CLOUD: an absolute path, or unset", () => {
    const env = { PORT: "1234", TETHER_LOCAL_KEY: KEY, TETHER_LOCAL_TOKENS: "/t.json" };
    expect(localConfigFrom(env, "/srv")).not.toHaveProperty("cloudFile");
    expect(localConfigFrom({ ...env, TETHER_LOCAL_CLOUD: "/u/cloud.json" }, "/srv")).toMatchObject({ cloudFile: "/u/cloud.json" });
    expect(localConfigFrom({ ...env, TETHER_LOCAL_CLOUD: "cloud.json" }, "/srv")).toHaveProperty("error");
    // Still never Foliation's identity: the bridge is a client.
    expect(localConfigFrom({ ...env, TETHER_LOCAL_CLOUD: "/u/cloud.json", FOLIATION_ISSUER: "https://i" }, "/srv")).toHaveProperty("error");
  });

  test("no file: the window gets exactly what it gets without the bridge", async () => {
    const withBridge = localApp();
    const without = localApp({}, { noBridge: true });
    const seen: string[][] = [];
    for (const local of [withBridge, without]) {
      const mac = await macRunner(local, "runner-local", MAC);
      const w = await window(local);
      await until(() => ids(w).includes("runner-local"));
      send(w, { t: "rpc", id: "1", runnerId: "runner-local", op: "ping", args: {} });
      await answer(mac, "ping", { pong: true });
      await until(() => w.frames.some((m) => m.t === "result"));
      seen.push(w.frames.map((m) => JSON.stringify({ ...m, ...(m.runners ? { runners: m.runners.map((r: any) => ({ ...r, connectedAt: 0 })) } : {}) })));
    }
    expect(seen[0]).toEqual(seen[1]!);
    expect(seen[0]!.some((f) => f.includes('"cloud"'))).toBe(false);
  });

  test("a file others may read is ignored, and said so", async () => {
    const cloud = cloudApp();
    await cloudRunner(cloud, "host-a");
    const local = localApp();
    writeCloud(local.file, { url: cloud.url, token: GOOD }, 0o644);
    const w = await window(local);
    await until(() => local.logs.some((l) => l.includes("may be read by other users")));
    await Bun.sleep(150);
    expect(ids(w)).toEqual([]);
    expect(cloudState(w)).toBeUndefined();
    expect(local.logs.join("\n")).not.toContain(GOOD);
  });
});

describe("with a sign-in", () => {
  test("the web app's runners join the window's, marked via cloud; rpcs, subscriptions, presence and notices go to the right side", async () => {
    const cloud = cloudApp();
    const host = await cloudRunner(cloud, "host-a");
    const local = localApp();
    const mac = await macRunner(local, "runner-local", MAC);
    writeCloud(local.file, { url: cloud.url, token: GOOD });
    const w = await window(local);
    await until(() => ids(w).includes("host-a@cloud"));
    expect(ids(w)).toEqual(["host-a@cloud", "runner-local"]);
    await until(() => cloudState(w)?.state === "connected");
    expect(cloudState(w)).toEqual({ t: "cloud", state: "connected", host: cloud.base });
    // The web app's hello is never forwarded: the window has the local one only.
    expect(w.frames.filter((m) => m.t === "hello")).toHaveLength(1);

    // An rpc for the web app's runner goes there, and its answer comes back with the window's id.
    send(w, { t: "rpc", id: "r1", runnerId: "host-a", op: "listSessions", args: {} });
    await answer(host, "listSessions", { sessions: [] });
    await until(() => w.frames.some((m) => m.t === "result" && m.id === "r1"));
    expect(w.frames.find((m) => m.id === "r1")).toMatchObject({ ok: true, data: { sessions: [] } });
    expect(mac.frames.some((m) => m.t === "rpc" && m.op === "listSessions")).toBe(false);
    // One for the Mac's runner stays here.
    send(w, { t: "rpc", id: "r2", runnerId: "runner-local", op: "listSessions", args: {} });
    await answer(mac, "listSessions", { sessions: [] });
    await until(() => w.frames.some((m) => m.t === "result" && m.id === "r2"));

    // A subscription on the web app: its events reach the window.
    send(w, { t: "rpc", id: "s1", runnerId: "host-a", op: "subscribe", args: { sessionId: "x1" } });
    await answer(host, "subscribe", { snapshot: null });
    await until(() => w.frames.some((m) => m.id === "s1"));
    send(host, { t: "event", sessionId: "x1", seq: 1, event: { type: "status", status: "idle" } });
    await until(() => w.frames.some((m) => m.t === "event" && m.runnerId === "host-a" && m.sessionId === "x1"));

    // Presence on the web app's runner: its runner hears the device, the Mac's doesn't.
    send(w, { t: "presence", deviceId: "dev1", runnerId: "host-a", sessionId: "x1" });
    await until(() => host.frames.some((m) => m.t === "viewers" && m.sessions.x1?.includes("dev1")));
    send(w, { t: "presence", deviceId: "dev1", runnerId: "runner-local", sessionId: "y1" });
    await until(() => mac.frames.some((m) => m.t === "viewers" && m.sessions.y1?.includes("dev1")));
    await until(() => host.frames.filter((m) => m.t === "viewers").at(-1).sessions.x1 === undefined);

    // The web app's notifications pass through (the bridge's socket asked for them).
    send(host, { t: "notify", n: { kind: "finished", title: "Done", body: "x" } });
    await until(() => w.frames.some((m) => m.t === "notify" && m.runnerId === "host-a"));

    // The app client (the app's main process) is paired too: it follows the web app's runners (hosts
    // moved to Foliation), gets their notifications (the system's) and its rpcs reach them.
    const app = await appClient(local);
    await until(() => cloudState(app)?.state === "connected");
    await until(() => ids(app).includes("host-a@cloud"));
    expect(ids(app)).toEqual(["host-a@cloud", "runner-local"]);
    send(host, { t: "notify", n: { kind: "finished", title: "Done again", body: "y" } });
    await until(() => app.frames.some((m) => m.t === "notify" && m.runnerId === "host-a" && m.n.title === "Done again"));
    send(app, { t: "rpc", id: "a1", runnerId: "host-a", op: "harnessLoginStatus", args: { harness: "claude" } });
    await answer(host, "harnessLoginStatus", { state: "signedIn" });
    await until(() => app.frames.some((m) => m.t === "result" && m.id === "a1"));
    // Each closed window or app client closes its socket to the web app.
    expect(cloud.relay.stats().browsers).toBe(2);
    w.ws.close();
    await until(() => cloud.relay.stats().browsers === 1);
    app.ws.close();
    await until(() => cloud.relay.stats().browsers === 0);
  });

  test("a runner on both shows once, from here; This Mac's cloud alias and a cloud runner-local never show", async () => {
    const cloud = cloudApp();
    const cloudDup = await cloudRunner(cloud, "runner-dup", "runner-dup");
    await cloudRunner(cloud, "runner-mac-x", "runner-mac-x");
    await cloudRunner(cloud, "runner-local", "runner-local");
    await cloudRunner(cloud, "host-a");
    const local = localApp();
    await macRunner(local, "runner-local", MAC);
    const dup = await macRunner(local, "runner-dup", DUP);
    writeCloud(local.file, { url: cloud.url, token: GOOD, macRunnerId: "runner-mac-x" });
    const w = await window(local);
    await until(() => ids(w).includes("host-a@cloud"));
    expect(ids(w)).toEqual(["host-a@cloud", "runner-dup", "runner-local"]);
    // The one on both is marked as on the web app too (the app's SSH fallback looks at that); This Mac never is.
    await until(() => listed(w).find((r: any) => r.id === "runner-dup")?.alsoVia === "cloud");
    expect(listed(w).find((r: any) => r.id === "runner-local").alsoVia).toBeUndefined();
    expect(listed(w).find((r: any) => r.id === "host-a").alsoVia).toBeUndefined();
    // It leaves the web app: the mark goes.
    cloudDup.ws.close();
    await until(() => listed(w).find((r: any) => r.id === "runner-dup")?.alsoVia === undefined);
    expect(ids(w)).toEqual(["host-a@cloud", "runner-dup", "runner-local"]);
    send(w, { t: "rpc", id: "1", runnerId: "runner-dup", op: "ping", args: {} });
    await answer(dup, "ping");
    await until(() => w.frames.some((m) => m.id === "1"));
    expect(cloudDup.frames.some((m) => m.t === "rpc")).toBe(false);
  });

  test("a runner that changes sides is listed offline once, then online on the other; its old routes end", async () => {
    const cloud = cloudApp();
    const cloudDup = await cloudRunner(cloud, "runner-dup", "runner-dup");
    const local = localApp();
    await macRunner(local, "runner-local", MAC);
    const dup = await macRunner(local, "runner-dup", DUP);
    writeCloud(local.file, { url: cloud.url, token: GOOD });
    const w = await window(local);
    await until(() => cloudState(w)?.state === "connected");
    await until(() => ids(w).includes("runner-dup"));

    // SSH drops: the same id comes back through the web app.
    let from = w.frames.length;
    dup.ws.close();
    await until(() => ids(w).includes("runner-dup@cloud"));
    const lists = w.frames.slice(from).filter((m) => m.t === "runners").map((m) => m.runners.map((r: any) => r.id).sort().join(","));
    expect(lists).toEqual(["runner-local", "runner-dup,runner-local"]);
    send(w, { t: "rpc", id: "sub", runnerId: "runner-dup", op: "subscribe", args: { sessionId: "s1" } });
    await answer(cloudDup, "subscribe", { snapshot: null });
    send(w, { t: "rpc", id: "term", runnerId: "runner-dup", op: "openTerminal", args: { sessionId: "s1", cols: 80, rows: 24 } });
    await until(() => cloudDup.frames.some((m) => m.t === "rpc" && m.op === "openTerminal"));
    const opened = cloudDup.frames.find((m) => m.t === "rpc" && m.op === "openTerminal");
    // Answered with the attach id the web app named.
    send(cloudDup, { t: "result", id: opened.id, ok: true, data: { attachId: opened.args.attachId, target: "t" } });
    await until(() => w.frames.some((m) => m.id === "term"));
    const attachId = w.frames.find((m) => m.id === "term").data.attachId;
    send(cloudDup, { t: "term", attachId, data: "aGk=" });
    await until(() => w.frames.some((m) => m.t === "term" && m.attachId === attachId));

    // An rpc still waiting on the web app when SSH comes back fails then; its late answer goes nowhere.
    send(w, { t: "rpc", id: "slow", runnerId: "runner-dup", op: "listSessions", args: {} });
    await until(() => cloudDup.frames.some((m) => m.t === "rpc" && m.op === "listSessions"));
    const slow = cloudDup.frames.find((m) => m.t === "rpc" && m.op === "listSessions");
    // SSH is back: listed offline, then from here; the web app's subscription and terminal end.
    from = w.frames.length;
    const dup2 = await macRunner(local, "runner-dup", DUP);
    await until(() => listed(w).some((r: any) => r.id === "runner-dup" && !r.via));
    const after = w.frames.slice(from).filter((m) => m.t === "runners").map((m) => m.runners.map((r: any) => (r.via ? `${r.id}@cloud` : r.id)).sort().join(","));
    expect(after).toEqual(["runner-local", "runner-dup,runner-local"]);
    expect(w.frames.slice(from)).toContainEqual({ t: "termEnd", attachId, reason: "This computer is now reached another way." });
    await until(() => cloudDup.frames.some((m) => m.t === "unwatched" && m.sessionIds.includes("s1")));
    await until(() => cloudDup.frames.some((m) => m.t === "rpc" && m.op === "closeTerminal" && m.args.attachId === attachId));
    expect(w.frames.filter((m) => m.id === "slow")).toEqual([{ t: "result", id: "slow", ok: false, error: "This computer is now reached another way. Try again." }]);
    send(cloudDup, { t: "result", id: slow.id, ok: true, data: { sessions: [] } });
    // The web app's output for the old terminal no longer reaches the window; rpcs go here again.
    const n = w.frames.length;
    send(cloudDup, { t: "event", sessionId: "s1", seq: 2, event: { type: "status", status: "idle" } });
    send(w, { t: "rpc", id: "again", runnerId: "runner-dup", op: "ping", args: {} });
    await answer(dup2, "ping");
    await until(() => w.frames.some((m) => m.id === "again"));
    expect(w.frames.slice(n).some((m) => m.t === "event")).toBe(false);
    expect(w.frames.filter((m) => m.id === "slow")).toHaveLength(1);
  });

  test("a protocol mismatch hides the web app's runners and the window says so", async () => {
    const cloud = cloudApp();
    await cloudRunner(cloud, "host-a");
    // This Mac's build is older than the web app's.
    const local = localApp({ protocol: PROTOCOL_VERSION - 1 });
    await macRunner(local, "runner-local", MAC);
    writeCloud(local.file, { url: cloud.url, token: GOOD });
    const w = await window(local);
    await until(() => cloudState(w)?.state === "mismatch");
    const notice: string = cloudState(w).notice;
    expect(notice).toContain("different version of Tether");
    expect(notice).toContain("rebuild");
    await Bun.sleep(150);
    expect(ids(w)).toEqual(["runner-local"]);
    // It doesn't keep dialling.
    expect(cloud.relay.stats().browsers).toBe(0);
    expect(cloud.logs.filter((l) => l.includes("browser")).length).toBeLessThan(3);
  });

  test("what the window looks at on the web app is told to it again after the link comes back", async () => {
    const cloud = cloudApp();
    const host = await cloudRunner(cloud, "host-a");
    const local = localApp();
    writeCloud(local.file, { url: cloud.url, token: GOOD });
    const w = await window(local);
    await until(() => ids(w).includes("host-a@cloud"));
    send(w, { t: "presence", deviceId: "dev1", runnerId: "host-a", sessionId: "x1" });
    await until(() => host.frames.some((m) => m.t === "viewers" && m.sessions.x1?.includes("dev1")));
    // Signed out and in again: the window says nothing new, the web app still learns it.
    rmSync(local.file);
    await until(() => host.frames.filter((m) => m.t === "viewers").at(-1).sessions.x1 === undefined);
    writeCloud(local.file, { url: cloud.url, token: GOOD });
    await until(() => host.frames.filter((m) => m.t === "viewers").at(-1).sessions.x1?.includes("dev1"));
  });

  test("the file removed: the web app's runners go, the link closes; written again: they're back", async () => {
    const cloud = cloudApp();
    await cloudRunner(cloud, "host-a");
    const local = localApp();
    writeCloud(local.file, { url: cloud.url, token: GOOD });
    const w = await window(local);
    await until(() => ids(w).includes("host-a@cloud"));
    rmSync(local.file);
    await until(() => cloudState(w)?.state === "off");
    expect(ids(w)).toEqual([]);
    await until(() => cloud.relay.stats().browsers === 0);
    writeCloud(local.file, { url: cloud.url, token: GOOD });
    await until(() => ids(w).includes("host-a@cloud"));
  });

  test("a token that runs out with no fresh one written: the link closes; a fresh one brings it back", async () => {
    const cloud = cloudApp();
    await cloudRunner(cloud, "host-a");
    const local = localApp();
    writeCloud(local.file, { url: cloud.url, token: GOOD, expiresAt: Date.now() + 600 });
    const w = await window(local);
    await until(() => ids(w).includes("host-a@cloud"));
    await until(() => cloudState(w)?.state === "expired", 3000);
    expect(ids(w)).toEqual([]);
    await until(() => cloud.relay.stats().browsers === 0);
    send(w, { t: "rpc", id: "x", runnerId: "host-a", op: "ping", args: {} });
    await until(() => w.frames.some((m) => m.id === "x"));
    expect(w.frames.find((m) => m.id === "x")).toMatchObject({ ok: false, error: "That runner is offline." });
    writeCloud(local.file, { url: cloud.url, token: OTHER });
    await until(() => ids(w).includes("host-a@cloud"));
  });

  test("an expired token isn't used; a fresh one in the file connects", async () => {
    const cloud = cloudApp();
    await cloudRunner(cloud, "host-a");
    const local = localApp();
    writeCloud(local.file, { url: cloud.url, token: GOOD, expiresAt: Date.now() - 1000 });
    const w = await window(local);
    await until(() => cloudState(w)?.state === "expired");
    expect(cloudState(w).notice).toBeUndefined();
    expect(cloud.relay.stats().browsers).toBe(0);
    writeCloud(local.file, { url: cloud.url, token: OTHER });
    await until(() => ids(w).includes("host-a@cloud"));
  });
});

describe("the web app ends the link", () => {
  test("renews keep it open; a ticket that never renews: closed (4005), its runners go, and Foliation's refusal shows", async () => {
    const cloud = cloudApp({ relay: new Relay({ reauthMs: 400, tickets: new Tickets({ ttlMs: 400 }) }), sweepMs: 20 });
    await cloudRunner(cloud, "host-a");
    const local = localApp({ renewMs: 100, authRetryMs: 300 });
    writeCloud(local.file, { url: cloud.url, token: GOOD });
    const w = await window(local);
    await until(() => ids(w).includes("host-a@cloud"));
    // Past the web app's sign-in deadline: renewed, still there.
    await Bun.sleep(900);
    expect(ids(w)).toEqual(["host-a@cloud"]);
    // Foliation stops answering the token's ticket requests.
    cloud.edge.tickets = false;
    await until(() => !ids(w).includes("host-a@cloud"), 3000);
    await until(() => cloudState(w)?.state === "signedOut");
    expect(cloudState(w).notice).toContain("Sign in again");
    // The window itself stays open (its own sign-in is local).
    expect(w.closed.code).toBeUndefined();
    // Not a tight loop: a slow retry, which works once Foliation answers again.
    cloud.edge.tickets = true;
    await until(() => ids(w).includes("host-a@cloud"), 3000);
    await until(() => cloudState(w)?.state === "connected");
    expect(cloudState(w).notice).toBeUndefined();
  });

  test("Foliation refusing the token for one window drops every window's link at once; all come back when it answers again", async () => {
    const cloud = cloudApp();
    await cloudRunner(cloud, "host-a");
    const local = localApp({ authRetryMs: 300 });
    writeCloud(local.file, { url: cloud.url, token: GOOD });
    const w1 = await window(local);
    const w2 = await window(local);
    await until(() => ids(w1).includes("host-a@cloud") && ids(w2).includes("host-a@cloud"));
    cloud.edge.tickets = false;
    const w3 = await window(local);
    await until(() => cloudState(w3)?.state === "signedOut");
    // Not left until the web app's 5-minute deadline: gone now.
    await until(() => cloud.relay.stats().browsers === 0);
    expect(ids(w1)).toEqual([]);
    expect(cloudState(w1).state).toBe("signedOut");
    cloud.edge.tickets = true;
    await until(() => [w1, w2, w3].every((w) => ids(w).includes("host-a@cloud")), 3000);
  });

  test("4401 (the app user token revoked): its runners go, the window and app client hear it, nothing redials until a fresh token", async () => {
    // A fake edge: Foliation closes a revoked token's sockets with 4401 (the real server never does).
    const socks = new Set<ServerWebSocket<unknown>>();
    let dials = 0;
    const edge = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        const url = new URL(req.url);
        const ok = req.headers.get("authorization") === `Bearer ${GOOD}` || req.headers.get("authorization") === `Bearer ${OTHER}`;
        if (!ok) return new Response("no", { status: 401 });
        if (url.pathname === "/api/ws-ticket") return Response.json({ ticket: "abc.def" });
        if (url.pathname === "/api/ws" && url.searchParams.get("notices") === "1" && srv.upgrade(req, { data: undefined })) return;
        return new Response("nf", { status: 404 });
      },
      websocket: {
        open(ws) {
          dials++;
          socks.add(ws);
          ws.send(JSON.stringify({ t: "hello", user: { name: "o", email: "o@x" }, protocol: PROTOCOL_VERSION }));
          ws.send(JSON.stringify({ t: "runners", runners: [{ id: "host-z", name: "z", hostname: "z", version: "0", protocol: PROTOCOL_VERSION, harnesses: [], connectedAt: 1 }] }));
        },
        message() {},
        close(ws) {
          socks.delete(ws);
        },
      },
    });
    stops.push(() => edge.stop(true));
    const local = localApp();
    writeCloud(local.file, { url: `http://127.0.0.1:${edge.port}`, token: GOOD });
    const w = await window(local);
    const app = await appClient(local);
    await until(() => ids(w).includes("host-z@cloud") && ids(app).includes("host-z@cloud"));
    for (const s of socks) s.close(4401, "user_token_invalid");
    await until(() => cloudState(w)?.state === "revoked");
    expect(ids(w)).toEqual([]);
    expect(cloudState(w).notice).toContain("revoked");
    await until(() => cloudState(app)?.state === "revoked");
    await Bun.sleep(250);
    // One socket each for the window and the app client, and no more.
    expect(dials).toBe(2);
    // The app re-mints and writes the file: it connects again.
    writeCloud(local.file, { url: `http://127.0.0.1:${edge.port}`, token: OTHER });
    await until(() => ids(w).includes("host-z@cloud") && ids(app).includes("host-z@cloud"));
    expect(dials).toBe(4);
    await until(() => cloudState(w)?.state === "connected");
  });
});

describe("the web app (not local mode)", () => {
  test("notifications only to sockets that ask with ?notices=1 and are owners or app user tokens; no via", async () => {
    const cloud = cloudApp();
    const plain = await open(`ws://${cloud.base}/api/ws`, as("owner"));
    const asked = await open(`ws://${cloud.base}/api/ws?notices=1`, as("owner"));
    const tok = await open(`ws://${cloud.base}/api/ws?notices=1`, { headers: { Authorization: `Bearer ${GOOD}` } });
    const editor = await open(`ws://${cloud.base}/api/ws?notices=1`, as("editor"));
    const r = await open(`ws://${cloud.base}/api/runner`, as("runner"));
    r.ws.send(JSON.stringify({ t: "hello", runner: { id: "box", name: "box", hostname: "box", version: "0", protocol: PROTOCOL_VERSION, harnesses: [], shared: [{ email: "ed@x", access: "drive" }] } }));
    await until(() => [plain, asked, tok, editor].every((c) => ids(c).includes("box")));
    send(r, { t: "notify", n: { kind: "finished", title: "Done", body: "x" } });
    await until(() => asked.frames.some((m) => m.t === "notify") && tok.frames.some((m) => m.t === "notify"));
    await Bun.sleep(100);
    expect(plain.frames.some((m) => m.t === "notify")).toBe(false);
    expect(editor.frames.some((m) => m.t === "notify")).toBe(false);
    for (const c of [plain, asked, tok, editor]) expect(c.frames.some((m) => m.t === "cloud" || m.runners?.some((x: any) => x.via))).toBe(false);
  });

  test("peer links: off unless asked; on, only between one person's runners", async () => {
    const off = cloudApp();
    const a = await cloudRunner(off, "host-a");
    await cloudRunner(off, "runner-alice", "runner-alice");
    await Bun.sleep(50);
    expect(a.frames.some((m) => m.t === "peerRunners")).toBe(false);

    const on = cloudApp({ peerLinks: true });
    const b = await cloudRunner(on, "host-b");
    await cloudRunner(on, "runner-alice", "runner-alice");
    await until(() => b.frames.some((m) => m.t === "peerRunners" && m.runners.some((x: any) => x.id === "runner-alice")));

    // runner-local is the Mac only on the Mac's own server: on the web app it is never a peer, so a
    // token named that can't start sessions elsewhere without asking (shared/peerLink.ts).
    const fake = await cloudRunner(on, "runner-local", "runner-local");
    await Bun.sleep(100);
    expect(b.frames.filter((m) => m.t === "peerRunners").at(-1).runners.map((x: any) => x.id)).toEqual(["runner-alice"]);
    expect(fake.frames.some((m) => m.t === "peerRunners")).toBe(false);
    send(fake, { t: "peer", to: "host-b", m: { k: "req", rid: "r1", op: "start", args: {} } });
    await until(() => fake.frames.some((m) => m.t === "peer" && m.m.k === "res" && m.m.rid === "r1"));
    expect(fake.frames.find((m) => m.t === "peer").m.ok).toBe(false);
    expect(b.frames.some((m) => m.t === "peer")).toBe(false);

    // Two tenants (an owner map): each runner reaches only its own person's.
    const owners = new Map([["runner", new Set(["o@x"])], ["runner-alice", new Set(["alice@x"])]]);
    const split = cloudApp({ peerLinks: true, owners });
    const c = await cloudRunner(split, "host-c");
    await cloudRunner(split, "runner-alice", "runner-alice");
    await Bun.sleep(100);
    expect(c.frames.filter((m) => m.t === "peerRunners").every((m) => m.runners.length === 0)).toBe(true);
  });
});

describe("wire", () => {
  test("a runner can't claim via; the bridge's parse marks the web app's runners and keeps what the cloud set", () => {
    const h = parseRunnerMessage(JSON.stringify({ t: "hello", runner: { id: "x", name: "x", hostname: "x", version: "0", protocol: PROTOCOL_VERSION, harnesses: [], via: "cloud", access: "view", connectedAt: 5 } }));
    expect(h?.t === "hello" && h.runner).not.toHaveProperty("via");
    const list = parseCloudRunners([
      { id: "a", name: "a", hostname: "a", version: "0", protocol: PROTOCOL_VERSION, harnesses: [], connectedAt: 7, access: "view", via: "local", evil: 1 },
      { id: "b", hostname: "b", version: "0", protocol: PROTOCOL_VERSION, harnesses: [], access: "manage" },
      { id: 5 },
      null,
    ]);
    expect(list).toEqual([
      { id: "a", name: "a", hostname: "a", version: "0", protocol: PROTOCOL_VERSION, harnesses: [], connectedAt: 7, access: "view", via: "cloud" },
      { id: "b", name: "b", hostname: "b", version: "0", protocol: PROTOCOL_VERSION, harnesses: [], via: "cloud" },
    ]);
    expect(parseCloudRunners("x")).toEqual([]);
  });
});
