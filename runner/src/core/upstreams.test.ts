// One runner serving two servers at once (upstreams.ts): the primary (A, "the cloud") and one from
// TETHER_UPSTREAMS_DIR (B, "a Mac"). Both see the sessions and their live events, each gets only what
// it asked for, and one going away never touches the other.

import { afterEach, describe, expect, test } from "bun:test";
import type { Server, ServerWebSocket } from "bun";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLOSE_PROTOCOL, type PushKeys } from "../../../shared/protocol";
import { PushSender } from "../modules/push/sender";
import { pushModule, Notifier } from "../modules/push";
import { SubscriptionStore } from "../modules/push/store";
import webpush from "web-push";
import { createECDH, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { redact } from "../credentials";
import { saveConfig } from "../config";
import { Attaches } from "../terminal/attach";
import type { Pty, PtyOptions } from "../terminal/pty";
import { Tmux, type TmuxSession } from "../terminal/tmux";
import { FakeAdapter } from "./fakeAdapter";
import { PeerPort } from "./peerPort";
import { createRunner } from "./runner";
import { cleanLabel, endpointKey, PRIMARY, readUpstreamFile, Upstreams } from "./upstreams";

const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of stops.splice(0).reverse()) await f();
});

async function until(cond: () => boolean, ms = 8000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

/** A stand-in for a relay: records what the runner sends, and talks back. */
function fakeServer(token: string, o: { onHello?: (ws: ServerWebSocket<unknown>) => boolean; push?: PushKeys; tokens?: () => string[]; cloud?: () => boolean } = {}) {
  const frames: any[] = [];
  const results = new Map<string, any>();
  let sock: ServerWebSocket<unknown> | undefined;
  let connects = 0;
  let dials = 0;
  const server: Server<unknown> = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      if (req.headers.get("upgrade")) dials++;
      const ok = o.tokens ? o.tokens() : [token];
      if (!ok.some((t) => req.headers.get("authorization") === `Bearer ${t}`)) return new Response("no", { status: 401 });
      return srv.upgrade(req, { data: undefined }) ? undefined : new Response("expected a WebSocket", { status: 426 });
    },
    websocket: {
      open: (ws) => void ((sock = ws), connects++),
      message(ws, raw) {
        const m = JSON.parse(String(raw));
        frames.push(m);
        if (m.t === "ping") ws.send(JSON.stringify({ t: "pong" }));
        if (m.t === "hello" && (o.onHello?.(ws) ?? true)) ws.send(JSON.stringify({ t: "welcome", ...(o.push ? { push: o.push } : {}), ...(o.cloud?.() ? { cloud: true } : {}) }));
        if (m.t === "result") results.set(m.id, m);
      },
      close: (ws) => void (sock === ws && (sock = undefined)),
    },
  });
  stops.push(() => server.stop(true));
  const send = (m: unknown) => sock!.send(JSON.stringify(m));
  return {
    server,
    frames,
    url: `http://127.0.0.1:${server.port}`,
    get connects() {
      return connects;
    },
    /** WebSocket upgrades asked for, refused ones too */
    get dials() {
      return dials;
    },
    connected: () => !!sock,
    send,
    of: (t: string) => frames.filter((f) => f.t === t),
    take: () => frames.splice(0),
    hellos: () => frames.filter((f) => f.t === "hello").map((f) => f.runner),
    /** Drops the socket from the server's side (the runner reconnects). */
    drop: () => sock?.close(1000, "bye"),
    /** Closes the socket from the server's side with a code. */
    close: (code: number, reason: string) => sock?.close(code, reason),
    async rpc(id: string, op: string, args: unknown = {}, loginOwner?: string) {
      results.delete(id);
      send({ t: "rpc", id, op, args, ...(loginOwner ? { loginOwner } : {}) });
      await until(() => results.has(id));
      return results.get(id);
    },
  };
}
type Fake = ReturnType<typeof fakeServer>;

/** A PTY the test drives: output by `emit`; it records input. */
class FakePty implements Pty {
  static all: FakePty[] = [];
  pid = 1;
  written: string[] = [];
  closed = false;
  constructor(
    readonly argv: string[],
    readonly opts: PtyOptions,
  ) {
    FakePty.all.push(this);
  }
  write(d: string | Uint8Array) {
    this.written.push(typeof d === "string" ? d : new TextDecoder().decode(d));
  }
  resize() {}
  emit(s: string) {
    this.opts.onData(new TextEncoder().encode(s));
  }
  close() {
    this.closed = true;
    this.opts.onExit?.(null);
  }
  exited = Promise.resolve<number | null>(null);
}

/** tmux in memory with one project shell, so terminals can be opened without a real tmux. */
class ShellTmux extends Tmux {
  shells: TmuxSession[] = [{ name: "sh-p-1", kind: "shell", projectPath: "/p", n: 1 }];
  constructor() {
    super({ socket: "fake-upstreams", exec: async () => ({ code: 1, stdout: "", stderr: "fake" }) });
  }
  override async list() {
    return this.shells;
  }
  override async has(name: string) {
    return this.shells.some((s) => s.name === name);
  }
}

function writeUpstream(dir: string, name: string, body: object, mode = 0o600) {
  const path = join(dir, `${name}.json`);
  writeFileSync(path, JSON.stringify(body), { mode });
  chmodSync(path, mode);
  return path;
}

/** A runner on A (primary) and, through the upstreams folder, B. */
async function world(o: { terminal?: boolean; noB?: boolean; max?: number; pushA?: PushKeys; pushB?: PushKeys; beforeStart?: (r: ReturnType<typeof createRunner>) => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tether-upstreams-"));
  const prefsFile = join(dir, "runner.json");
  saveConfig({ runnerId: "runner-x" }, prefsFile);
  const A = fakeServer("token-a-0123456789abcdef", { push: o.pushA });
  const B = fakeServer("token-b-0123456789abcdef", { push: o.pushB });
  const updir = join(dir, "upstreams.d");
  mkdirSync(updir, { mode: 0o700 });
  if (!o.noB) writeUpstream(updir, "desktop-b", { url: B.url, token: "token-b-0123456789abcdef", kind: "desktop", label: "Tether on mac" });
  const adapter = new FakeAdapter();
  const logs: string[] = [];
  const r = createRunner({
    url: A.url,
    token: "token-a-0123456789abcdef",
    primaryMeta: { kind: "cloud", label: "tether.example" },
    upstreamsDir: updir,
    upstreamsScanMs: 40,
    ...(o.max !== undefined ? { upstreamsMax: o.max } : {}),
    runnerId: "runner-x",
    name: "box",
    version: "0",
    detectHarnesses: async () => [{ id: "claude", version: "0" }],
    adapters: [adapter],
    prefsFile,
    log: (l) => logs.push(l),
    connection: { backoff: () => 40, dialTimeoutMs: 1000 },
    core: { evictMs: 60_000 },
    ...(o.terminal ? { terminal: { tmux: new ShellTmux(), hookSocket: null, spawn: (argv, opts) => new FakePty(argv, opts), pollMs: 60_000 } } : {}),
  });
  stops.push(() => r.stop());
  o.beforeStart?.(r);
  await r.start();
  await until(() => A.connected() && (o.noB || B.connected()) && r.upstreams.connected(PRIMARY) && (o.noB || r.upstreams.connected("desktop-b")));
  return { dir, updir, A, B, r, adapter, logs };
}

const events = (s: Fake, sessionId: string) => s.of("event").filter((e) => e.sessionId === sessionId);
const user = (id: string, text = id) => ({ id, role: "user" as const, ts: 0, parts: [{ type: "text" as const, text }] });

describe("without TETHER_UPSTREAMS_DIR", () => {
  test("the runner serves its one server, exactly as before: no upstreams in hello, nothing scanned", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tether-upstreams-off-"));
    const A = fakeServer("token-a-0123456789abcdef");
    const r = createRunner({ url: A.url, token: "token-a-0123456789abcdef", runnerId: "runner-y", name: "box", version: "0", detectHarnesses: async () => [], log: () => {}, prefsFile: join(dir, "runner.json") });
    stops.push(() => r.stop());
    await r.start();
    await until(() => r.upstreams.connected());
    expect(r.upstreams.multiHome).toBe(false);
    expect(r.upstreams.ids()).toEqual([PRIMARY]);
    expect(A.hellos()[0].upstreams).toBeUndefined();
    expect(await r.ops.handle("setRunnerName", { name: "renamed" })).toMatchObject({ ok: true });
    await until(() => A.hellos().length === 2);
    expect(A.hellos()[1].upstreams).toBeUndefined();
    expect(A.hellos()[1].name).toBe("renamed");
  });
});

describe("two servers", () => {
  test("both get hello, each naming the other; a rename reaches both; summaries reach both with the same epoch and seq", async () => {
    const { A, B, r, adapter } = await world();
    // Each names the other, connected (the first hello may have gone before the other connected).
    await until(() => A.hellos().at(-1)?.upstreams?.[0]?.connected === true && B.hellos().at(-1)?.upstreams?.[0]?.connected === true);
    expect(A.hellos().at(-1).upstreams).toEqual([{ kind: "desktop", label: "Tether on mac", connected: true }]);
    expect(B.hellos().at(-1).upstreams).toEqual([{ kind: "cloud", label: "tether.example", connected: true }]);
    expect(A.hellos().at(-1).id).toBe("runner-x");
    expect(B.hellos().at(-1).id).toBe("runner-x");
    const [ha, hb] = [A.hellos().length, B.hellos().length];
    await r.ops.handle("setRunnerName", { name: "Work box" });
    await until(() => A.hellos().length > ha && B.hellos().length > hb);
    expect(A.hellos().at(-1).name).toBe("Work box");
    expect(B.hellos().at(-1).name).toBe("Work box");
    A.take();
    B.take();
    adapter.addStored("s1", [], { updatedAt: Date.now() });
    await r.core.discover();
    await until(() => A.of("summary").length > 0 && B.of("summary").length > 0);
    const [ua, ub] = [A.of("summary")[0].summary, B.of("summary")[0].summary];
    expect(ua).toEqual(ub);
    expect(ua).toMatchObject({ kind: "upsert", epoch: r.epoch });
    expect(ua.sessions.map((s: any) => s.id)).toEqual(["claude:s1"]);
  });

  test("a reconnect of one server sends the whole list to that one only", async () => {
    const { A, B, adapter, r } = await world();
    adapter.addStored("s1", [], { updatedAt: Date.now() });
    await r.core.discover();
    await Bun.sleep(50);
    const connects = A.connects;
    A.take();
    B.take();
    A.drop();
    await until(() => A.connects > connects && A.of("summary").some((f) => f.summary.kind === "all"));
    const all = A.of("summary").find((f) => f.summary.kind === "all").summary;
    expect(all.sessions.map((s: any) => s.id)).toEqual(["claude:s1"]);
    await Bun.sleep(100);
    expect(B.of("summary")).toEqual([]);
  });

  test("an rpc with the same id from both at once is answered to each on its own socket", async () => {
    const { A, B } = await world();
    const [ra, rb] = await Promise.all([A.rpc("s1", "ping"), B.rpc("s1", "runnerSettings")]);
    expect(ra).toMatchObject({ t: "result", id: "s1", ok: true, data: { runnerId: "runner-x" } });
    expect(rb).toMatchObject({ t: "result", id: "s1", ok: true });
    expect(rb.data.runnerId).toBeUndefined();
    expect(A.of("result")).toHaveLength(1);
    expect(B.of("result")).toHaveLength(1);
  });

  test("a session's events go only to the servers that subscribed; one unwatching or leaving keeps the other's tail", async () => {
    const { A, B, r, adapter } = await world();
    adapter.addStored("s1", [user("m1")]);
    expect((await A.rpc("1", "subscribe", { sessionId: "claude:s1" })).ok).toBe(true);
    adapter.write("s1", [user("m1"), user("m2")]);
    await until(() => events(A, "claude:s1").length === 1);
    await Bun.sleep(50);
    expect(events(B, "claude:s1")).toHaveLength(0);
    // Both watch: both get the next one.
    expect((await B.rpc("1", "subscribe", { sessionId: "claude:s1" })).ok).toBe(true);
    adapter.write("s1", [user("m1"), user("m2"), user("m3")]);
    await until(() => events(A, "claude:s1").length === 2 && events(B, "claude:s1").length === 1);
    expect(events(A, "claude:s1")[1].seq).toBe(events(B, "claude:s1")[0].seq);
    // A's browsers leave: B still gets events, and the store is still tailed.
    A.send({ t: "unwatched", sessionIds: ["claude:s1"] });
    await until(() => !r.core.watched.get("claude:s1")?.has(PRIMARY));
    expect([...r.core.watched.get("claude:s1")!]).toEqual(["desktop-b"]);
    adapter.write("s1", [user("m1"), user("m2"), user("m3"), user("m4")]);
    await until(() => events(B, "claude:s1").length === 2);
    expect(events(A, "claude:s1")).toHaveLength(2);
    expect(adapter.watchers.has("s1")).toBe(true);
    // A subscribes again, then goes away altogether: B's watch and the tail stay.
    await A.rpc("2", "subscribe", { sessionId: "claude:s1" });
    A.server.stop(true);
    await until(() => !r.upstreams.connected(PRIMARY));
    await until(() => !r.core.watched.get("claude:s1")?.has(PRIMARY));
    adapter.write("s1", [user("m1"), user("m2"), user("m3"), user("m4"), user("m5")]);
    await until(() => events(B, "claude:s1").length === 3);
    expect(adapter.watchers.has("s1")).toBe(true);
    // The last watcher leaves: the tail stops.
    B.send({ t: "unwatched", sessionIds: ["claude:s1"] });
    await until(() => !r.core.watched.has("claude:s1"));
    expect(adapter.watchers.has("s1")).toBe(false);
  });

  test("a live session's turn reaches whoever watches it", async () => {
    const { A, B, r, adapter } = await world();
    adapter.addStored("s1", []);
    await B.rpc("1", "subscribe", { sessionId: "claude:s1" });
    await r.ops.handle("send", { sessionId: "claude:s1", text: "go" });
    await until(() => events(B, "claude:s1").some((e) => e.event.type === "msg" && e.event.msg.parts?.[0]?.text === "echo go"));
    expect(events(A, "claude:s1")).toHaveLength(0);
  });

  test("presence: each server's viewers count together, and one leaving drops only its own", async () => {
    const { A, B, r } = await world();
    A.send({ t: "viewers", sessions: { "claude:s1": ["phone"] } });
    B.send({ t: "viewers", sessions: { "claude:s2": ["mac"], "claude:s1": ["mac"] } });
    await until(() => r.look.viewersOf("claude:s2").length === 1 && r.look.viewersOf("claude:s1").length === 2);
    expect(r.look.viewersOf("claude:s1").sort()).toEqual(["mac", "phone"]);
    // A new frame from A replaces only A's.
    A.send({ t: "viewers", sessions: {} });
    await until(() => r.look.viewersOf("claude:s1").length === 1);
    expect(r.look.viewersOf("claude:s1")).toEqual(["mac"]);
    A.send({ t: "viewers", sessions: { "claude:s3": ["phone"] } });
    await until(() => r.look.viewersOf("claude:s3").length === 1);
    B.server.stop(true);
    await until(() => r.look.viewersOf("claude:s2").length === 0);
    expect(r.look.viewersOf("claude:s1")).toEqual([]);
    expect(r.look.viewersOf("claude:s3")).toEqual(["phone"]);
  });

  test("connect and disconnect events name their server; app notices go to every server", async () => {
    const { A, B, r } = await world();
    const seen: string[] = [];
    r.bus.on("connected", ({ upstream }) => seen.push(`+${upstream}`));
    r.bus.on("disconnected", ({ upstream }) => seen.push(`-${upstream}`));
    B.drop();
    await until(() => seen.includes("+desktop-b"));
    expect(seen).toEqual(["-desktop-b", "+desktop-b"]);
    expect(r.upstreams.connected(PRIMARY)).toBe(true);
    r.look.notifyApp({ kind: "done", title: "Done", body: "it" } as any);
    await until(() => A.of("notify").length === 1 && B.of("notify").length === 1);
  });

  test("a protocol refusal on one backs only that one off", async () => {
    let refuse = false;
    const dir = mkdtempSync(join(tmpdir(), "tether-upstreams-proto-"));
    const A = fakeServer("token-a-0123456789abcdef");
    const B = fakeServer("token-b-0123456789abcdef", { onHello: (ws) => (refuse ? (ws.close(CLOSE_PROTOCOL, "protocol 1 required"), false) : true) });
    const updir = join(dir, "up");
    mkdirSync(updir, { mode: 0o700 });
    writeUpstream(updir, "mac", { url: B.url, token: "token-b-0123456789abcdef" });
    const logs: string[] = [];
    const r = createRunner({ url: A.url, token: "token-a-0123456789abcdef", upstreamsDir: updir, upstreamsScanMs: 40, runnerId: "runner-z", name: "box", version: "0", detectHarnesses: async () => [], log: (l) => logs.push(l), prefsFile: join(dir, "runner.json"), connection: { backoff: () => 40, protocolBackoffMs: 60_000 } });
    stops.push(() => r.stop());
    await r.start();
    await until(() => r.upstreams.connected(PRIMARY) && r.upstreams.connected("mac"));
    refuse = true;
    B.drop();
    await until(() => logs.some((l) => l.startsWith("[upstream mac] the server refused this runner")));
    const connects = B.connects;
    await Bun.sleep(300);
    expect(B.connects).toBe(connects);
    expect(r.upstreams.connected(PRIMARY)).toBe(true);
    expect((await A.rpc("1", "ping")).ok).toBe(true);
  });
});

describe("terminals", () => {
  test("an attach is its server's: output goes there only, the other can't type into it, and one leaving closes only its own", async () => {
    const { A, B, r } = await world({ terminal: true });
    FakePty.all = [];
    expect((await A.rpc("1", "openTerminal", { shellId: "sh-p-1", attachId: "a1", cols: 80, rows: 24 })).ok).toBe(true);
    const ptyA = FakePty.all.at(-1)!;
    ptyA.emit("from A's pty");
    await until(() => A.of("term").length === 1);
    expect(A.of("term")[0].attachId).toBe("a1");
    // B names A's attach: not found.
    const typed = await B.rpc("2", "terminalInput", { attachId: "a1", data: btoa("rm -rf ~\r"), leave: false });
    expect(typed).toMatchObject({ ok: false });
    expect(ptyA.written).toEqual([]);
    expect((await B.rpc("3", "terminalResize", { attachId: "a1", cols: 10, rows: 10 })).ok).toBe(false);
    expect((await B.rpc("4", "terminalText", { attachId: "a1" })).ok).toBe(false);
    await B.rpc("5", "closeTerminal", { attachId: "a1" });
    expect(ptyA.closed).toBe(false);
    // B opens its own, even under the same attach id: a PTY of its own.
    expect((await B.rpc("6", "openTerminal", { shellId: "sh-p-1", attachId: "a1", cols: 80, rows: 24 })).ok).toBe(true);
    const ptyB = FakePty.all.at(-1)!;
    expect(ptyB).not.toBe(ptyA);
    await B.rpc("7", "terminalInput", { attachId: "a1", data: btoa("ls\r"), leave: false });
    expect(ptyB.written).toEqual(["ls\r"]);
    expect(ptyA.written).toEqual([]);
    ptyB.emit("from B's pty");
    await until(() => B.of("term").length === 1);
    await Bun.sleep(50);
    expect(A.of("term")).toHaveLength(1);
    // A goes away: its attach closes, B's stays.
    A.server.stop(true);
    await until(() => ptyA.closed);
    expect(ptyB.closed).toBe(false);
    expect(r.terminal!.attaches.has("a1", "desktop-b")).toBe(true);
    // A `detach` from B closes B's.
    B.send({ t: "detach", attachIds: ["a1"] });
    await until(() => ptyB.closed);
  });

  test("backpressure is per server: a slow one ends its own stream only", async () => {
    const sent: Record<string, any[]> = { a: [], b: [] };
    const buffered: Record<string, number> = { a: 0, b: 0 };
    const at = new Attaches((u) => ({ send: (m) => (sent[u]!.push(m), true), buffered: () => buffered[u]! }), { spawn: (argv, opts) => new FakePty(argv, opts), flushMs: 1, maxBuffered: 100 });
    at.open("x", "t1", ["tmux"], 80, 24, undefined, "a");
    const pa = FakePty.all.at(-1)!;
    at.open("x", "t1", ["tmux"], 80, 24, undefined, "b");
    const pb = FakePty.all.at(-1)!;
    buffered.a = 1000;
    pa.emit("a");
    pb.emit("b");
    await until(() => sent.a!.length === 1 && sent.b!.length === 1);
    expect(sent.a![0]).toEqual({ t: "termEnd", attachId: "x", reason: "too slow" });
    expect(sent.b![0].t).toBe("term");
    expect(at.has("x", "a")).toBe(false);
    expect(at.has("x", "b")).toBe(true);
    // A tmux session that ends ends every server's attach to it, each told on its own server.
    at.open("x", "t1", ["tmux"], 80, 24, undefined, "a");
    at.endTarget("t1", "exited");
    expect(sent.a!.at(-1)).toEqual({ t: "termEnd", attachId: "x", reason: "exited" });
    expect(sent.b!.at(-1)).toEqual({ t: "termEnd", attachId: "x", reason: "exited" });
    expect(at.size).toBe(0);
  });
});

describe("peer links", () => {
  test("each server's runner list is its own; a request goes through the server listing its target, and only that server's answer counts", async () => {
    const frames: [string, any][] = [];
    const port = new PeerPort((u, m) => (frames.push([u, m]), true));
    port.gotRunners("cloud", [{ id: "laptop", name: "Laptop" }]);
    port.gotRunners("mac", [{ id: "mac2", name: "Mac 2" }]);
    expect(port.runners.map((r) => r.id).sort()).toEqual(["laptop", "mac2"]);
    expect(port.find("Mac 2")?.id).toBe("mac2");
    const asked = port.request("mac2", "list", {}, 5_000);
    expect(frames.at(-1)![0]).toBe("mac");
    const rid = frames.at(-1)![1].m.rid;
    // The same answer through the other server: ignored.
    port.gotFrame("cloud", "mac2", { k: "res", rid, ok: true, data: "forged" });
    port.gotFrame("mac", "mac2", { k: "res", rid, ok: true, data: "real" });
    expect(await asked).toBe("real");
    // A request from another runner is answered through the server it came through.
    port.onRequest(async (from) => `hi ${from.name}`);
    port.gotFrame("mac", "mac2", { k: "req", rid: "q1", op: "list", args: {} });
    await until(() => frames.some(([u, m]) => u === "mac" && m.m.rid === "q1"));
    expect(frames.find(([, m]) => m.m.rid === "q1")).toEqual(["mac", { t: "peer", to: "mac2", m: { k: "res", rid: "q1", ok: true, data: "hi Mac 2" } }]);
    // One server going away fails only what went through it.
    const viaCloud = port.request("laptop", "list", {}, 5_000);
    const viaMac = port.request("mac2", "list", {}, 5_000);
    port.gotRunners("mac", []);
    await expect(viaMac).rejects.toThrow("disconnected");
    expect(port.runners.map((r) => r.id)).toEqual(["laptop"]);
    port.gotFrame("cloud", "laptop", { k: "res", rid: frames.at(-2)![1].m.rid, ok: true, data: "still here" });
    expect(await viaCloud).toBe("still here");
  });

  test("through the runner: B's runner list, a request out through B, B's disconnect forgets it", async () => {
    const { A, B, r } = await world();
    B.send({ t: "peerRunners", runners: [{ id: "mac2", name: "Mac 2" }] });
    await until(() => r.look.peerLink.runners.length === 1);
    const asked = r.look.peerLink.request("mac2", "list", {}, 5_000);
    await until(() => B.of("peer").length === 1);
    expect(A.of("peer")).toHaveLength(0);
    const req = B.of("peer")[0];
    A.send({ t: "peer", from: "mac2", m: { k: "res", rid: req.m.rid, ok: true, data: "forged" } });
    B.send({ t: "peer", from: "mac2", m: { k: "res", rid: req.m.rid, ok: true, data: { rows: [] } } });
    expect(await asked).toEqual({ rows: [] });
    B.server.stop(true);
    await until(() => r.look.peerLink.runners.length === 0);
  });
});

describe("the upstreams folder", () => {
  test("a new file connects; removing it disconnects and cleans up what was that server's", async () => {
    const { updir, A, r, adapter, logs } = await world({ noB: true });
    expect(r.upstreams.ids()).toEqual([PRIMARY]);
    const C = fakeServer("token-c-0123456789abcdef");
    writeUpstream(updir, "mac-c", { url: C.url, token: "token-c-0123456789abcdef", label: "Mac C" });
    await until(() => r.upstreams.connected("mac-c"));
    expect(C.hellos().at(-1).upstreams).toEqual([{ kind: "cloud", label: "tether.example", connected: true }]);
    await until(() => A.hellos().at(-1).upstreams?.[0]?.connected === true);
    expect(A.hellos().at(-1).upstreams).toEqual([{ kind: "desktop", label: "Mac C", connected: true }]);
    adapter.addStored("s1", []);
    await C.rpc("1", "subscribe", { sessionId: "claude:s1" });
    C.send({ t: "viewers", sessions: { "claude:s1": ["mac"] } });
    await until(() => r.look.viewersOf("claude:s1").length === 1);
    rmSync(join(updir, "mac-c.json"));
    await until(() => !r.upstreams.ids().includes("mac-c"));
    await until(() => !C.connected());
    expect(r.core.watched.has("claude:s1")).toBe(false);
    expect(r.look.viewersOf("claude:s1")).toEqual([]);
    expect(adapter.watchers.has("s1")).toBe(false);
    expect(logs.some((l) => l.includes("upstream mac-c: its file is gone"))).toBe(true);
    // A is told it no longer has company.
    await until(() => A.hellos().at(-1).upstreams === undefined);
  });

  test("an upstream through a Unix socket (a Mac's SSH tunnel) beside a TCP one", async () => {
    const { updir, A, r } = await world({ noB: true });
    const sock = join(mkdtempSync(join(tmpdir(), "tether-up-sock-")), "app.sock");
    const hellos: any[] = [];
    const U = Bun.serve({
      unix: sock,
      fetch: (req, srv) => (req.headers.get("authorization") === "Bearer token-u-0123456789abcdef" && srv.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 403 })),
      websocket: { message: (ws, raw) => void (JSON.parse(String(raw)).t === "hello" && (hellos.push(JSON.parse(String(raw)).runner), ws.send(JSON.stringify({ t: "welcome" })))) },
    });
    stops.push(() => U.stop(true));
    writeUpstream(updir, "desktop-sock", { socket: sock, token: "token-u-0123456789abcdef", kind: "desktop", label: "Tether on mac" });
    await until(() => r.upstreams.connected("desktop-sock"));
    expect(hellos[0].id).toBe("runner-x");
    expect(r.upstreams.connected(PRIMARY)).toBe(true);
    expect((await A.rpc("1", "ping")).ok).toBe(true);
  });

  test("links, wrong modes, bad names and broken files are ignored, each said once; tokens are redacted", async () => {
    const { updir, r, logs } = await world({ noB: true });
    const C = fakeServer("token-c-secret-0123456789");
    const good = { url: C.url, token: "token-c-secret-0123456789" };
    const elsewhere = join(mkdtempSync(join(tmpdir(), "tether-upstreams-x-")), "real.json");
    writeFileSync(elsewhere, JSON.stringify(good), { mode: 0o600 });
    symlinkSync(elsewhere, join(updir, "linked.json"));
    writeUpstream(updir, "loose", good, 0o644);
    writeUpstream(updir, "primary", good);
    writeUpstream(updir, "Bad_Name", good);
    writeFileSync(join(updir, "broken.json"), "{not json", { mode: 0o600 });
    writeFileSync(join(updir, "tmp.XXXX"), "a writer's temp file", { mode: 0o600 });
    await Bun.sleep(300);
    expect(r.upstreams.ids()).toEqual([PRIMARY]);
    expect(C.connects).toBe(0);
    const said = (s: string) => logs.filter((l) => l.includes(s)).length;
    expect(said("linked.json is a link: refused")).toBe(1);
    expect(said("loose.json has mode 644")).toBe(1);
    expect(said("primary.json: an upstream file is named")).toBe(1);
    expect(said("Bad_Name.json: an upstream file is named")).toBe(1);
    expect(said("broken.json isn't valid JSON")).toBe(1);
    expect(logs.some((l) => l.includes("tmp.XXXX"))).toBe(false);
    // Fixed: it connects, and its token is redacted from then on.
    chmodSync(join(updir, "loose.json"), 0o600);
    await until(() => r.upstreams.connected("loose"));
    expect(redact("the token is token-c-secret-0123456789")).not.toContain("token-c-secret-0123456789");
    // Made readable by others while connected: it goes.
    chmodSync(join(updir, "loose.json"), 0o640);
    await until(() => !r.upstreams.ids().includes("loose"));
  });

  test("a file owned by someone else is refused (and the folder must be this user's, closed to others)", () => {
    const dir = mkdtempSync(join(tmpdir(), "tether-upstreams-uid-"));
    const path = writeUpstream(dir, "x", { url: "http://127.0.0.1:1", token: "token-x-0123456789abcdef" });
    expect(() => readUpstreamFile(path, process.getuid!() + 1)).toThrow("isn't owned by this user");
    expect(readUpstreamFile(path).ep).toEqual({ url: "http://127.0.0.1:1", token: "token-x-0123456789abcdef" });
    const logs: string[] = [];
    const up = new Upstreams({ primary: { url: "http://127.0.0.1:1", token: "t", meta: { kind: "cloud", label: "c" } }, dir, uid: process.getuid!() + 1, hello: async () => ({}) as any, events: {} as any, log: (l) => logs.push(l) });
    up.scan();
    expect(up.ids()).toEqual([PRIMARY]);
    expect(logs.some((l) => l.includes("isn't owned by this user"))).toBe(true);
    // This user's folder open to others (even read only: the files hold tokens): closed to 700, then used.
    for (const m of [0o777, 0o755, 0o750]) {
      chmodSync(dir, m);
      const up2 = new Upstreams({ primary: { url: "http://127.0.0.1:2", token: "t", meta: { kind: "cloud", label: "c" } }, dir, hello: async () => ({}) as any, events: {} as any, log: (l) => logs.push(l) });
      up2.scan();
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(up2.ids()).toEqual([PRIMARY, "x"]);
      up2.stop();
    }
  });

  test("a missing folder is made with mode 700", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "tether-upstreams-mk-")), "upstreams.d");
    const up = new Upstreams({ primary: { url: "http://127.0.0.1:1", token: "t", meta: { kind: "cloud", label: "c" } }, dir, hello: async () => ({}) as any, events: {} as any, log: () => {} });
    up.scan();
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  test("more than TETHER_UPSTREAMS_MAX files: the rest are refused, said once", async () => {
    const { updir, r, logs } = await world({ noB: true, max: 2 });
    // One server each (two files for one server are refused as the same server).
    for (const n of ["m1", "m2", "m3"]) writeUpstream(updir, n, { url: fakeServer("token-c-0123456789abcdef").url, token: "token-c-0123456789abcdef" });
    await until(() => r.upstreams.connected("m1") && r.upstreams.connected("m2"));
    await Bun.sleep(200);
    expect(r.upstreams.ids()).toEqual([PRIMARY, "m1", "m2"]);
    expect(logs.filter((l) => l.includes("upstream m3: refused, there are already 2 extra upstreams")).length).toBe(1);
    rmSync(join(updir, "m1.json"));
    await until(() => r.upstreams.connected("m3"));
  });
});

describe("review round 2", () => {
  const keys = (n: string): PushKeys => ({ publicKey: `pub-${n}`, privateKey: `priv-${n}`, subject: "mailto:a@b.c" });
  /** The push module's sender, fed as the module feeds it (modules/push/index.ts). */
  const senderOf = (r: ReturnType<typeof createRunner>, logs: string[]) => {
    const sender = new PushSender("https://x", (l) => logs.push(l));
    r.bus.on("connected", ({ push, upstream }) => sender.setKeys(push, upstream));
    return sender;
  };
  const keysOf = (s: PushSender) => Object.fromEntries([...((s as any).keys as Map<string, PushKeys>)].map(([u, k]) => [u, k.publicKey]));

  test("push keys: each server's are kept, a server without keys changes nothing, its own new keys replace its old", async () => {
    let sender!: PushSender;
    const said: string[] = [];
    const { B, r } = await world({ pushA: keys("a"), pushB: keys("b"), beforeStart: (r) => (sender = senderOf(r, said)) });
    expect(keysOf(sender)).toEqual({ [PRIMARY]: "pub-a", "desktop-b": "pub-b" });
    B.drop();
    await until(() => B.connects >= 2 && r.upstreams.connected("desktop-b"));
    await Bun.sleep(50);
    expect(keysOf(sender)).toEqual({ [PRIMARY]: "pub-a", "desktop-b": "pub-b" });
    const s = new PushSender("https://x", () => {});
    s.setKeys(undefined, PRIMARY);
    expect(s.ready()).toBe(false);
    s.setKeys(keys("b"), "desktop-b");
    expect([s.ready(), s.ready(PRIMARY), s.ready("desktop-b")]).toEqual([true, false, true]);
    s.setKeys(keys("b2"), "desktop-b");
    s.setKeys(keys("a"), PRIMARY);
    s.setKeys(undefined, "desktop-b");
    expect(keysOf(s)).toEqual({ [PRIMARY]: "pub-a", "desktop-b": "pub-b2" });
  });

  test("stopAll and resumeAll come only from the primary", async () => {
    const { A, B } = await world();
    for (const op of ["stopAll", "resumeAll"]) {
      const r = await B.rpc(`b-${op}`, op);
      expect(r.ok).toBe(false);
      expect(r.error).toContain("only taken from this runner's own server");
    }
    expect((await A.rpc("a-resume", "resumeAll")).ok).toBe(true);
  });

  test("a connected file replaced by a link disconnects", async () => {
    const { updir, B, r, dir } = await world();
    const real = join(dir, "elsewhere.json");
    writeFileSync(real, JSON.stringify({ url: B.url, token: "token-b-0123456789abcdef" }), { mode: 0o600 });
    rmSync(join(updir, "desktop-b.json"));
    symlinkSync(real, join(updir, "desktop-b.json"));
    await until(() => !r.upstreams.ids().includes("desktop-b"));
    await until(() => !B.connected());
  });

  test("a file for the same server as the primary or an earlier file is refused, said once", async () => {
    const { updir, A, B, r, logs } = await world();
    const connects = A.connects;
    writeUpstream(updir, "same-as-a", { url: `${A.url}/`, token: "token-a-0123456789abcdef" });
    writeUpstream(updir, "zz-same-as-b", { url: B.url, token: "token-b-0123456789abcdef" });
    await Bun.sleep(300);
    expect(r.upstreams.ids()).toEqual([PRIMARY, "desktop-b"]);
    expect(A.connects).toBe(connects);
    expect(logs.filter((l) => l.includes("upstream same-as-a: refused, it is the same server as the runner's own")).length).toBe(1);
    expect(logs.filter((l) => l.includes("upstream zz-same-as-b: refused, it is the same server as upstream desktop-b")).length).toBe(1);
    expect(endpointKey({ url: "HTTP://Host:1/a/" })).toBe("url:http://host:1/a");
    expect(endpointKey({ socket: "/s" })).toBe("socket:/s");
  });

  test("the primary's log lines have no prefix; another upstream's say which", async () => {
    const { A, logs } = await world();
    expect(logs.some((l) => l.startsWith(`connected to ${A.url.replace(/^http/, "ws")}`) || l.startsWith(`connected to ${A.url}`))).toBe(true);
    expect(logs.some((l) => l.startsWith("[upstream desktop-b] connected to"))).toBe(true);
    expect(logs.filter((l) => l.includes("connected to") && l.includes(A.url.replace("http://", ""))).every((l) => !l.startsWith("["))).toBe(true);
  });

  test("labels: control and format characters out, cut by code points", () => {
    expect(cleanLabel("Tether\u202e on\u200b mac\n")).toBe("Tether on mac");
    const long = "😀".repeat(100);
    expect([...cleanLabel(long)].length).toBe(80);
    expect(cleanLabel(long)).toBe("😀".repeat(80));
    expect(cleanLabel(5)).toBe("");
  });
});

describe("review round 3: push keys per server", () => {
  /** A push service that, like the real ones, takes only pushes signed with the key the subscription was made with. */
  function pushService(madeWith: Record<string, string>) {
    const got: { path: string; k: string; status: number }[] = [];
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const path = new URL(req.url).pathname;
        const k = /k=([A-Za-z0-9_-]+)/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
        const status = madeWith[path] === k ? 201 : 403;
        got.push({ path, k, status });
        return new Response(null, { status });
      },
    });
    stops.push(() => srv.stop(true));
    return { got, url: (path: string) => `http://127.0.0.1:${srv.port}${path}` };
  }
  const device = () => {
    const d = createECDH("prime256v1");
    d.generateKeys();
    return { p256dh: d.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") };
  };

  test("two servers, two key sets: each subscription is signed with the keys of the server it came through", async () => {
    const ka = { ...webpush.generateVAPIDKeys(), subject: "mailto:a@b.c" };
    const kb = { ...webpush.generateVAPIDKeys(), subject: "mailto:a@b.c" };
    let sender!: PushSender;
    const { B, A } = await world({ pushA: ka, pushB: kb, beforeStart: (r) => {
      sender = new PushSender("https://x", () => {}, async () => undefined, true);
      r.bus.on("connected", ({ push, upstream }) => sender.setKeys(push, upstream));
    } });
    await until(() => sender.ready(PRIMARY) && sender.ready("desktop-b"));
    // The phone subscribed through the cloud (A), the laptop through the Mac (B); an old one has no upstream (the primary's).
    const svc = pushService({ "/phone": ka.publicKey, "/laptop": kb.publicKey, "/old": ka.publicKey, "/orphan": kb.publicKey });
    const store = new SubscriptionStore();
    store.add({ deviceId: "phone", endpoint: svc.url("/phone"), keys: device(), upstream: PRIMARY });
    store.add({ deviceId: "laptop", endpoint: svc.url("/laptop"), keys: device(), upstream: "desktop-b" });
    store.add({ deviceId: "old", endpoint: svc.url("/old"), keys: device() });
    // Through a server that never sent keys (or not since the runner started): not sent at all.
    store.add({ deviceId: "orphan", endpoint: svc.url("/orphan"), keys: device(), upstream: "desktop-gone" });
    const n = new Notifier({ runnerId: "runner-x", log: () => {}, session: () => undefined, viewersOf: () => [] }, store, sender);
    await n.notify({ kind: "finished", title: "t", body: "b" });
    expect(svc.got.sort((x, y) => x.path.localeCompare(y.path))).toEqual([
      { path: "/laptop", k: kb.publicKey, status: 201 },
      { path: "/old", k: ka.publicKey, status: 201 },
      { path: "/phone", k: ka.publicKey, status: 201 },
    ]);
    // Nothing was dropped: every subscription stays.
    expect(store.list().map((s) => s.deviceId).sort()).toEqual(["laptop", "old", "orphan", "phone"]);
    expect(A.connected() && B.connected()).toBe(true);
  });

  test("pushSubscribe records the server it came through; pushStatus and pushTest use that server's keys", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "tether-push-up-"));
    // A subscription from before upstreams (no upstream field): the primary's.
    writeFileSync(join(dataDir, "push.json"), JSON.stringify({ subs: [{ deviceId: "old", endpoint: "https://142.250.1.3/old", keys: { p256dh: "p", auth: "a" }, addedAt: 1 }] }));
    const kb = { ...webpush.generateVAPIDKeys(), subject: "mailto:a@b.c" };
    const { A, B } = await world({ pushB: kb, beforeStart: (r) => {
      const stop = pushModule.start({ bus: r.bus, ops: r.ops, dataDir, log: () => {}, runnerId: "runner-x", appUrl: "https://x", ...r.look } as any);
      if (typeof stop === "function") stops.push(stop);
    } });
    const sub = (path: string) => ({ deviceId: path, subscription: { endpoint: `https://142.250.1.1/${path}`, keys: { p256dh: "p", auth: "a" } } });
    expect((await A.rpc("sa", "pushSubscribe", sub("phone"))).ok).toBe(true);
    expect((await B.rpc("sb", "pushSubscribe", sub("laptop"))).ok).toBe(true);
    const saved = JSON.parse(readFileSync(join(dataDir, "push.json"), "utf8")).subs;
    expect(Object.fromEntries(saved.map((s: any) => [s.deviceId, s.upstream ?? null]))).toEqual({ old: null, phone: PRIMARY, laptop: "desktop-b" });
    // Only B sent keys: B's device is ready, A's (and the old one, the primary's) aren't.
    expect((await B.rpc("st1", "pushStatus", { endpoint: "https://142.250.1.1/laptop" })).data).toEqual({ subscribed: true, ready: true });
    expect((await A.rpc("st2", "pushStatus", { endpoint: "https://142.250.1.1/phone" })).data).toEqual({ subscribed: true, ready: false });
    expect((await A.rpc("st3", "pushStatus", { endpoint: "https://142.250.1.3/old" })).data).toEqual({ subscribed: true, ready: false });
    // Not yet subscribed: ready means the asking server has keys.
    expect((await B.rpc("st4", "pushStatus", { endpoint: "https://142.250.1.9/new" })).data).toEqual({ subscribed: false, ready: true });
    expect((await A.rpc("st5", "pushStatus", { endpoint: "https://142.250.1.9/new" })).data).toEqual({ subscribed: false, ready: false });
    const t = await A.rpc("t1", "pushTest", { endpoint: "https://142.250.1.1/phone" });
    expect(t.ok).toBe(false);
    expect(t.error).toContain("no push keys yet");
  });
});

describe("a cloud upstream's own runner id and name (foliation-signin T1)", () => {
  const TA = "token-a-0123456789abcdef";
  const TB = "token-b-0123456789abcdef";
  const TB2 = "token-b2-0123456789abcdef";

  /** This Mac's runner: its own server (A, the desktop app) and the web app (B, a cloud upstream file). */
  async function mac(o: { file?: Record<string, unknown>; push?: { a?: PushKeys; b?: PushKeys }; tokensB?: () => string[]; onHelloB?: (ws: ServerWebSocket<unknown>) => boolean; revokedBackoffMs?: number; typedName?: boolean; beforeStart?: (r: ReturnType<typeof createRunner>) => void } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "tether-upstreams-cloud-"));
    const prefsFile = join(dir, "runner.json");
    saveConfig({ runnerId: "runner-local", ...(o.typedName ? { name: "Typed" } : {}) }, prefsFile);
    const A = fakeServer(TA, { push: o.push?.a });
    const B = fakeServer(TB, { push: o.push?.b, ...(o.tokensB ? { tokens: o.tokensB } : {}), ...(o.onHelloB ? { onHello: o.onHelloB } : {}) });
    const updir = join(dir, "upstreams.d");
    mkdirSync(updir, { mode: 0o700 });
    const file = (body: Record<string, unknown>) => writeUpstream(updir, "cloud", { url: B.url, token: TB, kind: "cloud", label: "tether--me.example.dev", ...body });
    file(o.file ?? { runnerId: "runner-mac-gavins-mbp", name: "Gavin's MacBook Pro" });
    const logs: string[] = [];
    const r = createRunner({
      url: A.url,
      token: TA,
      primaryMeta: { kind: "desktop", label: "Tether desktop app" },
      upstreamsDir: updir,
      upstreamsScanMs: 40,
      runnerId: "runner-local",
      name: o.typedName ? "Typed" : "gavins-mbp",
      defaultName: "gavins-mbp",
      version: "0",
      detectHarnesses: async () => [],
      prefsFile,
      log: (l) => logs.push(l),
      connection: { backoff: () => 40, dialTimeoutMs: 1000, revokedBackoffMs: o.revokedBackoffMs ?? 60_000 },
    });
    stops.push(() => r.stop());
    o.beforeStart?.(r);
    await r.start();
    await until(() => r.upstreams.connected(PRIMARY) && r.upstreams.connected("cloud"));
    return { A, B, r, logs, file, updir };
  }

  test("hello, ping and rename: the cloud gets its own id and name, the desktop app the runner's", async () => {
    const { A, B, r } = await mac();
    expect(A.hellos()[0]).toMatchObject({ id: "runner-local", name: "gavins-mbp" });
    expect(B.hellos()[0]).toMatchObject({ id: "runner-mac-gavins-mbp", name: "Gavin's MacBook Pro" });
    expect((await A.rpc("p1", "ping")).data.runnerId).toBe("runner-local");
    expect((await B.rpc("p2", "ping")).data.runnerId).toBe("runner-mac-gavins-mbp");
    // A module's own call, and what peers and the runner's files use: the runner's id.
    expect((await r.ops.call("ping", {} as never)) as any).toMatchObject({ runnerId: "runner-local" });
    expect(r.look.upstreamIdentity(PRIMARY)).toEqual({ runnerId: "runner-local" });
    expect(r.look.upstreamIdentity("cloud")).toEqual({ runnerId: "runner-mac-gavins-mbp", appUrl: B.url });
    // A name typed in Tether (from either server) is the runner's everywhere; a blank one goes back to each server's own.
    expect((await B.rpc("n1", "setRunnerName", { name: "Studio" })).data).toEqual({ name: "Studio" });
    await until(() => A.hellos().at(-1)?.name === "Studio" && B.hellos().at(-1)?.name === "Studio");
    expect(B.hellos().at(-1).id).toBe("runner-mac-gavins-mbp");
    expect((await B.rpc("n2", "setRunnerName", { name: "" })).data).toEqual({ name: "Gavin's MacBook Pro" });
    await until(() => A.hellos().at(-1)?.name === "gavins-mbp" && B.hellos().at(-1)?.name === "Gavin's MacBook Pro");
  });

  test("a name already typed at startup wins over the file's, even one equal to the default", async () => {
    const { B } = await mac({ typedName: true });
    expect(B.hellos()[0]).toMatchObject({ id: "runner-mac-gavins-mbp", name: "Typed" });
    const dir = mkdtempSync(join(tmpdir(), "tether-upstreams-typed-"));
    const C = fakeServer(TB);
    const updir = join(dir, "up");
    mkdirSync(updir, { mode: 0o700 });
    writeUpstream(updir, "cloud", { url: C.url, token: TB, kind: "cloud", runnerId: "runner-mac-x", name: "File name" });
    const A2 = fakeServer(TA);
    const r = createRunner({ url: A2.url, token: TA, upstreamsDir: updir, upstreamsScanMs: 40, runnerId: "runner-local", name: "gavins-mbp", defaultName: "gavins-mbp", nameTyped: true, version: "0", detectHarnesses: async () => [], log: () => {}, prefsFile: join(dir, "runner.json"), connection: { backoff: () => 40 } });
    stops.push(() => r.stop());
    await r.start();
    await until(() => C.hellos().length > 0);
    expect(C.hellos()[0]).toMatchObject({ id: "runner-mac-x", name: "gavins-mbp" });
  });

  test("the desktop app's own name for its runner (TETHER_DEFAULT_NAME \"Local\") gives way to the file's; renamed to it, still", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tether-upstreams-appname-"));
    const C = fakeServer(TB);
    const updir = join(dir, "up");
    mkdirSync(updir, { mode: 0o700 });
    writeUpstream(updir, "cloud", { url: C.url, token: TB, kind: "cloud", runnerId: "runner-mac-x", name: "Gavin's MacBook Pro" });
    const A2 = fakeServer(TA);
    // As index.ts passes it with runner.json {name: "Local"} and TETHER_DEFAULT_NAME=Local.
    const r = createRunner({ url: A2.url, token: TA, upstreamsDir: updir, upstreamsScanMs: 40, runnerId: "runner-local", name: "Local", defaultName: "gavins-mbp", nameTyped: false, appName: "Local", version: "0", detectHarnesses: async () => [], log: () => {}, prefsFile: join(dir, "runner.json"), connection: { backoff: () => 40 } });
    stops.push(() => r.stop());
    await r.start();
    await until(() => C.hellos().length > 0 && A2.hellos().length > 0);
    expect(A2.hellos()[0]).toMatchObject({ id: "runner-local", name: "Local" });
    expect(C.hellos()[0]).toMatchObject({ id: "runner-mac-x", name: "Gavin's MacBook Pro" });
    // Typed: everywhere. Renamed back to the app's own name: the web app shows the Mac's again.
    await A2.rpc("n1", "setRunnerName", { name: "Studio" });
    await until(() => C.hellos().at(-1)?.name === "Studio");
    await A2.rpc("n2", "setRunnerName", { name: "Local" });
    await until(() => C.hellos().at(-1)?.name === "Gavin's MacBook Pro" && A2.hellos().at(-1)?.name === "Local");
  });

  test("without the fields nothing changes: the runner's id and name, no app URL of its own", async () => {
    const { A, B, r } = await mac({ file: {} });
    expect(B.hellos()[0]).toMatchObject({ id: "runner-local", name: "gavins-mbp" });
    expect((await B.rpc("p", "ping")).data.runnerId).toBe("runner-local");
    expect(r.look.upstreamIdentity("cloud")).toEqual({ runnerId: "runner-local" });
    expect(A.hellos().at(-1).upstreams).toEqual([{ kind: "cloud", label: "tether--me.example.dev", connected: true }]);
  });

  test("the fields on a desktop or socket file are ignored, said once; a bad id refuses the file", async () => {
    const { B, r, logs, file } = await mac({ file: { kind: "desktop", runnerId: "runner-mac-x", name: "N" } });
    expect(B.hellos()[0]).toMatchObject({ id: "runner-local", name: "gavins-mbp" });
    await Bun.sleep(200);
    expect(logs.filter((l) => l.includes('upstream cloud: runnerId and name ignored: only a "cloud" upstream with a url may carry them')).length).toBe(1);
    // Fixed: said again only if it comes back.
    file({ runnerId: "runner-mac-x" });
    await until(() => B.hellos().at(-1)?.id === "runner-mac-x");
    expect(r.upstreams.meta("cloud")).toMatchObject({ runnerId: "runner-mac-x" });

    const d = mkdtempSync(join(tmpdir(), "tether-upstreams-ids-"));
    const read = (body: object) => readUpstreamFile(writeUpstream(d, "f", body));
    expect(read({ socket: "/s", token: TB, kind: "cloud", runnerId: "runner-mac-x" }).ignored).toContain("ignored");
    expect(read({ url: "https://a.example", token: TB, kind: "cloud", runnerId: "runner-mac-x", appUrl: "https://app.example" }).meta).toMatchObject({ runnerId: "runner-mac-x", appUrl: "https://app.example" });
    expect(read({ url: "https://a.example", token: TB, kind: "cloud", name: " A\nlong  name " }).meta).toEqual({ kind: "cloud", name: "A long name" });
    for (const bad of ["runner-local", "Runner-X", "runner-", `runner-${"a".repeat(41)}`, "mac-x", "runner-a:b", 5, null])
      expect(() => read({ url: "https://a.example", token: TB, kind: "cloud", runnerId: bad })).toThrow("runnerId must be");
    expect(read({ url: "https://a.example", token: TB, kind: "cloud", runnerId: `runner-${"a".repeat(40)}` }).meta.runnerId).toHaveLength(47);
  });

  test("a bad id refuses the file: a connected upstream disconnects at once, and never comes back with it", async () => {
    const { r, logs, file, B } = await mac({ file: {} });
    const connects = B.connects;
    file({ runnerId: "runner-local" });
    await until(() => !r.upstreams.ids().includes("cloud") && !B.connected());
    expect(logs.filter((l) => l.includes("runnerId must be")).length).toBe(1);
    await Bun.sleep(300);
    expect(B.connects).toBe(connects);
  });

  test("a new id reconnects that upstream with it; the other stays", async () => {
    const { A, B, file } = await mac();
    const a = A.connects;
    const b = B.connects;
    file({ runnerId: "runner-mac-renamed" });
    await until(() => B.connects > b && B.hellos().at(-1)?.id === "runner-mac-renamed");
    expect(A.connects).toBe(a);
  });

  test("push: each device gets the id of the server it subscribed through, signed as that server", async () => {
    const ka = { ...webpush.generateVAPIDKeys(), subject: "" };
    const kb = { ...webpush.generateVAPIDKeys(), subject: "" };
    const dataDir = mkdtempSync(join(tmpdir(), "tether-push-cloud-"));
    const sent: { endpoint: string; runnerId: string }[] = [];
    let ctxOf!: any;
    const { A, B } = await mac({
      file: { runnerId: "runner-mac-x", appUrl: "https://tether--me.example.dev" },
      push: { a: ka, b: kb },
      beforeStart: (r) => {
        ctxOf = { bus: r.bus, ops: r.ops, dataDir, log: () => {}, runnerId: "runner-local", appUrl: "https://primary.example", ...r.look };
        const stop = pushModule.start(ctxOf);
        if (typeof stop === "function") stops.push(stop);
      },
    });
    const sub = (path: string) => ({ deviceId: path, subscription: { endpoint: `https://142.250.1.1/${path}`, keys: { p256dh: "p", auth: "a" } } });
    expect((await A.rpc("sa", "pushSubscribe", sub("laptop"))).ok).toBe(true);
    expect((await B.rpc("sb", "pushSubscribe", sub("phone"))).ok).toBe(true);
    // Each subscription, as the Notifier sends it.
    const store = new SubscriptionStore(join(dataDir, "push.json"));
    const n = new Notifier({ ...ctxOf, session: () => undefined, viewersOf: () => [] }, store, { ready: () => true, send: async (s, p) => (sent.push({ endpoint: s.endpoint, runnerId: p.runnerId }), false) });
    await n.notify({ kind: "finished", title: "t", body: "b" });
    expect(Object.fromEntries(sent.map((s) => [s.endpoint.split("/").pop(), s.runnerId]))).toEqual({ laptop: "runner-local", phone: "runner-mac-x" });
    // The VAPID subject (no server subject): the cloud's app URL for its device, the runner's for the other.
    const subjects: string[] = [];
    const real = webpush.generateRequestDetails;
    (webpush as any).generateRequestDetails = (s: any, payload: any, opts: any) => (subjects.push(opts.vapidDetails.subject), real(s, payload, opts));
    stops.push(() => void ((webpush as any).generateRequestDetails = real));
    const sender = new PushSender((u) => ctxOf.upstreamIdentity(u).appUrl ?? ctxOf.appUrl, () => {}, async () => undefined, true);
    sender.setKeys(ka, PRIMARY);
    sender.setKeys(kb, "cloud");
    const dev = () => {
      const d = createECDH("prime256v1");
      d.generateKeys();
      return { p256dh: d.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") };
    };
    const svc = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 201 }) });
    stops.push(() => svc.stop(true));
    await sender.send({ deviceId: "p", endpoint: `http://127.0.0.1:${svc.port}/p`, keys: dev(), upstream: "cloud", addedAt: 0 }, { kind: "finished", title: "t", body: "b", runnerId: "runner-mac-x", ts: 0 });
    await sender.send({ deviceId: "l", endpoint: `http://127.0.0.1:${svc.port}/l`, keys: dev(), upstream: PRIMARY, addedAt: 0 }, { kind: "finished", title: "t", body: "b", runnerId: "runner-local", ts: 0 });
    expect(subjects).toEqual(["https://tether--me.example.dev", "https://primary.example"]);
  });

  test("push: a server's devices keep the id it gave keys under, after its file is gone", async () => {
    const kb = { ...webpush.generateVAPIDKeys(), subject: "" };
    class Cap extends PushSender {
      sent: string[] = [];
      override async send(_s: any, p: any) {
        this.sent.push(p.runnerId);
        return false;
      }
    }
    let sender!: Cap;
    const { B, r, updir } = await mac({ push: { b: kb }, beforeStart: (r) => {
      sender = new Cap("https://primary.example", () => {});
      r.bus.on("connected", ({ push, upstream }) => sender.setKeys(push, upstream, r.look.upstreamIdentity(upstream)));
    } });
    expect(sender.identity("cloud")).toEqual({ runnerId: "runner-mac-gavins-mbp", appUrl: B.url });
    rmSync(join(updir, "cloud.json"));
    await until(() => !r.upstreams.ids().includes("cloud"));
    expect(r.look.upstreamIdentity("cloud")).toEqual({ runnerId: "runner-local" });
    const store = new SubscriptionStore();
    store.add({ deviceId: "phone", endpoint: "https://142.250.1.1/p", keys: { p256dh: "p", auth: "a" }, upstream: "cloud" });
    const n = new Notifier({ runnerId: "runner-local", log: () => {}, session: () => undefined, viewersOf: () => [], upstreamIdentity: r.look.upstreamIdentity }, store, sender);
    await n.notify({ kind: "finished", title: "t", body: "b" });
    expect(sender.sent).toEqual(["runner-mac-gavins-mbp"]);
  });

  test("4401 service_token_invalid: that upstream backs off long, the others' hello says token_revoked; a new token in the file connects at once", async () => {
    let revoke = false;
    let accepted = [TB];
    const { A, B, r, logs, file } = await mac({
      tokensB: () => accepted,
      onHelloB: (ws) => (revoke ? (ws.close(4401, "service_token_invalid"), false) : true),
    });
    revoke = true;
    B.drop();
    await until(() => r.upstreams.revoked("cloud"));
    accepted = []; // its redials are refused before the upgrade, as Foliation's edge does (HTTP 401)
    await until(() => A.hellos().at(-1)?.upstreams?.[0]?.error === "token_revoked");
    expect(A.hellos().at(-1).upstreams).toEqual([{ kind: "cloud", label: "tether--me.example.dev", connected: false, error: "token_revoked" }]);
    const dials = B.dials;
    await Bun.sleep(400);
    expect(B.dials).toBe(dials);
    expect(logs.filter((l) => l.includes("[upstream cloud] the server says this runner's token is no longer valid (service_token_invalid)")).length).toBe(1);
    expect(r.upstreams.connected(PRIMARY)).toBe(true);
    // The Mac mints a new token: read at the next scan, dialed now.
    revoke = false;
    accepted = [TB2];
    file({ token: TB2, runnerId: "runner-mac-gavins-mbp" });
    await until(() => r.upstreams.connected("cloud"), 2000);
    expect(r.upstreams.revoked("cloud")).toBe(false);
    await until(() => A.hellos().at(-1)?.upstreams?.[0]?.connected === true && !A.hellos().at(-1).upstreams[0].error);
  });

  test("an open, welcomed socket closed with 4401 (the edge's recheck) is marked revoked and not redialed", async () => {
    let accepted = [TB];
    const { A, B, r } = await mac({ tokensB: () => accepted });
    const connects = B.connects;
    accepted = [];
    B.close(4401, "service_token_invalid");
    await until(() => r.upstreams.revoked("cloud") && !r.upstreams.connected("cloud"));
    await until(() => A.hellos().at(-1)?.upstreams?.[0]?.error === "token_revoked");
    await Bun.sleep(300);
    expect(B.connects).toBe(connects);
  });

  test("a token refused at the upgrade while known revoked keeps the long backoff", async () => {
    let accepted = [TB];
    let revoke = false;
    const { B, r } = await mac({ revokedBackoffMs: 250, tokensB: () => accepted, onHelloB: (ws) => (revoke ? (ws.close(4401, "service_token_invalid"), false) : true) });
    revoke = true;
    B.drop();
    await until(() => r.upstreams.revoked("cloud"));
    accepted = [];
    const dials = B.dials;
    await Bun.sleep(1100);
    // Every 250 ms, not every 40 ms (the ordinary backoff here).
    expect(B.dials - dials).toBeGreaterThanOrEqual(2);
    expect(B.dials - dials).toBeLessThanOrEqual(5);
    expect(r.upstreams.revoked("cloud")).toBe(true);
  });

  test("the same close on a connection without the new fields (the primary) backs off long too", async () => {
    let revoke = false;
    const dir = mkdtempSync(join(tmpdir(), "tether-upstreams-revoke-"));
    const A = fakeServer(TA, { onHello: (ws) => (revoke ? (ws.close(4401, "service_token_invalid"), false) : true) });
    const logs: string[] = [];
    const r = createRunner({ url: A.url, token: TA, runnerId: "runner-y", name: "box", version: "0", detectHarnesses: async () => [], log: (l) => logs.push(l), prefsFile: join(dir, "runner.json"), connection: { backoff: () => 40, revokedBackoffMs: 60_000 } });
    stops.push(() => r.stop());
    await r.start();
    await until(() => r.upstreams.connected());
    revoke = true;
    A.drop();
    await until(() => r.upstreams.revoked(PRIMARY));
    const dials = A.dials;
    await Bun.sleep(300);
    expect(A.dials).toBe(dials);
    expect(logs.some((l) => l.startsWith("the server says this runner's token is no longer valid"))).toBe(true);
  });
});

describe("a cloud app's server, by its own word (foliation-signin T8)", () => {
  // Through a cloud app's server, `runner-mac-*` is the person's Mac (shared/peerLink.ts isMacPeer):
  // only where this runner calls the upstream "cloud" and that server said so in its welcome.
  test("kind cloud and the server's welcome, both; a drop forgets it until the next welcome", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tether-upstreams-cloudapp-"));
    const prefsFile = join(dir, "runner.json");
    saveConfig({ runnerId: "runner-dev" }, prefsFile);
    const says = { a: false, b: true, c: true };
    const T = "token-0123456789abcdef";
    // A: the primary, "cloud" by TETHER_URL's guess (a local server, say). B: a desktop file whose server says cloud. C: a cloud file.
    const A = fakeServer(T, { cloud: () => says.a });
    const B = fakeServer(T, { cloud: () => says.b });
    const C = fakeServer(T, { cloud: () => says.c });
    const updir = join(dir, "upstreams.d");
    mkdirSync(updir, { mode: 0o700 });
    writeUpstream(updir, "desktop-b", { url: B.url, token: T, kind: "desktop", label: "Tether on mac" });
    writeUpstream(updir, "cloud-c", { url: C.url, token: T, kind: "cloud", label: "tether--me.example.dev" });
    const r = createRunner({ url: A.url, token: T, primaryMeta: { kind: "cloud", label: "127.0.0.1" }, upstreamsDir: updir, upstreamsScanMs: 40, runnerId: "runner-dev", name: "dev", version: "0", detectHarnesses: async () => [], prefsFile, log: () => {}, connection: { backoff: () => 40, dialTimeoutMs: 1000 } });
    stops.push(() => r.stop());
    await r.start();
    await until(() => ["primary", "desktop-b", "cloud-c"].every((u) => r.upstreams.connected(u)));
    // A "cloud" primary whose server doesn't say so (a local one, an older one): not a cloud app's.
    expect(r.upstreams.cloudApp(PRIMARY)).toBe(false);
    // A server that says so, but a desktop upstream here: not either.
    expect(r.upstreams.cloudApp("desktop-b")).toBe(false);
    expect(r.upstreams.cloudApp("cloud-c")).toBe(true);
    expect(r.look.cloudApp!("cloud-c")).toBe(true);
    expect(r.look.cloudApp!("internal")).toBe(false);
    expect(r.upstreams.cloudApp("nope")).toBe(false);
    // Its word is the connection's: gone with it, and asked again by the next server it reaches.
    says.c = false;
    const nc = C.connects;
    C.drop();
    await until(() => C.connects > nc && r.upstreams.connected("cloud-c") && C.hellos().length >= 2);
    expect(r.upstreams.cloudApp("cloud-c")).toBe(false);
    // The primary's server, now saying so (a real cloud app behind TETHER_URL), counts after its next welcome.
    says.a = true;
    const na = A.connects;
    A.drop();
    await until(() => A.connects > na && r.upstreams.connected(PRIMARY) && r.upstreams.cloudApp(PRIMARY));
  });
});

describe("runner-mac-* on a web app is the Mac app's runner alone (foliation-signin T8)", () => {
  const T = "token-0123456789abcdef";
  test("a cloud file may make only runner-local runner-mac-*; a runner whose own id is one stays off cloud servers", async () => {
    const d = mkdtempSync(join(tmpdir(), "tether-upstreams-macid-"));
    const f = (name: string, body: object) => writeUpstream(d, name, { url: "https://a.example", token: T, ...body });
    // The Mac app's runner: fine.
    expect(readUpstreamFile(f("a", { kind: "cloud", runnerId: "runner-mac-x" }), undefined, "runner-local").meta.runnerId).toBe("runner-mac-x");
    // A host claiming the Mac's name there, or a host whose own id is one going there under it: refused.
    expect(() => readUpstreamFile(f("b", { kind: "cloud", runnerId: "runner-mac-x" }), undefined, "runner-dev")).toThrow("needs another runnerId");
    expect(() => readUpstreamFile(f("c", { kind: "cloud" }), undefined, "runner-mac-mini")).toThrow("needs another runnerId");
    // Under another id, or to a desktop app (a local server, where the name means nothing): fine.
    expect(readUpstreamFile(f("d", { kind: "cloud", runnerId: "runner-mini" }), undefined, "runner-mac-mini").meta.runnerId).toBe("runner-mini");
    expect(readUpstreamFile(f("e", { kind: "desktop" }), undefined, "runner-mac-mini").meta.kind).toBe("desktop");
    expect(readUpstreamFile(f("g", { kind: "cloud", runnerId: "runner-macbox" }), undefined, "runner-dev").meta.runnerId).toBe("runner-macbox");
    // Through a runner: such a file never connects, and the log says why.
    const C = fakeServer(T);
    const updir = join(d, "up");
    mkdirSync(updir, { mode: 0o700 });
    writeUpstream(updir, "cloud", { url: C.url, token: T, kind: "cloud", runnerId: "runner-mac-x" });
    const A = fakeServer(T);
    const logs: string[] = [];
    const r = createRunner({ url: A.url, token: T, primaryMeta: { kind: "desktop", label: "Tether desktop app" }, upstreamsDir: updir, upstreamsScanMs: 40, runnerId: "runner-dev", name: "dev", version: "0", detectHarnesses: async () => [], log: (l) => logs.push(l), prefsFile: join(d, "runner.json"), connection: { backoff: () => 40 } });
    stops.push(() => r.stop());
    await r.start();
    await until(() => logs.some((l) => l.includes("needs another runnerId")));
    await Bun.sleep(150);
    expect(C.connects).toBe(0);
    // A "cloud" primary (TETHER_URL) for a runner whose own id is a Mac's name: refused at once; to a desktop app, fine.
    const opts = { url: A.url, token: T, runnerId: "runner-mac-mini", name: "mini", version: "0", detectHarnesses: async () => [], log: () => {}, prefsFile: join(d, "runner2.json") };
    expect(() => createRunner(opts)).toThrow("is a name for the Mac app's own runner");
    expect(() => createRunner({ ...opts, primaryMeta: { kind: "cloud", label: "x" } })).toThrow("is a name for the Mac app's own runner");
    const ok = createRunner({ ...opts, primaryMeta: { kind: "desktop", label: "Tether desktop app" } });
    expect(ok.upstreams.ids()).toEqual(["primary"]);
  });
});
