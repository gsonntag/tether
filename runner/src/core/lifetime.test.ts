// A runner left without its server for hours (the desktop app closed with "Keep running"): it keeps
// running turns, queues and scheduled sends, keeps dialing with a backoff that never grows past
// 30 s, and never exits. Hours are compressed: many refused dials with a tiny backoff, and a runner
// whose server isn't there at all while its sessions work.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../config";
import { PROTOCOL_VERSION } from "../../../shared/protocol";
import { backoffDelay, Connection } from "./connection";
import { PersistentFakeAdapter } from "./fakeHarness";
import { createRunner } from "./runner";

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

test("the backoff never grows past 30 s (plus jitter), however long it has been", () => {
  for (const a of [5, 10, 11, 100, 1_000, 100_000]) {
    expect(backoffDelay(a, () => 1)).toBeLessThanOrEqual(36_000);
    expect(backoffDelay(a, () => 0)).toBeGreaterThanOrEqual(24_000);
  }
});

test("hundreds of refused dials: it keeps dialing, never gives up, and connects once the server is there", async () => {
  // A port with nothing on it, then a server on that same port.
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  let dials = 0;
  const logs: string[] = [];
  const conn = new Connection({
    url: `http://127.0.0.1:${port}`,
    token: "tok",
    hello: async () => ({ id: "box", name: "box", hostname: "box", version: "0", protocol: PROTOCOL_VERSION, harnesses: [] }),
    onRpc: async () => ({ ok: true, data: null }),
    log: (l) => logs.push(l),
    backoff: () => (dials++, 1),
    fetch: (async () => {
      throw new Error("refused");
    }) as unknown as typeof fetch,
  });
  stops.push(() => conn.stop());
  conn.start();
  await until(() => dials >= 300, 30_000);
  expect(conn.connected).toBe(false);
  const s = Bun.serve({
    port,
    hostname: "127.0.0.1",
    fetch: (req, srv) => (srv.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 })),
    websocket: { message: (ws, raw) => void (JSON.parse(String(raw)).t === "hello" && ws.send(JSON.stringify({ t: "welcome" }))) },
  });
  stops.push(() => s.stop(true));
  await until(() => conn.connected, 10_000);
}, 45_000);

test("with no server at all, a turn runs to its end, the queue goes after it and a scheduled message at its time", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tether-lifetime-"));
  const project = join(dir, "project");
  mkdirSync(project);
  saveConfig({ runnerId: "runner-life" }, join(dir, "runner.json"));
  const fake = new PersistentFakeAdapter({ dir: join(dir, "fake"), delayMs: 20, slowMs: 1500 });
  const r = createRunner({ url: "http://127.0.0.1:9", token: "t", runnerId: "runner-life", name: "life", version: "0", detectHarnesses: async () => [{ id: "claude", version: "0" }], adapters: [fake], prefsFile: join(dir, "runner.json"), log: () => {}, connection: { dialTimeoutMs: 200, backoff: () => 50 } });
  stops.push(() => r.stop());
  await r.start();
  const op = async (name: string, args: object) => {
    const res = await r.ops.handle(name, args);
    if (!res.ok) throw new Error(res.error);
    return res.data as any;
  };
  const { sessionId: id } = await op("newSession", { harness: "claude", projectPath: project });
  void op("send", { sessionId: id, text: "slow work" });
  await until(() => r.core.sessions.get(id)?.state.status === "running");
  await op("queue", { sessionId: id, text: "after it" });
  await op("queue", { sessionId: id, text: "at its time", at: Date.now() + 2500 });
  const sent = () => fake.drivers.flatMap((d) => d.sent);
  await until(() => sent().includes("after it"), 10_000);
  await until(() => sent().includes("at its time"), 10_000);
  expect(sent()).toEqual(["slow work", "after it", "at its time"]);
  // Never connected the whole time; what it would have told browsers just isn't sent.
  expect(r.upstreams.connected()).toBe(false);
  expect(r.upstreams.sendAll({ t: "ping" })).toBe(false);
}, 30_000);
