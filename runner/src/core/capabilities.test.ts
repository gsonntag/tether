// The core's behaviour that follows a harness's capability flags (SPEC §2.5, §6, §6a): steering,
// subagent steering, harness-made session ids, a shared terminal and persistent sessions. Each
// test flips the flag on the fake harness and checks the core does what the flag says.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerToServer } from "../../../shared/protocol";
import type { HarnessCapabilities, HarnessId } from "../../../shared/transcript";
import { tetherRoute, type CommandRoute } from "../../../shared/commands";
import { agyCommandRoute } from "../adapters/antigravity/commands";
import { claudeCommandRoute } from "../adapters/claude/commands";
import { codexCommandRoute } from "../adapters/codex/commands";
import { opencodeCommandRoute } from "../adapters/opencode/commands";
import { saveConfig } from "../config";
import { RequestBroker } from "./broker";
import { EventBus } from "./bus";
import type { CoreEvents } from "./events";
import { FAKE_CAPS, FakeAdapter, FakeDriver, idle, say, subagent, toolCall, type Step } from "./fakeAdapter";
import { CONFIRM_TTL_MS } from "./commands";
import { LiveControl } from "./live";
import { OpRegistry } from "./ops";
import { registerSessionOps } from "./sessionOps";
import { Prefs } from "./prefs";
import { SessionCore } from "./sessions";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((f) => f()));

function setup(caps: Partial<HarnessCapabilities> = {}, o: { idleMs?: number; prefsFile?: string; harness?: HarnessId } = {}) {
  const adapter = new FakeAdapter(o.harness);
  adapter.capabilities = { ...FAKE_CAPS, ...caps };
  const bus = new EventBus<CoreEvents>();
  const frames: RunnerToServer[] = [];
  const prefsFile = o.prefsFile ?? join(mkdtempSync(join(tmpdir(), "tether-caps-")), "runner.json");
  if (!o.prefsFile) saveConfig({ runnerId: "test" }, prefsFile);
  const prefs = new Prefs(prefsFile, 0);
  const core = new SessionCore({ adapters: [adapter], bus, send: (m) => (frames.push(m), true), epoch: "e1", prefs, evictMs: 50, log: () => {} });
  const live = new LiveControl(core, new RequestBroker(), { idleMs: o.idleMs ?? 60_000 });
  live.reaskMs = 5;
  cleanups.push(() => core.stop());
  return { adapter, core, live, prefs, prefsFile, frames };
}

/** A turn that waits until released (so steering has something running to go into). */
async function until(f: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

function held(): { step: Step; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  return { step: async () => gate, release };
}

describe("steering (capabilities.canSteer)", () => {
  test("a harness that can steer takes a message into the running turn; not when idle", async () => {
    const { adapter, live } = setup({ canSteer: true });
    adapter.addStored("s1", []);
    const h = held();
    adapter.script = () => [say("a1", "working"), h.step, idle];
    const sending = live.send("claude:s1", "start");
    await Bun.sleep(5);
    await live.steer("claude:s1", "also this");
    expect(adapter.drivers[0]!.steered).toEqual(["also this"]);
    h.release();
    await sending;
    await expect(live.steer("claude:s1", "late")).rejects.toThrow("Nothing is running to steer");
  });

  /** A stored session sent to, its harness still starting until `up()`. */
  function coldStart() {
    const c = setup({ canSteer: true });
    c.adapter.addStored("s1", []);
    let up!: () => void;
    c.adapter.startGate = new Promise<void>((r) => (up = r));
    const h = held();
    c.adapter.script = () => [h.step, idle];
    const sending = c.live.send("claude:s1", "start");
    return { ...c, up, sending, finish: h.release };
  }

  test("steering while the harness starts follows the message that's starting it", async () => {
    const { adapter, live, up, sending, finish } = coldStart();
    await Bun.sleep(5);
    const steer = FakeDriver.prototype.steer;
    let sentFirst: string[] | undefined;
    FakeDriver.prototype.steer = async function (this: FakeDriver, text: string) {
      sentFirst = [...this.sent];
      await steer.call(this, text);
    };
    try {
      const steering = live.steer("claude:s1", "also this");
      await Bun.sleep(5);
      expect(adapter.drivers).toHaveLength(0);
      up();
      await steering;
    } finally {
      FakeDriver.prototype.steer = steer;
    }
    expect(sentFirst).toEqual(["start"]);
    expect(adapter.drivers[0]!.steered).toEqual(["also this"]);
    finish();
    await sending;
  });

  test("steering while the harness starts, and it can't: says nothing runs, not a second failure", async () => {
    const { adapter, live, up, sending } = coldStart();
    adapter.startError = "no such binary";
    await Bun.sleep(5);
    const steering = live.steer("claude:s1", "also this");
    up();
    const [sent, steered] = await Promise.allSettled([sending, steering]);
    expect(String((sent as PromiseRejectedResult).reason)).toContain("no such binary");
    expect(String((steered as PromiseRejectedResult).reason)).toContain("Nothing is running to steer");
  });

  test("steering while the harness starts, then Stop: nothing to steer into", async () => {
    const { live, up, sending } = coldStart();
    await Bun.sleep(5);
    const steering = live.steer("claude:s1", "also this");
    await live.interrupt("claude:s1");
    up();
    const [sent, steered] = await Promise.allSettled([sending, steering]);
    expect(String((sent as PromiseRejectedResult).reason)).toContain("Stopped before it went out");
    expect(String((steered as PromiseRejectedResult).reason)).toContain("Nothing is running to steer");
  });

  test("a harness that can't steer refuses, and says why", async () => {
    const { adapter, live } = setup({ canSteer: false });
    adapter.addStored("s1", []);
    const h = held();
    adapter.script = () => [h.step, idle];
    const sending = live.send("claude:s1", "start");
    await Bun.sleep(5);
    await expect(live.steer("claude:s1", "x")).rejects.toThrow("can't take a message while it works");
    expect(adapter.drivers[0]!.steered).toEqual([]);
    h.release();
    await sending;
  });
});

describe("subagents (capabilities.subagents.steer)", () => {
  test('"direct": a running subagent takes your message itself (send or steer), not after it ends', async () => {
    const { adapter, core, live } = setup({ subagents: { view: true, stop: true, steer: "direct" } });
    adapter.addStored("s1", []);
    const h = held();
    adapter.script = () => [toolCall("m", "toolu_A", "Agent"), subagent("child-1", "toolu_A"), h.step, idle];
    const sending = live.send("claude:s1", "go");
    await Bun.sleep(5);
    await live.send("claude:child-1", "look in src too");
    await live.steer("claude:child-1", "and be quick");
    expect(adapter.drivers[0]!.steeredSubagents).toEqual([
      ["child-1", "look in src too"],
      ["child-1", "and be quick"],
    ]);
    // Stopped: it has finished, so a message goes to the main session instead.
    await live.interrupt("claude:child-1");
    expect((await core.open("claude:child-1")).childRunning).toBe(false);
    await expect(live.steer("claude:child-1", "more")).rejects.toThrow("This subagent has finished");
    h.release();
    await sending;
  });

  test("false: a subagent takes no messages", async () => {
    const { adapter, live } = setup({ subagents: { view: true, stop: true, steer: false } });
    adapter.addStored("s1", []);
    const h = held();
    adapter.script = () => [toolCall("m", "toolu_A", "Agent"), subagent("child-1", "toolu_A"), h.step, idle];
    const sending = live.send("claude:s1", "go");
    await Bun.sleep(5);
    await expect(live.send("claude:child-1", "hi")).rejects.toThrow("Subagents can't take messages");
    expect(adapter.drivers[0]!.steeredSubagents).toEqual([]);
    h.release();
    await sending;
  });
});

test("Stop on a live session before the message reached the harness: it never goes out", async () => {
  const { adapter, live } = setup();
  adapter.addStored("s1", []);
  await live.send("claude:s1", "first");
  const sending = live.send("claude:s1", "second");
  await live.interrupt("claude:s1");
  await expect(sending).rejects.toThrow("Stopped before it went out.");
  expect(adapter.drivers[0]!.sent).toEqual(["first"]);
});

describe("a stored session's mode changes, with something it left running", () => {
  test("it joins to say so, with no turn started; with nothing running it stays stored", async () => {
    const { adapter, core, live } = setup({ persistent: true });
    adapter.addStored("s1", []);
    adapter.backgroundRuns = async () => false;
    await live.setPermissionMode("claude:s1", "plan");
    const s = await core.open("claude:s1");
    expect(s.state.mode).toBe("stored");
    expect(adapter.drivers).toHaveLength(0);
    adapter.backgroundRuns = async () => true;
    adapter.script = () => [];
    await live.setPermissionMode("claude:s1", "acceptEdits").catch(() => {});
    expect(s.state.mode).toBe("live");
    expect(adapter.drivers).toHaveLength(1);
    expect(adapter.drivers[0]!.sent).toEqual([]);
  });
});

test("a harness that makes its own session ids: newSession waits for it, with the folder and settings", async () => {
  const { adapter, live, core } = setup();
  adapter.asyncIds = true;
  const dir = mkdtempSync(join(tmpdir(), "tether-caps-dir-"));
  const { sessionId } = await live.newSession({ harness: "claude", projectPath: dir, model: "m1", permissionMode: "auto" });
  expect(sessionId).toBe("claude:new-1");
  expect(adapter.newIds).toEqual([{ projectPath: dir, opts: { model: "m1", effort: undefined, permissionMode: "auto" } }]);
  expect((await core.open(sessionId)).state).toMatchObject({ mode: "live", model: "m1", permissionMode: "auto" });
});

test("a shared terminal keeps the session live: no idle close while the TUI is attached", async () => {
  const { adapter, core, live } = setup({ terminal: "shared" }, { idleMs: 20 });
  adapter.addStored("s1", []);
  await live.send("claude:s1", "hi");
  const s = await core.open("claude:s1");
  s.setState({ terminal: { kind: "shared" } });
  await Bun.sleep(80);
  expect(s.state.mode).toBe("live");
  expect(adapter.drivers[0]!.closed).toBe(false);
  // Detached: it closes when idle, as any live session does.
  s.setState({ terminal: undefined });
  await Bun.sleep(80);
  expect(s.state.mode).toBe("stored");
});

describe("persistent harnesses (capabilities.persistent)", () => {
  /** A runner that stopped mid-turn: the session's `running` mark is in runner.json. */
  async function stoppedMidTurn(caps: Partial<HarnessCapabilities>) {
    const first = setup(caps);
    first.adapter.addStored("s1", [{ id: "u1", role: "user", ts: 1, parts: [{ type: "text", text: "go" }] }]);
    const h = held();
    first.adapter.script = () => [h.step, idle];
    void first.live.send("claude:s1", "go");
    await Bun.sleep(5);
    expect(first.prefs.get("claude:s1").running).toBe(true);
    await first.live.closeAll();
    first.prefs.flush();
    // The next runner process, same runner.json.
    const next = setup(caps, { prefsFile: first.prefsFile });
    next.adapter.addStored("s1", [{ id: "u1", role: "user", ts: 1, parts: [{ type: "text", text: "go" }] }]);
    return next;
  }

  test("a turn running when the runner stopped goes on: the runner rejoins it, with no cut-off notice", async () => {
    const { adapter, core, live, prefs } = await stoppedMidTurn({ persistent: true });
    await live.rejoin();
    expect(adapter.drivers.length).toBe(1);
    const s = await core.open("claude:s1");
    expect(s.state.mode).toBe("live");
    expect(s.transcript!.messages.some((m) => m.role === "notice")).toBe(false);
    // It had finished meanwhile (the resumed driver says idle): nothing left to remember.
    expect(prefs.get("claude:s1").running).toBeUndefined();
  });

  test("a harness that isn't persistent: the cut-off turn is continued by Tether (not rejoined)", async () => {
    const { adapter, core, live } = await stoppedMidTurn({ persistent: false });
    await live.rejoin();
    expect(adapter.drivers.length).toBe(1);
    expect(adapter.drivers[0]!.sent[0]).toContain("Tether: continue after restart.");
    const s = await core.open("claude:s1");
    expect(s.transcript!.messages.some((m) => m.role === "notice" && /restarted mid-turn; continuing/.test(JSON.stringify(m.parts)))).toBe(true);
  });
});

describe("settings the harness keeps per session (capabilities.persistent)", () => {
  test("a stored session shows the session's own settings, and starting sends only what you set in Tether", async () => {
    const { adapter, core, live } = setup({ persistent: true });
    adapter.addStored("s1", []);
    adapter.sessionDefaults = { model: "luna", effort: "low", permissionMode: "read-only" };
    const s = await core.open("claude:s1");
    expect(s.state).toMatchObject({ model: "luna", effort: "low", permissionMode: "read-only" });
    expect(adapter.defaultsAsked.at(-1)).toEqual({ projectPath: "/p", nativeId: "s1" });
    await live.send("claude:s1", "hi");
    expect(adapter.drivers[0]!.opts).toEqual({});
  });

  test("a setting made in Tether is sent once; after the harness reports it, the harness's value rules", async () => {
    const { adapter, core, live, prefs } = setup({ persistent: true });
    adapter.addStored("s1", []);
    await live.setEffort("claude:s1", "medium");
    expect(prefs.get("claude:s1").effort).toBe("medium");
    await live.send("claude:s1", "hi");
    expect(adapter.drivers[0]!.opts).toEqual({ effort: "medium" });
    // The harness reports the session's settings (applied): Tether won't send them again.
    adapter.drivers[0]!.sink.state({ effort: "medium", model: "luna" });
    expect(prefs.get("claude:s1").effort).toBeUndefined();
    // Changed elsewhere (Codex's TUI): shown, and not undone at the next start.
    adapter.drivers[0]!.sink.state({ effort: "high" });
    expect((await core.open("claude:s1")).state.effort).toBe("high");
    expect(prefs.get("claude:s1").effort).toBeUndefined();
  });

  test("a setting the harness reports otherwise (not applied yet) stays, to be sent at the next start", async () => {
    const { adapter, live, prefs } = setup({ persistent: true });
    adapter.addStored("s1", []);
    await live.send("claude:s1", "hi");
    prefs.set("claude:s1", { permissionMode: "read-only" });
    adapter.drivers[0]!.sink.state({ permissionMode: "auto" });
    expect(prefs.get("claude:s1").permissionMode).toBe("read-only");
    adapter.drivers[0]!.sink.state({ permissionMode: "read-only" });
    expect(prefs.get("claude:s1").permissionMode).toBeUndefined();
  });

  test("a harness that doesn't keep them: a mode it reports (a plan approved) is kept for the next start", async () => {
    const { adapter, live, prefs } = setup({ persistent: false });
    adapter.addStored("s1", []);
    await live.send("claude:s1", "hi");
    adapter.drivers[0]!.sink.state({ permissionMode: "acceptEdits" });
    expect(prefs.get("claude:s1").permissionMode).toBe("acceptEdits");
  });
});

describe("a setting changed while live: shown only as the harness takes it, never looser at the next send", () => {
  async function live_(caps: Partial<HarnessCapabilities>) {
    const t = setup(caps);
    t.live.settingMs = 60;
    t.live.confirmMs = 80;
    t.adapter.addStored("s1", []);
    await t.core.subscribe("claude:s1");
    await t.live.send("claude:s1", "hi");
    await t.live.setPermissionMode("claude:s1", "auto");
    return { ...t, d: t.adapter.drivers[0]!, s: await t.core.open("claude:s1") };
  }

  test("rejected: every device goes back to what runs, the pref too, and the next send runs as shown", async () => {
    const { live, prefs, d, s, frames } = await live_({ persistent: true });
    d.setPermissionMode = async () => {
      throw new Error("Invalid request");
    };
    const before = frames.length;
    await expect(live.setPermissionMode("claude:s1", "read-only")).rejects.toThrow("didn't take that setting (Invalid request). It's unchanged.");
    expect(s.state.permissionMode).toBe("auto");
    expect(prefs.get("claude:s1").permissionMode).toBeUndefined();
    // Told to every watcher (a state event back to Auto went out after the Read only one).
    const states = frames.slice(before).filter((f: any) => f.t === "event" && f.event.type === "state" && f.event.state.permissionMode).map((f: any) => f.event.state.permissionMode);
    expect(states).toEqual(["read-only", "auto"]);
    await live.send("claude:s1", "next");
    expect(d.sent).toEqual(["hi", "next"]);
  });

  test("no answer in time: rolled back the same way", async () => {
    const { live, d, s } = await live_({ persistent: true });
    d.setPermissionMode = () => new Promise(() => {});
    await expect(live.setPermissionMode("claude:s1", "read-only")).rejects.toThrow("didn't answer");
    expect(s.state.permissionMode).toBe("auto");
  });

  test("taken but not confirmed: rolled back; confirmed late: kept", async () => {
    const { live, d, s, prefs } = await live_({ persistent: true });
    // Taken without a word back (the fake harness otherwise reports what it's given).
    d.onSetting = undefined;
    await expect(live.setPermissionMode("claude:s1", "read-only")).rejects.toThrow("didn't confirm");
    expect(s.state.permissionMode).toBe("auto");
    // Confirmed within the wait: applied.
    d.setPermissionMode = async (m) => void setTimeout(() => d.sink.state({ permissionMode: m }), 30);
    await live.setPermissionMode("claude:s1", "read-only");
    expect(s.state.permissionMode).toBe("read-only");
    expect(prefs.get("claude:s1").permissionMode).toBeUndefined();
  });

  test("a pending setting is applied and confirmed before the send; never confirmed: dropped, shown as confirmed, nothing sent", async () => {
    const { live, d, prefs, s } = await live_({ persistent: true });
    // Left pending (as when a change made while stored couldn't be confirmed yet).
    prefs.set("claude:s1", { permissionMode: "read-only" });
    s.setState({ permissionMode: "read-only" });
    const applied: string[] = [];
    d.onSetting = (_k, v) => void applied.push(v);
    await expect(live.send("claude:s1", "next")).rejects.toThrow("didn't confirm your new mode, so it's back to mode auto and nothing was sent");
    expect(d.sent).toEqual(["hi"]);
    expect(applied).toEqual(["read-only"]);
    // Dropped: shown as what the harness confirmed, and the next send goes out on that.
    expect(s.state.permissionMode).toBe("auto");
    expect(prefs.get("claude:s1").permissionMode).toBeUndefined();
    await live.send("claude:s1", "next");
    expect(d.sent).toEqual(["hi", "next"]);
    // Confirmed late after all: the true value shows, and it's said.
    d.sink.state({ permissionMode: "read-only" });
    expect(s.state.permissionMode).toBe("read-only");
    expect(s.transcript!.messages.some((m) => (m.parts[0] as any)?.text === "Claude Code applied your earlier change to the mode after all.")).toBe(true);
  });

  test("a pending setting confirmed within the wait: the send goes ahead", async () => {
    const { live, d, prefs } = await live_({ persistent: true });
    prefs.set("claude:s1", { permissionMode: "read-only" });
    d.onSetting = (k, v) => void setTimeout(() => d.sink.state({ [k]: v }), 30);
    await live.send("claude:s1", "next");
    expect(d.sent).toEqual(["hi", "next"]);
    expect(prefs.get("claude:s1").permissionMode).toBeUndefined();
  });

  test("rolled back after a timeout, then confirmed late: the true value shows and it's said", async () => {
    const { live, d, s } = await live_({ persistent: true });
    d.onSetting = undefined;
    await expect(live.setPermissionMode("claude:s1", "read-only")).rejects.toThrow("It's unchanged.");
    expect(s.state.permissionMode).toBe("auto");
    d.sink.state({ permissionMode: "read-only" });
    expect(s.state.permissionMode).toBe("read-only");
    expect(s.transcript!.messages.at(-1)!.parts[0]).toMatchObject({ text: "Claude Code applied your earlier change to the mode after all." });
  });

  test("changes made one after another are applied one at a time, in order", async () => {
    const { live, d } = await live_({ persistent: true });
    const order: string[] = [];
    d.onSetting = async (k, v) => {
      order.push(`start ${v}`);
      await Bun.sleep(v === "read-only" ? 30 : 1);
      order.push(`done ${v}`);
      d.sink.state({ [k]: v });
    };
    await Promise.all([live.setPermissionMode("claude:s1", "read-only"), live.setPermissionMode("claude:s1", "full-access")]);
    expect(order).toEqual(["start read-only", "done read-only", "start full-access", "done full-access"]);
  });

  test("a harness that doesn't confirm (Claude): a failed change is rolled back; a taken one stands", async () => {
    const { live, d, s } = await live_({ persistent: false });
    expect(s.state.permissionMode).toBe("auto");
    d.setPermissionMode = async () => {
      throw new Error("nope");
    };
    await expect(live.setPermissionMode("claude:s1", "plan")).rejects.toThrow("It's unchanged.");
    expect(s.state.permissionMode).toBe("auto");
  });
});

describe("a setting changed during a turn (capabilities.settingsApply)", () => {
  async function running(caps: Partial<HarnessCapabilities>) {
    const t = setup({ ...caps });
    t.adapter.addStored("s1", []);
    const h = held();
    t.adapter.script = () => [h.step, idle];
    await t.live.setPermissionMode("claude:s1", "full-access");
    const sending = t.live.send("claude:s1", "go");
    await Bun.sleep(5);
    const s = await t.core.open("claude:s1");
    return { ...t, s, h, sending };
  }

  test('"nextTurn": the running turn\'s own value shows beside the change until the turn ends', async () => {
    const { live, s, h, sending } = await running({ settingsApply: "nextTurn" });
    await live.setPermissionMode("claude:s1", "read-only");
    expect(s.state).toMatchObject({ permissionMode: "read-only", turnSettings: { permissionMode: "full-access" } });
    // Changed back to what the turn runs with: nothing differs.
    await live.setPermissionMode("claude:s1", "full-access");
    expect(s.state.turnSettings).toBeUndefined();
    await live.setPermissionMode("claude:s1", "read-only");
    expect(s.state.turnSettings).toEqual({ permissionMode: "full-access" });
    h.release();
    await sending;
    expect(s.state.turnSettings).toBeUndefined();
    expect(s.state.permissionMode).toBe("read-only");
  });

  test('"now" (default): a change applies to the running turn; nothing extra shows', async () => {
    const { live, s, h, sending } = await running({});
    await live.setPermissionMode("claude:s1", "read-only");
    expect(s.state.turnSettings).toBeUndefined();
    h.release();
    await sending;
  });

  test("while a handoff TUI drives, settings are refused (it takes none from Tether); shared is fine", async () => {
    const t = setup({ terminal: "handoff" });
    t.adapter.addStored("s1", []);
    const s = await t.core.open("claude:s1");
    s.setState({ mode: "terminal", terminal: { kind: "handoff" } });
    await expect(t.live.setPermissionMode("claude:s1", "plan")).rejects.toThrow("Claude Code is open in the terminal. Change it there.");
    expect(s.state.permissionMode).toBeUndefined();
    const u = setup({ terminal: "shared" });
    u.adapter.addStored("s1", []);
    await u.live.send("claude:s1", "hi");
    (await u.core.open("claude:s1")).setState({ terminal: { kind: "shared" } });
    await u.live.setPermissionMode("claude:s1", "plan");
    expect(u.adapter.drivers[0]!.settings.permissionMode).toBe("plan");
  });
});

describe("P4 review 5: never running looser than shown", () => {
  test("a send that joins a turn another client started is refused, and the session shows it running", async () => {
    const { adapter, core, live } = setup({ persistent: true, settingsApply: "nextTurn" });
    adapter.addStored("s1", []);
    const orig = adapter.resume.bind(adapter);
    adapter.resume = async (...a: Parameters<FakeAdapter["resume"]>) => {
      const d = (await orig(...a)) as import("./fakeAdapter").FakeDriver;
      d.runningElsewhere = true;
      d.sink.state({ status: "running", turnSettings: { permissionMode: "full-access", looser: true } });
      return d;
    };
    await expect(live.send("claude:s1", "write it")).rejects.toThrow("still working on a turn started elsewhere");
    const s = await core.open("claude:s1");
    expect(adapter.drivers[0]!.sent).toEqual([]);
    expect(s.state).toMatchObject({ mode: "live", status: "running", turnSettings: { permissionMode: "full-access", looser: true } });
  });

  test("the turn's note stays while its subagents still run on its settings, and goes when the last ends", async () => {
    const { adapter, core, live, prefs } = setup({ settingsApply: "nextTurn" });
    adapter.addStored("s1", []);
    adapter.script = () => [toolCall("m", "toolu_A", "Agent"), subagent("child-1", "toolu_A"), (sink) => sink.state({ turnSettings: { permissionMode: "full-access" } }), idle];
    await live.send("claude:s1", "go");
    const s = await core.open("claude:s1");
    const d = adapter.drivers[0]!;
    // The main turn ended while its subagent runs (the driver is busy): the note stays.
    d.isBusy = true;
    s.setState({ turnSettings: { permissionMode: "full-access" } });
    d.sink.state({ status: "running" });
    d.sink.state({ status: "idle" });
    expect(s.state.turnSettings).toEqual({ permissionMode: "full-access" });
    // Still marked running (a restart must find the subagent again).
    expect(prefs.get("claude:s1").running).toBe(true);
    d.isBusy = false;
    d.children.get("child-1")!.ended!();
    expect(s.state.turnSettings).toBeUndefined();
    expect(prefs.get("claude:s1").running).toBeUndefined();
  });

  test("a change made while a send is still starting the turn isn't noted against a turn that doesn't run yet", async () => {
    const { adapter, core, live } = setup({ settingsApply: "nextTurn" });
    adapter.addStored("s1", []);
    let open!: () => void;
    adapter.startGate = new Promise<void>((r) => (open = r));
    const sending = live.send("claude:s1", "go");
    await Bun.sleep(5);
    const setting = live.setPermissionMode("claude:s1", "plan");
    await Bun.sleep(5);
    const s = await core.open("claude:s1");
    expect(s.state.permissionMode).toBe("plan");
    expect(s.state.turnSettings).toBeUndefined();
    open();
    await sending;
    await setting;
  });

  test("while a handoff TUI is being started, settings are refused too", async () => {
    const { adapter, core, live } = setup({ terminal: "handoff" });
    adapter.addStored("s1", []);
    live.terminal = { blocked: () => "Handing over to the terminal…" } as any;
    const s = await core.open("claude:s1");
    await expect(live.setPermissionMode("claude:s1", "plan")).rejects.toThrow("open in the terminal");
    expect(s.state.permissionMode).toBeUndefined();
  });

  test("policy steps see the mode the running turn has, not the one for the next turn", async () => {
    const adapter = new FakeAdapter();
    adapter.capabilities = { ...FAKE_CAPS, persistent: true, settingsApply: "nextTurn" };
    const bus = new EventBus<CoreEvents>();
    const prefsFile = join(mkdtempSync(join(tmpdir(), "tether-caps-")), "runner.json");
    saveConfig({ runnerId: "test" }, prefsFile);
    const core = new SessionCore({ adapters: [adapter], bus, send: () => true, epoch: "e1", prefs: new Prefs(prefsFile, 0), evictMs: 50, log: () => {} });
    const seen: (string | undefined)[] = [];
    const live = new LiveControl(core, new RequestBroker([(_r, ctx) => (seen.push(ctx.permissionMode), { verdict: "allow", source: "rule" })]), {});
    cleanups.push(() => core.stop());
    adapter.addStored("s1", []);
    adapter.script = () => [(sink) => sink.state({ permissionMode: "read-only", turnSettings: { permissionMode: "full-access" } }), async (sink) => void (await sink.request({ kind: "approval", tool: "bash", input: {} })), idle];
    await live.send("claude:s1", "go");
    expect(seen).toEqual(["full-access"]);
  });
});

test("a runner stop while a subagent outlives its turn keeps the session marked running (to be rejoined)", async () => {
  const { adapter, live, prefs } = setup({ persistent: true, settingsApply: "nextTurn" });
  adapter.addStored("s1", []);
  adapter.script = () => [toolCall("m", "toolu_A", "Agent"), subagent("child-1", "toolu_A"), (_s, d) => void (d.isBusy = true), idle];
  await live.send("claude:s1", "go");
  expect(prefs.get("claude:s1").running).toBe(true);
  await live.closeAll();
  expect(prefs.get("claude:s1").running).toBe(true);
});

describe("commands (capabilities.commands)", () => {
  const texts = (live: LiveControl, id: string) => live["core"].sessions.get(id)!.transcript!.messages.map((m) => (m.parts[0] as any)?.text);
  function commands(caps: Partial<HarnessCapabilities> = { commands: true }) {
    const c = setup(caps);
    c.adapter.addStored("s1", []);
    c.adapter.commandRoute = (name, args) => (name === "config" ? { terminal: true } : name === "model" ? { setting: "model", ...(args ? { value: args } : {}) } : undefined);
    c.adapter.listCommands = async () => [{ name: "compact", description: "Compact" }];
    return c;
  }

  test("the list comes from the harness; a harness without the capability has none", async () => {
    // Tether's own that the harness's route makes Tether's (here /model) come first.
    expect((await commands().live.commands.list("claude:s1")).map((c) => c.name)).toEqual(["model", "compact"]);
    expect(await commands({}).live.commands.list("claude:s1")).toEqual([]);
  });

  test("what needs the terminal says so in a line, and nothing reaches the harness", async () => {
    const { adapter, live } = commands();
    await live.send("claude:s1", "/config theme=dark");
    expect(adapter.drivers[0]?.sent ?? []).toEqual([]);
    expect(texts(live, "claude:s1")).toEqual(["/config theme=dark", "/config needs the terminal."]);
  });

  test("a model that isn't offered says so; the box's text isn't sent", async () => {
    const { adapter, live } = commands();
    await live.send("claude:s1", "/model nosuch");
    expect(adapter.drivers[0]?.sent ?? []).toEqual([]);
    expect(texts(live, "claude:s1")).toEqual(["/model nosuch", "No model nosuch."]);
  });

  test("anything else goes to the harness as typed, paths and unknown words too", async () => {
    const { adapter, live } = commands();
    adapter.script = () => [idle];
    for (const t of ["/compact", "/nosuch x", "/tmp/a.txt"]) {
      await live.send("claude:s1", t);
      await Bun.sleep(5);
    }
    expect(adapter.drivers[0]!.sent).toEqual(["/compact", "/nosuch x", "/tmp/a.txt"]);
  });

  test("without the capability a typed command is only text", async () => {
    const { adapter, live } = commands({});
    adapter.script = () => [idle];
    await live.send("claude:s1", "/config");
    expect(adapter.drivers[0]!.sent).toEqual(["/config"]);
  });

  test("a command during a turn waits in the queue instead of steering, then runs", async () => {
    const { adapter, live } = commands({ commands: true, canSteer: true });
    (FakeDriver.prototype as any).isCommand = async (t: string) => t === "/compact";
    const h = held();
    adapter.script = (t) => (t === "start" ? [h.step, idle] : [idle]);
    void live.send("claude:s1", "start");
    await Bun.sleep(5);
    await live.steer("claude:s1", "/compact");
    await live.steer("claude:s1", "/config");
    await live.steer("claude:s1", "plain words");
    const d = adapter.drivers[0]!;
    expect(d.steered).toEqual(["plain words"]);
    expect(live["core"].sessions.get("claude:s1")!.state.queue?.map((q) => q.text)).toEqual(["/compact", "/config"]);
    h.release();
    await until(() => (live["core"].sessions.get("claude:s1")!.state.queue ?? []).length === 0 && texts(live, "claude:s1").includes("/config needs the terminal."));
    delete (FakeDriver.prototype as any).isCommand;
    expect(d.sent).toEqual(["start", "/compact"]);
    expect(live["core"].sessions.get("claude:s1")!.state.queue ?? []).toEqual([]);
    expect(texts(live, "claude:s1")).toContain("/config needs the terminal.");
  });
});

describe("Tether's own commands: /mode, /plan, /clear (SPEC §9 Commands)", () => {
  const texts = (live: LiveControl, id: string) => live["core"].sessions.get(id)!.transcript!.messages.map((m) => (m.parts[0] as any)?.text);
  const MODES = [{ id: "default", label: "Ask first" }, { id: "acceptEdits", label: "Accept edits" }, { id: "plan", label: "Plan" }];
  function routed(modes = MODES) {
    const c = setup({ commands: true, canSteer: true });
    const folder = mkdtempSync(join(tmpdir(), "tether-cmd-"));
    c.adapter.addStored("s1", [], { projectPath: folder });
    c.adapter.commandRoute = (name, args) => tetherRoute(name, args, { mode: ["permissions"], plan: true, fresh: ["reset"] });
    c.adapter.listModels = async () => ({ models: [{ id: "default", label: "Default" }, { id: "haiku", label: "Haiku" }], efforts: [{ id: "low", label: "Low" }], permissionModes: modes });
    return { ...c, folder };
  }

  test("bare /mode says the mode; a mode by its name or id sets it; an unknown one lists the choices", async () => {
    const { adapter, live, core } = routed();
    await live.setPermissionMode("claude:s1", "default");
    await live.send("claude:s1", "/mode");
    await live.send("claude:s1", "/mode accept edits");
    expect((await core.open("claude:s1")).state.permissionMode).toBe("acceptEdits");
    await live.send("claude:s1", "/permissions");
    await live.send("claude:s1", "/mode default");
    await live.send("claude:s1", "/mode yolo");
    expect((await core.open("claude:s1")).state.permissionMode).toBe("default");
    expect(adapter.drivers.flatMap((d) => d.sent)).toEqual([]);
    expect(texts(live, "claude:s1")).toEqual([
      "/mode", "Mode: Ask first",
      "/mode accept edits", "Mode: Accept edits",
      "/permissions", "Mode: Accept edits",
      "/mode default", "Mode: Ask first",
      "/mode yolo", "No mode yolo. The modes: Ask first, Accept edits, Plan.",
    ]);
  });

  test("/plan turns Plan mode on; again, it says so; nothing reaches the harness", async () => {
    const { adapter, live, core } = routed();
    await live.setPermissionMode("claude:s1", "default");
    await live.send("claude:s1", "/plan");
    expect((await core.open("claude:s1")).state.permissionMode).toBe("plan");
    await live.send("claude:s1", "/plan");
    expect(adapter.drivers.flatMap((d) => d.sent)).toEqual([]);
    expect(texts(live, "claude:s1")).toEqual(["/plan", "Mode: Plan", "/plan", "Already in Plan mode."]);
  });

  test("/plan <text> turns Plan mode on, then sends the text in Plan mode", async () => {
    const { adapter, live, core } = routed();
    adapter.script = () => [idle];
    await live.setPermissionMode("claude:s1", "acceptEdits");
    await live.send("claude:s1", "/plan say hi");
    await Bun.sleep(5);
    const d = adapter.drivers.at(-1)!;
    expect(d.sent).toEqual(["say hi"]);
    expect((await core.open("claude:s1")).state.permissionMode).toBe("plan");
    expect(texts(live, "claude:s1").slice(0, 2)).toEqual(["/plan say hi", "Mode: Plan"]);
    // Already in Plan: only the text goes.
    await live.send("claude:s1", "/plan and bye");
    await Bun.sleep(5);
    expect(d.sent).toEqual(["say hi", "and bye"]);
  });

  test("a harness with no Plan mode says so, and the text after /plan isn't sent", async () => {
    const { adapter, live } = routed(MODES.filter((m) => m.id !== "plan"));
    await live.send("claude:s1", "/plan say hi");
    expect(adapter.drivers.flatMap((d) => d.sent)).toEqual([]);
    expect(texts(live, "claude:s1")).toEqual(["/plan say hi", "There's no Plan mode here."]);
  });

  test("/plan typed while a turn runs waits for it (it isn't steered in as text), then runs", async () => {
    const { adapter, live, core } = routed();
    const h = held();
    adapter.script = (t) => (t === "start" ? [h.step, idle] : [idle]);
    void live.send("claude:s1", "start");
    await Bun.sleep(5);
    await live.steer("claude:s1", "/plan look first");
    const d = adapter.drivers[0]!;
    expect(d.steered).toEqual([]);
    h.release();
    await until(() => d.sent.length === 2);
    expect(d.sent).toEqual(["start", "look first"]);
    expect((await core.open("claude:s1")).state.permissionMode).toBe("plan");
  });

  test("/clear starts a new session in the same folder with the same settings; the old one stays and points at it", async () => {
    const { adapter, live, core, folder } = routed();
    await live.setModel("claude:s1", "haiku");
    await live.setEffort("claude:s1", "low");
    await live.setPermissionMode("claude:s1", "plan");
    const before = adapter.drivers.flatMap((d) => d.sent);
    await live.send("claude:s1", "/clear Next part");
    const old = await core.open("claude:s1");
    const fresh = old.state.continuedIn!;
    expect(fresh).toBeTruthy();
    expect(fresh).not.toBe("claude:s1");
    const n = await core.open(fresh);
    expect(n.summary.projectPath).toBe(folder);
    expect(n.summary.harness).toBe("claude");
    expect(n.summary.title).toBe("Next part");
    expect({ model: n.state.model, effort: n.state.effort, permissionMode: n.state.permissionMode }).toEqual({ model: "haiku", effort: "low", permissionMode: "plan" });
    expect(adapter.drivers.flatMap((d) => d.sent)).toEqual(before);
    const notice = old.transcript!.messages.at(-1)!;
    expect(notice.link).toEqual({ sessionId: fresh, label: "Open it" });
    expect(texts(live, "claude:s1")).toEqual(["/clear Next part", "Started a new session with the same settings."]);
    expect(old.summary.archived).toBeFalsy();
    // /new and the harness's own other names do the same.
    await live.send("claude:s1", "/reset");
    expect(old.state.continuedIn).not.toBe(fresh);
  });

  test("while only background work runs, Tether's commands are answered, sent or queued, and never steered to the harness as text", async () => {
    const { adapter, live, core } = routed();
    await live.setPermissionMode("claude:s1", "default");
    // The main agent's turn is over; a background subagent keeps the session running.
    adapter.script = (t) => (t === "start" ? [] : [idle]);
    await live.send("claude:s1", "start");
    const d = adapter.drivers[0]!;
    d.freeBeside = true;
    const s = await core.open("claude:s1");
    await until(() => !s.sending && s.state.status === "running");
    await live.send("claude:s1", "/plan");
    expect(s.state.permissionMode).toBe("plan");
    expect(s.state.status).toBe("running");
    // Queued: /clear, then /mode; the queue moves on after each though no turn ends.
    await live.queue.add("claude:s1", "/clear Later", []);
    await live.queue.add("claude:s1", "/mode default", []);
    d.sink.mainFree?.();
    await until(() => !!s.state.continuedIn && s.state.permissionMode === "default" && s.state.queue.length === 0);
    expect(d.steered).toEqual([]);
    expect(d.sent).toEqual(["start"]);
    expect(s.state.status).toBe("running");
    // No page sent the queued /clear: no view follows it, the notice's link is there.
    expect(s.state.continuedBy).toBe("");
    expect(texts(live, "claude:s1")).toEqual(expect.arrayContaining(["/plan", "Mode: Plan", "/clear Later", "Started a new session with the same settings.", "/mode default", "Mode: Ask first"]));
    d.freeBeside = false;
  });

  test("/clear names the page that sent it (continuedBy): only that page follows; a TUI's continuedIn clears it", async () => {
    const { live, core } = routed();
    await live.send("claude:s1", "/clear", [], { clientId: "page-1" });
    const s = await core.open("claude:s1");
    expect(s.state.continuedIn).toBeTruthy();
    expect(s.state.continuedBy).toBe("page-1");
    s.setState({ continuedIn: "claude:elsewhere" });
    expect(s.state.continuedBy).toBeUndefined();
  });

  test("/clear in a worktree joins it as one more user; its name (the first line) is kept in prefs", async () => {
    const { live, core, prefs, folder } = routed();
    prefs.set("claude:s1", { projectPath: folder, worktree: { path: folder, branch: "feat/x", repo: "/repo" } });
    await live.send("claude:s1", "/new Part two\nmore notes");
    const fresh = (await core.open("claude:s1")).state.continuedIn!;
    expect(prefs.get(fresh).worktree).toEqual({ path: folder, branch: "feat/x", repo: "/repo", joined: true });
    expect(prefs.get(fresh).title).toBe("Part two");
    expect((await core.open(fresh)).summary.title).toBe("Part two");
  });

  test("/clear starts on the source and model waiting for the next send", async () => {
    const { live, core, prefs } = routed();
    await live.setModel("claude:s1", "haiku");
    prefs.set("claude:s1", { nextSource: "anthropic", nextModel: "default" });
    await live.send("claude:s1", "/clear");
    const fresh = (await core.open("claude:s1")).state.continuedIn!;
    expect(prefs.get(fresh).source).toBe("anthropic");
    prefs.set("claude:s1", { nextSource: "anthropic", nextModel: "haiku" });
    await live.send("claude:s1", "/clear");
    const again = (await core.open("claude:s1")).state.continuedIn!;
    expect((await core.open(again)).state.model).toBe("haiku");
  });

  test("a side chat can't /clear", async () => {
    const { live, prefs, core } = routed();
    prefs.set("claude:s1", { sideOf: "claude:main" });
    await expect(live.send("claude:s1", "/clear")).rejects.toThrow("not / commands");
    await expect(live.freshSession(await core.open("claude:s1"))).rejects.toThrow("A side chat can't start a new session");
  });
});

describe("each harness's own routes, through the core (SPEC §9 Commands)", () => {
  const ROUTES: Record<HarnessId, (name: string, args: string) => CommandRoute | undefined> = { claude: claudeCommandRoute, codex: codexCommandRoute, antigravity: agyCommandRoute, opencode: opencodeCommandRoute };
  const MODES = [{ id: "default", label: "Ask first" }, { id: "acceptEdits", label: "Accept edits" }, { id: "plan", label: "Plan" }];
  const texts = (live: LiveControl, id: string) => live["core"].sessions.get(id)!.transcript!.messages.map((m) => (m.parts[0] as any)?.text);
  /** A fake harness under `harness`'s id with its real route; canSteer as that harness has it. */
  function harness(h: HarnessId, canSteer = h !== "antigravity") {
    const c = setup({ commands: true, canSteer }, { harness: h });
    const folder = mkdtempSync(join(tmpdir(), "tether-cmd-"));
    c.adapter.addStored("s1", [], { projectPath: folder });
    c.adapter.commandRoute = ROUTES[h];
    c.adapter.listModels = async () => ({ models: [{ id: "default", label: "Default" }, { id: "small", label: "Small" }], efforts: [{ id: "low", label: "Low" }], permissionModes: MODES });
    return { ...c, folder, id: `${h}:s1` };
  }

  /** `cmd` typed while a turn runs: it waits in the queue (never steered, never sent), then Tether answers it. */
  async function midTurn(h: HarnessId, cmd: string, answer: string) {
    const { adapter, live, core, id } = harness(h);
    const hold = held();
    adapter.script = (t) => (t === "start" ? [hold.step, idle] : [idle]);
    void live.send(id, "start");
    await Bun.sleep(5);
    await live.steer(id, cmd);
    const d = adapter.drivers[0]!;
    expect(d.steered).toEqual([]);
    expect((await core.open(id)).state.queue?.map((q) => q.text)).toEqual([cmd]);
    hold.release();
    await until(() => texts(live, id).at(-1) === answer);
    expect(d.sent).toEqual(["start"]);
    expect((await core.open(id)).state.queue ?? []).toEqual([]);
    expect(texts(live, id).slice(-2)).toEqual([cmd, answer]);
  }

  test("Codex /init typed mid-turn waits for the turn, then needs the terminal; it never reaches the model", () => midTurn("codex", "/init", "/init needs the terminal."));
  test("OpenCode /themes typed mid-turn waits, then is answered; it never goes as prompt text", () => midTurn("opencode", "/themes", "/themes needs the terminal."));
  test("Antigravity (which can't steer) /theme typed mid-turn waits in the queue instead of being refused, then is answered", () => midTurn("antigravity", "/theme", "/theme needs the terminal."));

  test("Antigravity: its own advertised /plan (a workflow) typed mid-turn waits for the turn, then goes to agy", async () => {
    const { adapter, live, core, id } = harness("antigravity");
    (FakeDriver.prototype as any).isCommand = async (t: string) => t.startsWith("/plan");
    try {
      const hold = held();
      adapter.script = (t) => (t === "start" ? [hold.step, idle] : [idle]);
      void live.send(id, "start");
      await Bun.sleep(5);
      await live.steer(id, "/plan the refactor");
      expect((await core.open(id)).state.queue?.map((q) => q.text)).toEqual(["/plan the refactor"]);
      hold.release();
      const d = adapter.drivers[0]!;
      await until(() => d.sent.length === 2);
      expect(d.sent).toEqual(["start", "/plan the refactor"]);
    } finally {
      delete (FakeDriver.prototype as any).isCommand;
    }
  });

  test("a TUI-only name the harness itself lists goes to it, not \"needs the terminal\"", async () => {
    const { adapter, live, id } = harness("opencode");
    adapter.listCommands = async () => [{ name: "status", description: "my own status command" }, { name: "debug", description: "a skill" }];
    adapter.script = () => [idle];
    await live.send(id, "/timeline");
    expect(texts(live, id).at(-1)).toBe("/timeline needs the terminal.");
    await live.commands.list(id);
    await live.send(id, "/debug now");
    await until(() => (adapter.drivers[0]?.sent ?? []).length === 1);
    expect(adapter.drivers[0]!.sent).toEqual(["/debug now"]);
  });

  test("the menu's Tether rows carry the harness's own names for them", async () => {
    const oc = harness("opencode");
    oc.adapter.listCommands = async () => [];
    const rows = await oc.live.commands.list(oc.id);
    expect(rows.find((c) => c.name === "model")?.aliases).toEqual(["models", "mo"]);
    expect(rows.find((c) => c.name === "effort")?.aliases).toEqual(["variants"]);
    expect(rows.find((c) => c.name === "mode")?.aliases).toEqual(["agents"]);
    const cl = harness("claude");
    cl.adapter.listCommands = async () => [];
    const crow = await cl.live.commands.list(cl.id);
    expect(crow.find((c) => c.name === "mode")?.aliases).toEqual(["permissions"]);
    expect(crow.find((c) => c.name === "clear")?.aliases).toEqual(["reset"]);
  });

  test("Antigravity: plain words mid-turn are still refused (it can't steer)", async () => {
    const { adapter, live, id } = harness("antigravity");
    const hold = held();
    adapter.script = (t) => (t === "start" ? [hold.step, idle] : [idle]);
    void live.send(id, "start");
    await Bun.sleep(5);
    await expect(live.steer(id, "plain words")).rejects.toThrow("can't take a message while it works");
    hold.release();
  });

  for (const h of ["claude", "codex", "antigravity", "opencode"] as HarnessId[])
    test(`${h}: /clear and /new keep the harness, folder, source, model, effort and mode`, async () => {
      const { adapter, live, core, prefs, folder, id } = harness(h);
      prefs.set(id, { source: "anthropic" });
      await live.setModel(id, "small");
      await live.setEffort(id, "low");
      await live.setPermissionMode(id, "acceptEdits");
      for (const cmd of ["/clear", "/new Second"]) {
        await live.send(id, cmd);
        const fresh = (await core.open(id)).state.continuedIn!;
        expect(fresh.startsWith(`${h}:`)).toBe(true);
        const n = await core.open(fresh);
        expect(n.summary.harness).toBe(h);
        expect(n.summary.projectPath).toBe(folder);
        expect(live.sourceOf(n)).toBe("anthropic");
        expect({ model: n.state.model, effort: n.state.effort, permissionMode: n.state.permissionMode }).toEqual({ model: "small", effort: "low", permissionMode: "acceptEdits" });
      }
      expect(adapter.drivers.flatMap((d) => d.sent)).toEqual([]);
    });
});

describe("Tether's equivalents of the harnesses' commands (SPEC §9 Commands)", () => {
  const MODES = [{ id: "default", label: "Ask first" }, { id: "plan", label: "Plan" }];
  const last = (live: LiveControl, id: string) => live["core"].sessions.get(id)!.transcript!.messages.at(-1)!;
  const texts = (live: LiveControl, id: string) => live["core"].sessions.get(id)!.transcript!.messages.map((m) => (m.parts[0] as any)?.text);
  function routed(h: HarnessId = "claude") {
    const c = setup({ commands: true, canSteer: true }, { harness: h });
    const folder = mkdtempSync(join(tmpdir(), "tether-eq-"));
    c.adapter.addStored("s1", [], { projectPath: folder, title: "Fixing the parser" });
    c.adapter.commandRoute = { claude: claudeCommandRoute, codex: codexCommandRoute, antigravity: agyCommandRoute, opencode: opencodeCommandRoute }[h];
    c.adapter.listModels = async () => ({ models: [{ id: "default", label: "Default" }, { id: "haiku", label: "Haiku" }], efforts: [{ id: "low", label: "Low" }], permissionModes: MODES });
    return { ...c, folder, id: `${h}:s1` };
  }

  test("/status: harness and version, model, effort, mode, source, folder, context; nothing reaches the harness", async () => {
    const { adapter, live, core, folder, id } = routed();
    live.harnessVersion = async () => "2.1.348";
    await live.setModel(id, "haiku");
    await live.setEffort(id, "low");
    await live.setPermissionMode(id, "plan");
    adapter.script = () => [idle];
    await live.send(id, "hi");
    await Bun.sleep(5);
    (await core.open(id)).setState({ context: { used: 23_400, total: 1_000_000 } });
    await live.send(id, "/status");
    const text = (last(live, id).parts[0] as any).text as string;
    expect(text).toContain("Harness: Claude Code 2.1.348");
    expect(text).toContain("Model: Haiku");
    expect(text).toContain("Effort: Low");
    expect(text).toContain("Mode: Plan");
    expect(text).toContain("Source: Claude plan");
    expect(text).toContain(`Folder: \`${folder}\``);
    expect(text).toContain("Context: 23k of 1M tokens (2%)");
    expect(adapter.drivers.flatMap((d) => d.sent)).toEqual(["hi"]);
  });

  test("/diff, /rewind, /usage, /resume, /export, /login, /btw: a notice with the page's action, done by the page that sent it", async () => {
    const { adapter, live, id } = routed();
    const cases: [string, object][] = [
      ["/diff", { kind: "diff" }],
      ["/rewind", { kind: "diff", scope: "turn" }],
      ["/usage", { kind: "usage" }],
      ["/cost", { kind: "usage" }],
      ["/resume auth bug", { kind: "sessions", query: "auth bug" }],
      ["/resume", { kind: "sessions" }],
      ["/export", { kind: "export" }],
      ["/login", { kind: "login" }],
      ["/logout", { kind: "login" }],
      ["/btw why?", { kind: "side", question: "why?" }],
    ];
    for (const [t, action] of cases) {
      await live.send(id, t, [], { clientId: `c-${t}` });
      expect(last(live, id)).toMatchObject({ role: "notice", action, actionFor: `c-${t}` });
    }
    // Without a page's send (an agent's queue, another device's Run), no one does it at once.
    await live.send(id, "/diff");
    expect(last(live, id).actionFor).toBeUndefined();
    expect(adapter.drivers.flatMap((d) => d.sent)).toEqual([]);
  });

  test("/copy: the reply that ends the last finished turn (Copy's parts); /copy 2 the one before; none says so", async () => {
    const { adapter, live, id } = routed();
    await live.send(id, "/copy");
    expect(last(live, id)).toMatchObject({ level: "warning", parts: [{ text: "No finished reply to copy yet." }] });
    adapter.script = (t) => [say(`a-${t}`, `answer to ${t}`), idle];
    await live.send(id, "one");
    await Bun.sleep(5);
    await live.send(id, "two");
    await Bun.sleep(5);
    await live.send(id, "/copy", [], { clientId: "c1" });
    expect(last(live, id)).toMatchObject({ action: { kind: "copy", msgId: "a-two", parts: [0] }, actionFor: "c1", parts: [{ text: "Copying the last reply." }] });
    await live.send(id, "/copy 2");
    expect(last(live, id).action).toEqual({ kind: "copy", msgId: "a-one", parts: [0] });
    await live.send(id, "/copy 9");
    expect(last(live, id)).toMatchObject({ level: "warning", parts: [{ text: "There aren't 9 finished replies to copy." }] });
    expect(adapter.drivers.flatMap((d) => d.sent)).toEqual(["one", "two"]);
  });

  test("/fork and /branch: the fork module's whole-session fork, linked and opened by the page", async () => {
    const { live, core, id } = routed();
    const forked: string[] = [];
    // The fork module forks finished turns only: the session must still show idle when it asks.
    live.forker = async (from) => (forked.push(`${from} ${(await core.open(from)).state.status}`), "claude:f1");
    await live.send(id, "/fork", [], { clientId: "c1" });
    expect(forked).toEqual([`${id} idle`]);
    expect(last(live, id)).toMatchObject({ parts: [{ text: "Forked into a new session." }], link: { sessionId: "claude:f1", label: "Open it" }, action: { kind: "open" }, actionFor: "c1" });
    live.forker = async () => {
      throw new Error("Nothing to fork yet.");
    };
    await live.send(id, "/branch");
    expect(last(live, id)).toMatchObject({ level: "error", parts: [{ text: "Nothing to fork yet." }] });
  });

  test("a command Tether answers is no turn: none starts (Diff's Turn scope counts none), and the queue behind it moves on", async () => {
    const { adapter, live, core, id } = routed();
    let turns = 0;
    core.o.bus.on("turnStarted", () => void turns++);
    for (const t of ["/status", "/diff", "/mode", "/copy"]) await live.send(id, t);
    expect(turns).toBe(0);
    // Queued behind a turn: each answered in its turn, then the plain message goes.
    const h = held();
    adapter.script = (t) => (t === "start" ? [h.step, idle] : [idle]);
    void live.send(id, "start");
    await Bun.sleep(5);
    await live.queue.add(id, "/mode", []);
    await live.queue.add(id, "/fork", []);
    await live.queue.add(id, "after", []);
    live.forker = async () => "claude:f9";
    h.release();
    await Bun.sleep(600);
    expect(adapter.drivers[0]!.sent).toEqual(["start", "after"]);
    expect((await core.open(id)).state.queue ?? []).toEqual([]);
  });

  test("Codex /pwd says the folder", async () => {
    const { live, id, folder } = routed("codex");
    await live.send(id, "/pwd");
    expect(texts(live, id)).toEqual(["/pwd", `Folder: ${folder}`]);
  });

  test("while a turn runs, /diff /copy /status are answered at once: the turn goes on, nothing is steered or queued", async () => {
    const { adapter, live, core, id } = routed();
    const h = held();
    adapter.script = (t) => (t === "start" ? [h.step, idle] : [idle]);
    void live.send(id, "start");
    await Bun.sleep(5);
    await live.steer(id, "/diff", [], { clientId: "c1" });
    await live.steer(id, "/status");
    const s = await core.open(id);
    expect(s.state.status).toBe("running");
    expect(s.state.queue ?? []).toEqual([]);
    expect(adapter.drivers[0]!.steered).toEqual([]);
    expect(s.transcript!.messages.find((m) => m.action?.kind === "diff")?.actionFor).toBe("c1");
    // Your typed command shows as yours, tagged so the page's copy gives way.
    expect(s.transcript!.messages.find((m) => (m.parts[0] as any)?.text === "/diff")?.clientId).toBe("c1");
    // One that changes the session still waits for the turn.
    await live.steer(id, "/fork");
    expect(s.state.queue?.map((q) => q.text)).toEqual(["/fork"]);
    h.release();
    await Bun.sleep(400);
    expect(adapter.drivers[0]!.sent).toEqual(["start"]);
  });

  test("/ultrareview is asked about first: Run sends it as typed, once; Cancel sends nothing", async () => {
    const { adapter, live, core, id } = routed();
    adapter.script = () => [idle];
    await live.send(id, "/ultrareview 123", [], { clientId: "c1" });
    const ask = last(live, id);
    expect(ask.action).toEqual({ kind: "confirm", text: "/ultrareview 123" });
    expect((ask.parts[0] as any).text).toContain("$5–25");
    // A question isn't done for you: no page runs it at once.
    expect(ask.actionFor).toBeUndefined();
    expect(adapter.drivers.flatMap((d) => d.sent)).toEqual([]);
    await live.answerCommand(id, ask.id, true);
    await Bun.sleep(5);
    expect(adapter.drivers.flatMap((d) => d.sent)).toEqual(["/ultrareview 123"]);
    expect((await core.open(id)).transcript!.get(ask.id)!.action).toEqual({ kind: "confirm", text: "/ultrareview 123", answer: "run" });
    await expect(live.answerCommand(id, ask.id, true)).rejects.toThrow("It already ran.");
    await live.send(id, "/usage-credits");
    const ask2 = last(live, id);
    await live.answerCommand(id, ask2.id, false);
    expect((await core.open(id)).transcript!.get(ask2.id)!.action).toMatchObject({ answer: "cancel" });
    await expect(live.answerCommand(id, ask2.id, true)).rejects.toThrow("It was cancelled.");
    expect(adapter.drivers.flatMap((d) => d.sent)).toEqual(["/ultrareview 123"]);
    await expect(live.answerCommand(id, "nope", true)).rejects.toThrow("isn't in this session");
  });

  test("Run while a turn runs: it waits in the queue and goes as confirmed (not asked again)", async () => {
    const { adapter, live, core, id } = routed();
    const h = held();
    adapter.script = (t) => (t === "start" ? [h.step, idle] : [idle]);
    void live.send(id, "start");
    await Bun.sleep(5);
    // Asked mid-turn (a question is answered at once), Run while that turn still runs.
    await live.steer(id, "/ultrareview");
    const ask = last(live, id);
    expect(ask.action?.kind).toBe("confirm");
    await live.answerCommand(id, ask.id, true);
    expect((await core.open(id)).state.queue?.map((q) => [q.text, q.confirmed])).toEqual([["/ultrareview", true]]);
    h.release();
    await Bun.sleep(400);
    expect(adapter.drivers[0]!.sent).toEqual(["start", "/ultrareview"]);
  });

  test("Run keeps the question's answer wherever the send waits: in the terminal, held by a module, paused", async () => {
    const cases: [string, (live: LiveControl, core: SessionCore, id: string) => Promise<void>][] = [
      ["terminal", async (_live, core, id) => void (await core.open(id)).setState({ mode: "terminal" })],
      ["held", async (live, _core, id) => void live["holds"].set(id, "Restoring files.")],
      ["paused", async (_live, core) => core.o.prefs.setPaused("stopped")],
    ];
    for (const [why, hold] of cases) {
      const { adapter, live, core, id } = routed();
      adapter.script = () => [idle];
      await live.send(id, "/ultrareview", [], { clientId: "c1" });
      const ask = last(live, id);
      await hold(live, core, id);
      await live.answerCommand(id, ask.id, true, "c2");
      expect([why, (await core.open(id)).state.queue?.map((q) => [q.text, q.confirmed, q.clientId])]).toEqual([why, [["/ultrareview", true, "c2"]]]);
      expect(adapter.drivers.flatMap((d) => d.sent)).toEqual([]);
      core.o.prefs.setPaused(undefined);
    }
  });

  test("two Runs at once: it runs once, the other is told", async () => {
    const { adapter, live, id } = routed();
    adapter.script = () => [idle];
    await live.send(id, "/ultrareview");
    const ask = last(live, id);
    const out = await Promise.allSettled([live.answerCommand(id, ask.id, true), live.answerCommand(id, ask.id, true)]);
    expect(out.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(String((out.find((r) => r.status === "rejected") as PromiseRejectedResult).reason)).toContain("It already ran.");
    await Bun.sleep(10);
    expect(adapter.drivers.flatMap((d) => d.sent)).toEqual(["/ultrareview"]);
  });

  test("a question goes out of date: after a turn of yours, or after a while, Run is refused (cancelled) and nothing runs", async () => {
    const { adapter, live, core, id } = routed();
    adapter.script = () => [idle];
    await live.send(id, "/ultrareview");
    const ask = last(live, id);
    await live.send(id, "something else");
    await Bun.sleep(5);
    await expect(live.answerCommand(id, ask.id, true)).rejects.toThrow("out of date. Type /ultrareview again");
    expect((await core.open(id)).transcript!.get(ask.id)!.action).toMatchObject({ answer: "cancel" });
    await live.send(id, "/usage-credits");
    const ask2 = last(live, id);
    (await core.open(id)).transcript!.get(ask2.id)!.ts = Date.now() - CONFIRM_TTL_MS - 1;
    await expect(live.answerCommand(id, ask2.id, true)).rejects.toThrow("out of date");
    expect(adapter.drivers.flatMap((d) => d.sent)).toEqual(["something else"]);
  });

  test("Run said where it no longer stands (the session went on on a harness that doesn't ask): not sent, said so", async () => {
    const { adapter, live, id } = routed("codex");
    adapter.script = () => [idle];
    await live.send(id, "/ultrareview 12", [], { confirmed: true });
    await Bun.sleep(5);
    expect(adapter.drivers.flatMap((d) => d.sent)).toEqual([]);
    expect(last(live, id)).toMatchObject({ level: "warning", parts: [{ text: "/ultrareview didn't run: the session changed since you said Run. Type it again if you still want it." }] });
  });

  test("attachments with a command Tether answers are refused (they'd be lost); /plan's message takes them", async () => {
    const { adapter, live, core, id } = routed();
    const ops = new OpRegistry();
    registerSessionOps(ops, core, live);
    adapter.script = () => [idle];
    const file = [{ id: "a1", name: "x.png", path: "/tmp/x.png", mime: "image/png", size: 1 }] as any;
    await expect(live.send(id, "/status", file)).rejects.toThrow("Tether answers /status itself, so it takes no attachments.");
    const h = held();
    adapter.script = (t) => (t === "start" ? [h.step, idle] : [idle]);
    void live.send(id, "start");
    await Bun.sleep(5);
    await expect(live.steer(id, "/diff", file)).rejects.toThrow("takes no attachments");
    await expect(ops.call("queue", { sessionId: id, text: "/copy", attachments: [{ path: "/tmp/x.png" }] as any })).rejects.toThrow("takes no attachments");
    // Scheduled for later (or queued while idle): refused too, before it waits.
    await expect(ops.call("queue", { sessionId: id, text: "/status", at: Date.now() + 60_000, attachments: [{ path: "/tmp/x.png" }] as any })).rejects.toThrow("takes no attachments");
    const s = await core.open(id);
    expect(s.transcript!.messages.filter((m) => m.tetherCommand)).toEqual([]);
    expect(s.state.queue ?? []).toEqual([]);
    h.release();
    await Bun.sleep(20);
    // Not a command Tether answers: goes as before.
    adapter.script = () => [idle];
    await live.send(id, "/plan look at this", file);
    await until(() => adapter.drivers.flatMap((d) => d.sent).some((t) => t.startsWith("look at this")));
  });

  test("a command answered while idle leaves no page's id behind: the next message isn't taken for that page's", async () => {
    const { live, core, id } = routed();
    await live.send(id, "/status", [], { clientId: "c1" });
    const s = await core.open(id);
    expect(s.clientId).toBeUndefined();
    s.apply({ type: "msg", msg: { id: "tui-1", role: "user", ts: Date.now(), parts: [{ type: "text", text: "typed in the terminal" }] } });
    expect(s.transcript!.get("tui-1")!.clientId).toBeUndefined();
    // The command itself is that page's (its copy gives way).
    expect(s.transcript!.messages.find((m) => m.tetherCommand)?.clientId).toBe("c1");
  });

  test("commands and their answers stay where they were when the page reloads, a later stored turn after them", async () => {
    const { adapter, live, core, id } = routed();
    const at = Date.now() - 60_000;
    const msg = (mid: string, role: "user" | "assistant", text: string, ts: number) => ({ id: mid, role, ts, parts: [{ type: "text" as const, text }] });
    adapter.write("s1", [msg("u1", "user", "one", at), msg("a1", "assistant", "answer one", at + 1)]);
    await live.send(id, "/ultrareview", [], { clientId: "c1" });
    await live.send(id, "/diff", [], { clientId: "c1" });
    // A turn the store has after them (the TUI's, or the next one's), then a reload: the runner let the session go meanwhile.
    adapter.write("s1", [msg("u1", "user", "one", at), msg("a1", "assistant", "answer one", at + 1), msg("u2", "user", "two", Date.now() + 1000), msg("a2", "assistant", "answer two", Date.now() + 1001)]);
    core.sessions.delete(id);
    const snap = await core.subscribe(id);
    const shown = snap.messages.map((m) => (m.parts[0] as any)?.text as string);
    expect(shown.map((t) => t.split(" ")[0])).toEqual(["one", "answer", "/ultrareview", "/ultrareview", "/diff", "Opening", "two", "answer"]);
    const q = snap.messages[3]!;
    expect(q.action?.kind).toBe("confirm");
    expect(snap.messages[5]!.action).toEqual({ kind: "diff" });
    // A browser's id isn't kept past the runner's memory.
    expect(snap.messages[2]!.clientId).toBeUndefined();
    // Still the question it was: Run answers it (out of date now, as a turn came after).
    await expect(live.answerCommand(id, q.id, true)).rejects.toThrow("out of date");
  });

  test("commands answered before the store has anything stay at the top, in order, on a reload", async () => {
    const { adapter, live, core, id } = routed();
    await live.send(id, "/status");
    await live.send(id, "/diff");
    adapter.write("s1", [{ id: "u1", role: "user", ts: Date.now() + 1000, parts: [{ type: "text", text: "one" }] }]);
    core.sessions.delete(id);
    const snap = await core.subscribe(id);
    expect(snap.messages.map((m) => ((m.parts[0] as any)?.text as string).split(/\s/)[0])).toEqual(["/status", "**Status**", "/diff", "Opening", "one"]);
  });

  test("a custom command or skill of the harness's with a Tether name is theirs: it goes to the harness, its menu row stays", async () => {
    const { adapter, live, id } = routed("opencode");
    adapter.script = () => [idle];
    adapter.listCommands = async () => [
      { name: "status", description: "Our deploy status", custom: true },
      { name: "diff", description: "A review skill", skill: true },
      { name: "init", description: "OpenCode's own" },
    ];
    const menu = await live.commands.list(id);
    expect(menu.filter((c) => c.name === "status" || c.name === "diff")).toEqual([
      { name: "status", description: "Our deploy status", custom: true },
      { name: "diff", description: "A review skill", skill: true },
    ]);
    // Tether's own where nothing of theirs has the name.
    expect(menu.find((c) => c.name === "export")).toMatchObject({ description: "Download the transcript as Markdown" });
    await live.send(id, "/status");
    await Bun.sleep(5);
    await live.send(id, "/diff main");
    await Bun.sleep(5);
    await live.send(id, "/export");
    expect(adapter.drivers.flatMap((d) => d.sent)).toEqual(["/status", "/diff main"]);
    expect(last(live, id).action).toEqual({ kind: "export" });
  });

  test("theirs from the live process's list too, before any menu was asked for", async () => {
    const { adapter, live, id } = routed("opencode");
    adapter.script = () => [idle];
    (FakeDriver.prototype as any).lists = (name: string) => (name === "copy" ? { name, description: "", custom: true } : name === "usage" ? { name, description: "" } : undefined);
    try {
      await live.send(id, "warm up");
      await Bun.sleep(5);
      await live.send(id, "/copy");
      await Bun.sleep(5);
      // The harness's own command of that name (not a custom one) doesn't take it from Tether.
      await live.send(id, "/usage");
    } finally {
      delete (FakeDriver.prototype as any).lists;
    }
    expect(adapter.drivers.flatMap((d) => d.sent)).toEqual(["warm up", "/copy"]);
    expect(last(live, id).action).toEqual({ kind: "usage" });
  });

  test("exportTranscript: another session's download, or one replaced by a newer /export, is refused", async () => {
    const { adapter, live, core, id } = routed();
    const ops = new OpRegistry();
    registerSessionOps(ops, core, live);
    adapter.addStored("s2", []);
    adapter.script = (t) => [say(`a-${t}`, `${"x".repeat(300_000)} ${t}`), idle];
    await live.send(id, "one");
    await Bun.sleep(5);
    const first = await ops.call("exportTranscript", { sessionId: id });
    expect(first.done).toBe(false);
    await expect(ops.call("exportTranscript", { sessionId: "claude:s2", exportId: first.exportId, offset: first.chunk.length })).rejects.toThrow("expired");
    const second = await ops.call("exportTranscript", { sessionId: id });
    await expect(ops.call("exportTranscript", { sessionId: id, exportId: first.exportId, offset: first.chunk.length })).rejects.toThrow("expired");
    const more = await ops.call("exportTranscript", { sessionId: id, exportId: second.exportId, offset: second.chunk.length });
    expect(more.done).toBe(true);
  });

  test("an agent (tether_send) can't run /ultrareview or /usage-credits: only the person can, through Run", async () => {
    const { adapter, live, id } = routed();
    adapter.script = () => [idle];
    for (const t of ["/ultrareview 123", "/usage-credits", "/extra-usage"]) await expect(live.send(id, t, [], { tether: true })).rejects.toThrow(/Only the person can run \/(ultrareview|usage-credits|extra-usage)/);
    expect(adapter.drivers.flatMap((d) => d.sent)).toEqual([]);
    // Nothing waits either, nor is a question left for anyone to Run.
    expect((live["core"].sessions.get(id)!.transcript?.messages ?? []).filter((m) => m.action?.kind === "confirm")).toEqual([]);
    // Its other commands still go as before.
    await live.send(id, "/compact", [], { tether: true });
    await until(() => adapter.drivers.flatMap((d) => d.sent).length === 1);
    expect(adapter.drivers.flatMap((d) => d.sent)).toEqual(["/compact"]);
  });

  test("a command queued from one page is acted on by that page when it goes (its clientId kept through the queue)", async () => {
    const { adapter, live, core, id } = routed();
    const ops = new OpRegistry();
    registerSessionOps(ops, core, live);
    live.forker = async () => "claude:f2";
    const h = held();
    adapter.script = (t) => (t === "start" ? [h.step, idle] : [idle]);
    void live.send(id, "start");
    await Bun.sleep(5);
    // Page A queues /fork (and steers /fork, which waits too); page B only views.
    await ops.call("queue", { sessionId: id, text: "/fork", clientId: "page-a" });
    await live.steer(id, "/branch", [], { clientId: "page-a2" });
    const s = await core.open(id);
    expect(s.state.queue?.map((q) => [q.text, q.clientId])).toEqual([["/fork", "page-a"], ["/branch", "page-a2"]]);
    h.release();
    await until(() => (s.state.queue ?? []).length === 0 && s.transcript!.messages.filter((m) => m.action?.kind === "open").length === 2);
    expect(s.transcript!.messages.filter((m) => m.action?.kind === "open").map((m) => m.actionFor)).toEqual(["page-a", "page-a2"]);
  });

  test("exportTranscript: the transcript as Markdown, in slices that join up; an unknown export is refused", async () => {
    const { adapter, live, core, id } = routed();
    const ops = new OpRegistry();
    registerSessionOps(ops, core, live);
    adapter.script = (t) => [say(`a-${t}`, `${"x".repeat(200_000)} answer to ${t}`), idle];
    await live.send(id, "one");
    await Bun.sleep(5);
    await live.send(id, "two");
    await Bun.sleep(5);
    let r = await ops.call("exportTranscript", { sessionId: id });
    expect(r.name).toMatch(/^Fixing-the-parser-\d{4}-\d{2}-\d{2}\.md$/);
    expect(r.done).toBe(false);
    let text = r.chunk;
    while (!r.done) {
      r = await ops.call("exportTranscript", { sessionId: id, exportId: r.exportId, offset: text.length });
      text += r.chunk;
    }
    expect(text.startsWith("# Fixing the parser\n")).toBe(true);
    expect(text).toContain("## You\n\none");
    expect(text).toContain("## Claude\n\nxxx");
    expect(text).toContain("answer to two");
    // Done: that export is gone.
    await expect(ops.call("exportTranscript", { sessionId: id, exportId: r.exportId, offset: 0 })).rejects.toThrow("expired");
  });

  test("the queue op answers /diff and the like at once while a turn runs; anything else waits", async () => {
    const { adapter, live, core, id } = routed();
    const ops = new OpRegistry();
    registerSessionOps(ops, core, live);
    const h = held();
    adapter.script = (t) => (t === "start" ? [h.step, idle] : [idle]);
    void live.send(id, "start");
    await Bun.sleep(5);
    await ops.call("queue", { sessionId: id, text: "/diff", clientId: "c9" });
    await ops.call("queue", { sessionId: id, text: "later words" });
    const s = await core.open(id);
    expect(s.transcript!.messages.find((m) => m.action?.kind === "diff")?.actionFor).toBe("c9");
    expect(s.state.queue?.map((q) => q.text)).toEqual(["later words"]);
    h.release();
    await Bun.sleep(400);
  });

  test("OpenCode /undo and /redo: the driver's own call, its line as the notice; no turn", async () => {
    const { adapter, live, id } = routed("opencode");
    (FakeDriver.prototype as any).command = async (name: string) => `did ${name}`;
    try {
      await live.send(id, "/undo");
      await live.send(id, "/redo");
    } finally {
      delete (FakeDriver.prototype as any).command;
    }
    expect(texts(live, id)).toEqual(["/undo", "did undo", "/redo", "did redo"]);
    expect(adapter.drivers.flatMap((d) => d.sent)).toEqual([]);
  });
});

describe("a stored session's mode (the harness's own store against the one Tether kept)", () => {
  test("changed in the harness's own UI after Tether last touched it: the store's mode wins, and Tether forgets its own", async () => {
    const { adapter, core, prefs } = setup();
    adapter.addStored("s1", []);
    prefs.set("claude:s1", { projectPath: "/p", permissionMode: "default" });
    const kept = prefs.get("claude:s1").at!;
    adapter.sessionDefaults = { permissionMode: "auto", permissionModeAt: kept + 60_000 };
    const s = await core.open("claude:s1");
    expect(s.state.permissionMode).toBe("auto");
    expect(prefs.get("claude:s1").permissionMode).toBeUndefined();
  });

  test("set in Tether after the store's: Tether's stays", async () => {
    const { adapter, core, prefs } = setup();
    adapter.addStored("s1", []);
    prefs.set("claude:s1", { projectPath: "/p", permissionMode: "plan" });
    adapter.sessionDefaults = { permissionMode: "auto", permissionModeAt: prefs.get("claude:s1").at! - 60_000 };
    const s = await core.open("claude:s1");
    expect(s.state.permissionMode).toBe("plan");
    expect(prefs.get("claude:s1").permissionMode).toBe("plan");
  });
});

describe("listFolderCommands: a draft's menu, with no session (SPEC §9 Commands)", () => {
  function folderSetup(h: HarnessId = "claude", caps: Partial<HarnessCapabilities> = { commands: true }) {
    const c = setup(caps, { harness: h });
    const asked: { projectPath: string; driver: unknown; credential: unknown }[] = [];
    c.adapter.listCommands = async (projectPath, driver, credential) => (asked.push({ projectPath, driver, credential }), [{ name: "compact", description: "Compact" }, { name: "my-cmd", description: "Mine", custom: true }, { name: "doctor", description: "Check" }]);
    c.adapter.commandRoute = { claude: claudeCommandRoute, codex: codexCommandRoute, antigravity: agyCommandRoute, opencode: opencodeCommandRoute }[h];
    c.adapter.terminalCommands = [
      { name: "doctor", description: "Health-check", terminal: "opens" },
      { name: "hooks", description: "Hooks", terminal: "opens" },
      { name: "plugin", description: "Plugins", terminal: "needs" },
    ];
    const ops = new OpRegistry();
    registerSessionOps(ops, c.core, c.live);
    return { ...c, asked, ops };
  }

  test("the folder's list, Tether's own first, the terminal's own marked; nothing is started or made", async () => {
    const { ops, asked, adapter, core } = folderSetup();
    const folder = mkdtempSync(join(tmpdir(), "tether-draft-"));
    const { commands } = await ops.call("listFolderCommands", { harness: "claude", projectPath: folder });
    expect(asked).toEqual([{ projectPath: folder, driver: undefined, credential: undefined }]);
    expect(commands[0]).toMatchObject({ name: "model", tether: true });
    expect(commands.find((c: any) => c.name === "plan")).toMatchObject({ tether: true });
    expect(commands.find((c: any) => c.name === "compact")).toEqual({ name: "compact", description: "Compact" });
    expect(commands.find((c: any) => c.name === "my-cmd")?.custom).toBe(true);
    // Listed by the harness and the terminal's: marked; the rest of the terminal's added.
    expect(commands.find((c: any) => c.name === "doctor")).toEqual({ name: "doctor", description: "Check", terminal: "opens" });
    expect(commands.filter((c: any) => c.terminal).map((c: any) => [c.name, c.terminal])).toEqual([["doctor", "opens"], ["hooks", "opens"], ["plugin", "needs"]]);
    expect(adapter.drivers).toEqual([]);
    expect(core.sessions.size).toBe(0);
  });

  test("No folder (~) is the home folder; a folder that isn't there has no list; nor does a harness without commands", async () => {
    const { ops, asked } = folderSetup();
    await ops.call("listFolderCommands", { harness: "claude", projectPath: "~" });
    expect(asked.at(-1)?.projectPath).toBe(homedir());
    expect((await ops.call("listFolderCommands", { harness: "claude", projectPath: "/nonexistent/tether-draft" })).commands).toEqual([]);
    expect(asked.length).toBe(1);
    const off = folderSetup("claude", {});
    expect((await off.ops.call("listFolderCommands", { harness: "claude", projectPath: "~" })).commands).toEqual([]);
    await expect(off.ops.call("listFolderCommands", { harness: "nosuch" as HarnessId, projectPath: "~" })).rejects.toThrow();
  });

  test("a source that isn't a Claude account changes nothing; an unusable account falls back to the default list", async () => {
    const { ops, asked } = folderSetup();
    await ops.call("listFolderCommands", { harness: "claude", projectPath: "~", source: "anthropic" });
    await ops.call("listFolderCommands", { harness: "claude", projectPath: "~", source: "account:00000000-0000-0000-0000-000000000000" });
    await ops.call("listFolderCommands", { harness: "claude", projectPath: "~", source: "bogus" as any });
    expect(asked.map((a) => a.credential)).toEqual([undefined, undefined, undefined]);
  });

  for (const h of ["codex", "antigravity", "opencode"] as HarnessId[])
    test(`${h}: its own routes decide Tether's rows (agy keeps /plan its own)`, async () => {
      const { ops } = folderSetup(h);
      const { commands } = await ops.call("listFolderCommands", { harness: h, projectPath: "~" });
      const tether = commands.filter((c: any) => c.tether).map((c: any) => c.name);
      expect(tether).toContain("model");
      expect(tether.includes("plan")).toBe(h !== "antigravity");
    });
});
