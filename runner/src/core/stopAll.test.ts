// stopAll and resumeAll (stopAll.ts) on a real runner core with the persistent fake harness
// (fakeHarness.ts), runner.json and the fake's store in temp folders, so a restart reads them back.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../config";
import type { FakeDriver } from "./fakeAdapter";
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

function place() {
  const dir = mkdtempSync(join(tmpdir(), "tether-stopall-"));
  const project = join(dir, "project");
  mkdirSync(project);
  saveConfig({ runnerId: "runner-test" }, join(dir, "runner.json"));
  return { dir, project };
}

/** A runner on these files; its connection dials nowhere (no server is needed here). */
function runner(dir: string, o: { slowMs?: number; startGate?: Promise<void> } = {}) {
  const fake = new PersistentFakeAdapter({ dir: join(dir, "fake"), delayMs: 20, slowMs: o.slowMs ?? 30_000 });
  if (o.startGate) fake.startGate = o.startGate;
  const logs: string[] = [];
  const r = createRunner({ url: "http://127.0.0.1:9", token: "t", runnerId: "runner-test", name: "test", version: "0", detectHarnesses: async () => [{ id: "claude", version: "0" }], adapters: [fake], prefsFile: join(dir, "runner.json"), log: (l) => logs.push(l), connection: { dialTimeoutMs: 200 } });
  r.live.quiet = { quietMs: 50, pollMs: 20, maxMs: 3000 };
  stops.push(() => r.stop());
  return { r, fake, logs };
}

const op = async (r: ReturnType<typeof createRunner>, name: string, args: object = {}) => {
  const res = await r.ops.handle(name, args);
  if (!res.ok) throw new Error(res.error);
  return res.data as any;
};

async function newSession(r: ReturnType<typeof createRunner>, project: string) {
  const { sessionId } = await op(r, "newSession", { harness: "claude", projectPath: project });
  return sessionId as string;
}

const allSent = (fake: PersistentFakeAdapter) => fake.drivers.flatMap((d) => d.sent);

describe("stopAll", () => {
  test("a running turn is interrupted and background work stopped; it says which stopped; the pause is saved and said in hello", async () => {
    const { dir, project } = place();
    const { r, fake } = runner(dir);
    const id = await newSession(r, project);
    const sending = r.ops.handle("send", { sessionId: id, text: "be slow please" });
    await until(() => r.core.sessions.get(id)?.state.status === "running" && fake.drivers.length === 1);
    const d = fake.drivers[0]! as FakeDriver & { stopBackground?: () => Promise<void> };
    // Background work beside the turn (a background shell): Stop leaves it, stopAll doesn't.
    let backgroundStopped = 0;
    d.isBusy = true;
    d.stopBackground = async () => {
      backgroundStopped++;
      d.isBusy = false;
    };
    const res = await op(r, "stopAll");
    expect(res).toEqual({ stopped: [{ id, title: "be slow please" }], notStopped: [] });
    expect(d.interrupted).toBe(1);
    expect(backgroundStopped).toBe(1);
    expect(r.core.sessions.get(id)!.state.status).toBe("idle");
    expect(JSON.parse(readFileSync(join(dir, "runner.json"), "utf8")).paused).toBe("stopped");
    expect(r.live.pausedAll()).toBe(true);
    await sending;
  });

  test("a session it can't confirm idle is reported by name", async () => {
    const { dir, project } = place();
    const { r, fake } = runner(dir);
    const id = await newSession(r, project);
    void r.ops.handle("send", { sessionId: id, text: "slow one" });
    await until(() => fake.drivers.length === 1 && r.core.sessions.get(id)?.state.status === "running");
    // A harness that ignores the interrupt.
    fake.drivers[0]!.interrupt = async () => {};
    const { stopAll } = await import("./stopAll");
    const res = await stopAll({ core: r.core, live: r.live, waitMs: 600, againMs: 200 });
    expect(res.stopped).toEqual([]);
    expect(res.notStopped).toEqual([{ id, title: expect.any(String), why: expect.stringContaining("still working") }]);
    fake.drivers[0]!.closed = true;
  });

  test("while paused: a send waits in the queue, a steer is refused, a scheduled send due later isn't sent; resumeAll lets the queue go and holds what came due", async () => {
    const { dir, project } = place();
    const { r, fake } = runner(dir);
    const id = await newSession(r, project);
    await op(r, "send", { sessionId: id, text: "first" });
    await until(() => r.core.sessions.get(id)!.state.status === "idle" && allSent(fake).length === 1);
    expect(await op(r, "stopAll")).toEqual({ stopped: [], notStopped: [] });
    // Yours and an agent's (tether) sends: queued, not thrown away, not errors.
    await op(r, "send", { sessionId: id, text: "second" });
    await r.look.sessions.send(id, "from an agent");
    await op(r, "queue", { sessionId: id, text: "at its time", at: Date.now() + 400 });
    // A steer to the main session waits in its queue too.
    expect(await r.ops.handle("steer", { sessionId: id, text: "steered" })).toEqual({ ok: true, data: null });
    await Bun.sleep(1200);
    expect(allSent(fake)).toEqual(["first"]);
    const s = r.core.sessions.get(id)!;
    expect(s.state.queue.map((m) => m.text)).toEqual(["second", "from an agent", "at its time", "steered"]);
    expect(await op(r, "resumeAll")).toEqual({ paused: false });
    await until(() => allSent(fake).length === 4);
    expect(allSent(fake)).toEqual(["first", "second", "from an agent", "steered"]);
    // Came due while paused: it waits for you, as after a Stop.
    await until(() => s.state.queue.length === 1);
    expect(s.state.queue[0]).toMatchObject({ text: "at its time", held: "stopped" });
    expect(JSON.parse(readFileSync(join(dir, "runner.json"), "utf8")).paused).toBeUndefined();
  });

  test("a queue drain racing stopAll doesn't send once the pause is set (it goes back in the queue)", async () => {
    const { dir, project } = place();
    const { r, fake } = runner(dir);
    const id = await newSession(r, project);
    await until(() => fake.drivers.length === 1 && !r.core.sessions.get(id)!.starting);
    // Its harness is closed, and the next start is slow: the drain's send waits for it.
    await r.look.sessions.closeDriver(id);
    let open!: () => void;
    fake.startGate = new Promise<void>((res) => (open = res));
    await op(r, "queue", { sessionId: id, text: "racing" });
    // The drain's send is on its way: the harness is still starting.
    await until(() => !!r.core.sessions.get(id)!.sending);
    const stopping = op(r, "stopAll");
    await Bun.sleep(50);
    open();
    const res = await stopping;
    expect(res.notStopped).toEqual([]);
    await Bun.sleep(300);
    expect(allSent(fake)).toEqual([]);
    expect(r.core.sessions.get(id)!.state.queue.map((m) => m.text)).toEqual(["racing"]);
  });

  test("a steer whose awaits a stopAll lands in never reaches the harness: it waits in the queue", async () => {
    const { dir, project } = place();
    const { r, fake } = runner(dir);
    fake.capabilities = { ...fake.capabilities, canSteer: true, commands: true };
    const id = await newSession(r, project);
    void r.ops.handle("send", { sessionId: id, text: "slow turn" });
    await until(() => fake.drivers.length === 1 && r.core.sessions.get(id)?.state.status === "running");
    const d = fake.drivers[0]! as FakeDriver & { isCommand?: (t: string) => Promise<boolean> };
    // The steer waits on an await (is it a command?) while stopAll pauses the runner; this harness ignores the interrupt.
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    let asked!: () => void;
    const askedP = new Promise<void>((res) => (asked = res));
    d.isCommand = async () => (asked(), await gate, false);
    d.interrupt = async () => {};
    const steering = r.ops.handle("steer", { sessionId: id, text: "late steer" });
    await askedP;
    const { stopAll } = await import("./stopAll");
    await stopAll({ core: r.core, live: r.live, waitMs: 300, againMs: 1000 });
    release();
    expect(await steering).toEqual({ ok: true, data: null });
    expect(d.steered).toEqual([]);
    expect(r.core.sessions.get(id)!.state.queue.map((m) => m.text)).toEqual(["late steer"]);
    expect(r.live.steersInFlight()).toBe(0);
    d.closed = true;
  });

  test("a steer already handed to the harness settles before stopAll interrupts", async () => {
    const { dir, project } = place();
    const { r, fake } = runner(dir);
    fake.capabilities = { ...fake.capabilities, canSteer: true };
    const id = await newSession(r, project);
    void r.ops.handle("send", { sessionId: id, text: "slow turn" });
    await until(() => fake.drivers.length === 1 && r.core.sessions.get(id)?.state.status === "running");
    const d = fake.drivers[0]!;
    const order: string[] = [];
    let land!: () => void;
    d.steer = async (t: string) => {
      order.push(`steer ${t}`);
      await new Promise<void>((res) => (land = res));
      order.push("landed");
    };
    const interrupt = d.interrupt.bind(d);
    d.interrupt = async () => (order.push("interrupt"), interrupt());
    const steering = r.ops.handle("steer", { sessionId: id, text: "x" });
    await until(() => order.length === 1);
    expect(r.live.steersInFlight()).toBe(1);
    const stopping = op(r, "stopAll");
    await Bun.sleep(200);
    land();
    await stopping;
    await steering;
    expect(order).toEqual(["steer x", "landed", "interrupt"]);
  });

  test("a source change (carry) a pause lands in doesn't complete without an answer: the message waits in the session's queue", async () => {
    const { dir, project } = place();
    const { r, fake } = runner(dir);
    const id = await newSession(r, project);
    await until(() => fake.drivers.length === 1 && !r.core.sessions.get(id)!.starting);
    r.core.o.prefs.set(id, { nextSource: "anthropic" });
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    let carried: string | undefined;
    r.live.carrier = async () => {
      await gate;
      carried = await r.look.sessions.create({ harness: "claude", projectPath: project, source: "subscription" });
      return carried;
    };
    const sending = r.ops.handle("send", { sessionId: id, text: "to the new source" });
    await until(() => !!r.core.sessions.get(id)!.carrying);
    await op(r, "stopAll");
    release();
    expect(await sending).toEqual({ ok: true, data: null });
    expect(carried).toBeTruthy();
    expect(allSent(fake)).toEqual([]);
    expect(r.core.sessions.get(id)!.state.queue.map((m) => m.text)).toEqual(["to the new source"]);
    expect(r.core.sessions.get(id)!.carrying).toBeFalsy();
  });

  test("a queue drain that reached the harness first is interrupted", async () => {
    const { dir, project } = place();
    const { r, fake } = runner(dir);
    const id = await newSession(r, project);
    await op(r, "queue", { sessionId: id, text: "slow from the queue" });
    await until(() => fake.drivers.length === 1 && fake.drivers[0]!.sent.length === 1);
    const res = await op(r, "stopAll");
    expect(res.stopped).toEqual([{ id, title: "slow from the queue" }]);
    expect(fake.drivers[0]!.interrupted).toBe(1);
  });
});

describe("bounds", () => {
  test("a harness whose interrupt never answers doesn't hold stopAll past its wait; it is named", async () => {
    const { dir, project } = place();
    const { r, fake } = runner(dir);
    const a = await newSession(r, project);
    const b = await newSession(r, project);
    void r.ops.handle("send", { sessionId: a, text: "slow a" });
    void r.ops.handle("send", { sessionId: b, text: "slow b" });
    await until(() => fake.drivers.length === 2 && [a, b].every((id) => r.core.sessions.get(id)?.state.status === "running"));
    const hung = fake.drivers.find((d) => d.nativeId === r.core.sessions.get(a)!.summary.nativeId)!;
    hung.interrupt = () => new Promise<void>(() => {});
    const { stopAll } = await import("./stopAll");
    const t0 = Date.now();
    const res = await stopAll({ core: r.core, live: r.live, waitMs: 800, againMs: 5000 });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(res.notStopped).toEqual([{ id: a, title: expect.any(String), why: "didn't answer the interrupt" }]);
    // The other session was stopped at the same time, not after the hung one.
    expect(res.stopped.map((x) => x.id)).toEqual([b]);
    hung.closed = true;
  });

  test("a session running only background work or `!` commands keeps its queue as it was (no Stop hold)", async () => {
    const { dir, project } = place();
    const { r, fake } = runner(dir);
    const id = await newSession(r, project);
    await until(() => fake.drivers.length === 1 && !r.core.sessions.get(id)!.starting);
    const d = fake.drivers[0]! as FakeDriver & { stopBackground?: () => Promise<void> };
    d.isBusy = true;
    d.stopBackground = async () => void (d.isBusy = false);
    await op(r, "queue", { sessionId: id, text: "scheduled", at: Date.now() + 60_000 });
    await op(r, "queue", { sessionId: id, text: "later" });
    const s = r.core.sessions.get(id)!;
    const res = await op(r, "stopAll");
    expect(res.stopped).toEqual([{ id, title: expect.any(String) }]);
    // Not Stopped (no turn ran): its queue isn't held, its scheduled message isn't marked.
    expect(d.interrupted).toBe(0);
    expect(s.state.queueHeld).toBeFalsy();
    expect(s.state.queue.find((m) => m.text === "scheduled")?.held).toBeUndefined();
  });

  test("a resumeAll while stopAll lets sends settle: it returns at once, cancelled, and stops nothing", async () => {
    const { dir, project } = place();
    const { r, fake } = runner(dir);
    const id = await newSession(r, project);
    await until(() => fake.drivers.length === 1 && !r.core.sessions.get(id)!.starting);
    await r.look.sessions.closeDriver(id);
    let open!: () => void;
    fake.startGate = new Promise<void>((res) => (open = res));
    await op(r, "queue", { sessionId: id, text: "on its way" });
    await until(() => !!r.core.sessions.get(id)!.sending);
    const calls: string[] = [];
    const live = r.live as any;
    for (const m of ["interrupt", "stopBackground"]) {
      const f = live[m].bind(live);
      live[m] = (...a: unknown[]) => (calls.push(m), f(...a));
    }
    const t0 = Date.now();
    const stopping = op(r, "stopAll");
    await Bun.sleep(150);
    await op(r, "resumeAll");
    const res = await stopping;
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(res.cancelled).toBe("resumed");
    expect(calls).toEqual([]);
    open();
    // Not paused any more: the send goes on.
    await until(() => allSent(fake).includes("on its way"));
  });

  test("a resumeAll while a session is being stopped: no stop action runs after it, and stopAll returns at once", async () => {
    const { dir, project } = place();
    const { r, fake } = runner(dir);
    const id = await newSession(r, project);
    await until(() => fake.drivers.length === 1 && !r.core.sessions.get(id)!.starting);
    await r.look.sessions.closeDriver(id);
    const s = r.core.sessions.get(id)!;
    s.setState({ status: "running", terminal: { kind: "shared" } });
    const calls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    let reached!: () => void;
    const at = new Promise<void>((res) => (reached = res));
    fake.interruptDetached = async () => {
      calls.push("interruptDetached");
      reached();
      await gate;
    };
    const live = r.live as any;
    for (const m of ["interrupt", "stopBackground"]) {
      const f = live[m].bind(live);
      live[m] = (...a: unknown[]) => (calls.push(m), f(...a));
    }
    const { stopAll } = await import("./stopAll");
    const stopping = stopAll({ core: r.core, live: r.live, waitMs: 5000 });
    await at;
    await op(r, "resumeAll");
    const t0 = Date.now();
    const res = await stopping;
    expect(Date.now() - t0).toBeLessThan(500);
    expect(res).toEqual({ stopped: [], notStopped: [{ id, title: expect.any(String), why: "resumeAll came first; it wasn't stopped" }], cancelled: "resumed" });
    release();
    await Bun.sleep(100);
    expect(calls).toEqual(["interruptDetached"]);
    s.setState({ status: "idle", terminal: undefined });
  });

  test("a stopAll right after a resumeAll ended the one under way starts a new run: it pauses again and stops", async () => {
    const { dir, project } = place();
    const { r, fake } = runner(dir);
    const id = await newSession(r, project);
    void r.ops.handle("send", { sessionId: id, text: "slow" });
    await until(() => fake.drivers.length === 1 && r.core.sessions.get(id)?.state.status === "running");
    const d = fake.drivers[0]!;
    // The first interrupt never answers; the next one does.
    const real = d.interrupt.bind(d);
    let calls = 0;
    d.interrupt = () => (++calls === 1 ? new Promise<void>(() => {}) : real());
    const first = op(r, "stopAll");
    await until(() => calls === 1);
    await op(r, "resumeAll");
    // Before the first run has noticed the resume (it looks every 100 ms).
    const second = op(r, "stopAll");
    expect((await first).cancelled).toBe("resumed");
    const res = await second;
    expect(res.cancelled).toBeUndefined();
    expect(res.stopped).toEqual([{ id, title: expect.any(String) }]);
    expect(r.live.pausedAll()).toBe(true);
    expect(calls).toBe(2);
  });

  test("interrupt whilePaused does nothing once the runner isn't paused; a plain interrupt is unchanged", async () => {
    const { dir, project } = place();
    const { r, fake } = runner(dir);
    const id = await newSession(r, project);
    void r.ops.handle("send", { sessionId: id, text: "slow" });
    await until(() => fake.drivers.length === 1 && r.core.sessions.get(id)?.state.status === "running");
    await op(r, "queue", { sessionId: id, text: "after" });
    await r.live.interrupt(id, { whilePaused: true });
    expect(fake.drivers[0]!.interrupted).toBe(0);
    expect(r.core.sessions.get(id)!.state.queueHeld).toBeFalsy();
    await r.live.interrupt(id);
    expect(fake.drivers[0]!.interrupted).toBe(1);
    expect(r.core.sessions.get(id)!.state.queueHeld).toBe(true);
  });

  test("a resumeAll during stopAll ends it: nothing more is interrupted", async () => {
    const { dir, project } = place();
    const { r, fake } = runner(dir);
    const id = await newSession(r, project);
    void r.ops.handle("send", { sessionId: id, text: "slow" });
    await until(() => fake.drivers.length === 1 && r.core.sessions.get(id)?.state.status === "running");
    const d = fake.drivers[0]!;
    d.interrupt = async () => {};
    const { stopAll } = await import("./stopAll");
    const stopping = stopAll({ core: r.core, live: r.live, waitMs: 5000, againMs: 100 });
    await until(() => d.interrupted === 0 && r.live.pausedAll());
    await Bun.sleep(150);
    await op(r, "resumeAll");
    const t0 = Date.now();
    const res = await stopping;
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(res.notStopped.map((x) => x.id)).toEqual([id]);
    d.closed = true;
  });
});

describe("terminals", () => {
  test("a handoff TUI that is working is quit through terminal mode; a shared one with no driver is interrupted on its own server", async () => {
    const { dir, project } = place();
    const { r, fake } = runner(dir);
    const handoff = await newSession(r, project);
    const shared = await newSession(r, project);
    await until(() => fake.drivers.length === 2 && ![handoff, shared].some((id) => r.core.sessions.get(id)!.starting));
    await r.look.sessions.closeDriver(shared);
    const h = r.core.sessions.get(handoff)!;
    const sh = r.core.sessions.get(shared)!;
    h.setState({ mode: "terminal", status: "running", terminal: { kind: "handoff" } });
    sh.setState({ status: "running", terminal: { kind: "shared" } });
    const ended: string[] = [];
    const detached: string[] = [];
    // The TUI's turn ends once its own server is asked (the terminal sees it go idle).
    fake.interruptDetached = async (nativeId: string) => {
      detached.push(nativeId);
      sh.setState({ status: "idle" });
    };
    const { stopAll } = await import("./stopAll");
    const res = await stopAll({
      core: r.core,
      live: r.live,
      terminal: {
        end: async (id) => {
          ended.push(id);
          r.core.sessions.get(id)!.setState({ mode: "live", status: "idle", terminal: undefined });
        },
      },
    });
    expect(ended).toEqual([handoff]);
    expect(detached).toEqual([sh.summary.nativeId]);
    expect(res.stopped.map((x) => x.id).sort()).toEqual([handoff, shared].sort());
    expect(res.notStopped).toEqual([]);
  });
});

describe("after a restart", () => {
  test("nothing continues and nothing is sent until resumeAll; the session's own held queue waits for its Resume; the fake's store is read back", async () => {
    const { dir, project } = place();
    const a = runner(dir);
    a.r.start();
    const id = await newSession(a.r, project);
    await op(a.r, "send", { sessionId: id, text: "hello" });
    await until(() => allSent(a.fake).length === 1 && a.r.core.sessions.get(id)!.state.status === "idle");
    void a.r.ops.handle("send", { sessionId: id, text: "slow now" });
    await until(() => a.r.core.sessions.get(id)!.state.status === "running");
    await op(a.r, "queue", { sessionId: id, text: "waiting" });
    await op(a.r, "stopAll");
    await a.r.stop();
    // As if a crash had left the turn marked running: the next start would continue it.
    const file = join(dir, "runner.json");
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    expect(cfg.paused).toBe("stopped");
    cfg.sessions[id] = { ...cfg.sessions[id], running: true };
    writeFileSync(file, JSON.stringify(cfg));

    const b = runner(dir);
    await b.r.start();
    await Bun.sleep(1500);
    expect(b.r.live.pausedAll()).toBe(true);
    expect(allSent(b.fake)).toEqual([]);
    const s = await b.r.core.open(id);
    await b.r.core.load(s);
    // The fake harness kept the first turn's messages in its store.
    expect(s.transcript!.messages.some((m) => m.parts.some((p) => p.type === "text" && p.text === "Fake reply to: hello"))).toBe(true);
    expect(s.state.queue.map((m) => m.text)).toEqual(["waiting"]);
    expect(JSON.parse(readFileSync(file, "utf8")).sessions[id].running).toBeUndefined();

    await op(b.r, "resumeAll");
    await Bun.sleep(400);
    // Stop held the session's queue: it waits for that session's own Resume.
    expect(allSent(b.fake)).toEqual([]);
    await op(b.r, "resumeQueue", { sessionId: id });
    await until(() => allSent(b.fake).length === 1);
    expect(allSent(b.fake)).toEqual(["waiting"]);
  }, 20_000);
});
