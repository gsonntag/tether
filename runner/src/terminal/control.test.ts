// Terminal mode on a fake harness, a fake tmux and fake PTYs: handoff both ways, the busy prompt's
// seam, held queued messages, typing into the TUI, hook status, TUIs that exit, readoption after
// a restart, the shared path (Codex, P4), and project shells.

import { CostLedger } from "../costs";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TERMINAL_BUSY, type RunnerToServer } from "../../../shared/protocol";
import { applySummary, emptySummary } from "../../../shared/summary";
import type { HarnessCapabilities, LiveState } from "../../../shared/transcript";
import { saveConfig } from "../config";
import type { Adapter, QuitStep, ScreenRead, StartOpts, TerminalOpts } from "../core/adapter";
import { RequestBroker } from "../core/broker";
import { EventBus } from "../core/bus";
import type { CoreEvents } from "../core/events";
import { ask, FakeAdapter, idle, say } from "../core/fakeAdapter";
import { LiveControl } from "../core/live";
import { Prefs } from "../core/prefs";
import { SessionCore } from "../core/sessions";
import { FakePty } from "./attach.test";
import { TerminalControl, terminalCostId } from "./control";
import { agyScreen } from "../adapters/antigravity/screen";
import { encodeChunk } from "../../../shared/wire";
import { Tmux, type TmuxSession } from "./tmux";

/** tmux in memory: sessions, what was typed, keys pressed. A TUI "quits" on its quit text. */
class FakeTmux extends Tmux {
  sessions = new Map<string, TmuxSession & { argv: string[]; cols?: number; rows?: number }>();
  typed: [string, string][] = [];
  pressed: [string, string][] = [];
  /** the TUI quits when it sees this typed (null: it never does) */
  quitsOn: string | null = "/exit";
  constructor() {
    super({ socket: "fake", exec: async () => ({ code: 1, stdout: "", stderr: "fake" }) });
  }
  override async list() {
    return [...this.sessions.values()].map(({ argv: _a, cols: _c, rows: _r, ...t }) => t);
  }
  override async has(name: string) {
    return this.sessions.has(name);
  }
  override async create(o: { name: string; cwd: string; argv: string[]; cols?: number; rows?: number; tags: Record<string, string> }) {
    await Bun.sleep(1);
    if (this.sessions.has(o.name)) throw new Error(`duplicate session: ${o.name}`);
    this.sessions.set(o.name, { name: o.name, kind: o.tags.kind as any, sessionId: o.tags.session, projectPath: o.tags.project!, n: o.tags.n ? Number(o.tags.n) : undefined, argv: o.argv, cols: o.cols, rows: o.rows });
  }
  override async kill(name: string) {
    this.sessions.delete(name);
  }
  override async tag(name: string, key: string, value: string | undefined) {
    const t = this.sessions.get(name);
    if (!t) throw new Error(`no session ${name}`);
    if (key === "session") t.sessionId = value;
    if (key === "launch") t.launchedFor = value;
    if (key === "costs") t.costLeases = value ? value.split(",") : undefined;
  }
  /** sessions copy mode was left in */
  left: string[] = [];
  override async leaveCopyMode(name: string) {
    this.left.push(name);
  }
  /** what went in, in order */
  log: string[] = [];
  /** what capture-pane shows, per tmux session */
  screens = new Map<string, string>();
  override async capture(name: string) {
    return this.screens.get(name) ?? "";
  }
  override async keys(name: string, ...keys: string[]) {
    await Bun.sleep(1);
    for (const k of keys) this.pressed.push([name, k]), this.log.push(`key ${k}`);
  }
  /** runs after each typed text (a dialog opening just then, the text showing in the box) */
  afterType?: (name: string, text: string) => void;
  /** how long typing takes (tmux send-keys) */
  typeMs = 1;
  override async type(name: string, text: string) {
    await Bun.sleep(this.typeMs);
    this.typed.push([name, text]);
    this.afterType?.(name, text);
    this.log.push(`type ${text}`);
    if (this.quitsOn !== null && text === this.quitsOn) this.sessions.delete(name);
  }
}

/**
 * The fake TUI's screen: IDLE (or nothing yet) at its prompt, ASK a question, PICK a menu, ODD neither; anything
 * else working. "BOX:<text>" is what is typed at its prompt; SHELL and HIST its prompt's mode.
 */
const fakeScreen = (screen: string): ScreenRead => ({
  ...(screen.includes("MODE:") ? { mode: screen.split("MODE:")[1]!.split(" ")[0] } : {}),
  ...(screen.includes("BG") ? { background: true } : {}),
  state: !screen || screen.includes("IDLE") ? "idle" : screen.includes("ASK") ? "asking" : screen.includes("PICK") ? "picker" : screen.includes("ODD") ? "unknown" : "busy",
  prompt: screen.includes("SHELL") ? ("shell" as const) : screen.includes("HIST") ? ("history" as const) : screen.includes("VIM") ? ("vim" as const) : ("normal" as const),
  ...(screen.includes("BOX:") ? { input: screen.split("BOX:")[1] } : {}),
});

const QUIT: QuitStep[] = [{ keys: ["Escape"] }, { text: "/exit" }, { keys: ["Enter"] }];

/** Stored sessions' folder: it must exist for a terminal to open there. */
const PROJ = mkdtempSync(join(tmpdir(), "tether-p-"));

class TermAdapter extends FakeAdapter {
  launches: { nativeId: string; opts: TerminalOpts }[] = [];
  screen: (screen: string) => ScreenRead = fakeScreen;
  override addStored(nativeId: string, msgs: Parameters<FakeAdapter["addStored"]>[1], over: Parameters<FakeAdapter["addStored"]>[2] = {}) {
    return super.addStored(nativeId, msgs, { projectPath: PROJ, ...over });
  }
  constructor(caps?: Partial<HarnessCapabilities>) {
    super();
    if (caps) this.capabilities = { ...this.capabilities, ...caps };
  }
  /** how the fake TUI quits at its empty prompt (unset: the keys only) */
  quitAtPrompt?: QuitStep[];
  /** how it quits anywhere else (unset: QUIT) */
  quitSteps?: QuitStep[];
  storedMode?: (nativeId: string, projectPath: string) => Promise<{ mode?: string; entries: number }>;
  override terminalCommand(nativeId: string, _p: string, opts: TerminalOpts) {
    this.launches.push({ nativeId, opts });
    return { argv: ["tui", opts.fresh ? "--session-id" : "--resume", nativeId], quit: this.quitSteps ?? QUIT, quitAtPrompt: this.quitAtPrompt, screen: this.screen };
  }
}

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((f) => f()));

function setup(o: { adapter?: TermAdapter; adapters?: Adapter[]; tmux?: FakeTmux; prefsFile?: string; hookSocket?: string; pollMs?: number; screenRetryMs?: number; clearAfterMs?: number; typePollMs?: number; costs?: CostLedger; now?: () => number } = {}) {
  const adapters = o.adapters ?? [o.adapter ?? new TermAdapter()];
  const tmux = o.tmux ?? new FakeTmux();
  const bus = new EventBus<CoreEvents>();
  const frames: RunnerToServer[] = [];
  const prefsFile = o.prefsFile ?? join(mkdtempSync(join(tmpdir(), "tether-term-")), "runner.json");
  if (!o.prefsFile) saveConfig({ runnerId: "test" }, prefsFile);
  const prefs = new Prefs(prefsFile);
  const send = (m: RunnerToServer) => (frames.push(m), true);
  const core = new SessionCore({ adapters, bus, send, epoch: crypto.randomUUID(), prefs, evictMs: 20, log: () => {}, ...(o.costs ? { costs: o.costs } : {}), ...(o.now ? { now: o.now } : {}) });
  const broker = new RequestBroker([], { saved: prefs.requests(), persist: (l) => prefs.setRequests(l) });
  const live = new LiveControl(core, broker, { idleMs: 60_000 });
  const term = new TerminalControl({ core, live, tmux, send, buffered: () => 0, hookSocket: o.hookSocket ?? null, spawn: (argv, opts) => new FakePty(argv, opts), pollMs: o.pollMs ?? 10, quitTimeoutMs: 200, shell: "sh", screenRetryMs: o.screenRetryMs ?? 1, clearAfterMs: o.clearAfterMs ?? 30, typePollMs: o.typePollMs ?? 5, typeTimeoutMs: 1500, log: () => {} });
  cleanups.push(() => (term.stop(), core.stop()));
  const modes: string[] = [];
  bus.on("modeChanged", (e) => modes.push(`${e.from}->${e.to}`));
  const ev: string[] = [];
  bus.on("turnStarted", () => ev.push("turnStarted"));
  bus.on("turnEnded", () => ev.push("turnEnded"));
  bus.on("attention", (e) => ev.push(`attention:${e.message}`));
  const rows = () => {
    let st = emptySummary();
    for (const f of frames) if (f.t === "summary") st = applySummary(st, f.summary).state;
    return st.sessions;
  };
  return { adapter: adapters[0] as TermAdapter, adapters, tmux, core, live, term, frames, modes, ev, rows, prefsFile, bus };
}

const until = async (f: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
};

const state = (core: SessionCore, id: string): LiveState => core.sessions.get(id)!.state;

describe("handoff (Claude)", () => {
  test("refused while a module holds the session (a checkpoint restore)", async () => {
    const { adapter, core, live, term } = setup();
    adapter.addStored("s1", []);
    await core.open("claude:s1");
    const release = live.hold("claude:s1", "Restoring files…");
    await expect(term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 })).rejects.toThrow("Restoring files…");
    expect(state(core, "claude:s1").mode).not.toBe("terminal");
    release();
  });

  test("idle: the driver closes, the TUI resumes the same session in tmux, the mode is terminal", async () => {
    const { adapter, tmux, core, live, term, modes, frames } = setup();
    adapter.addStored("s1", [{ id: "m1", role: "user", ts: 1, parts: [{ type: "text", text: "hi" }] }]);
    await core.subscribe("claude:s1");
    await live.send("claude:s1", "hello");
    const d = adapter.drivers[0]!;
    expect(state(core, "claude:s1").mode).toBe("live");

    const r = await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 120, rows: 40 });
    expect(r).toEqual({ attachId: "a1", target: "t-claude-s1" });
    expect(d.closed).toBe(true);
    const t = tmux.sessions.get("t-claude-s1")!;
    expect(t.argv).toEqual(["tui", "--resume", "s1"]);
    expect([t.cols, t.rows]).toEqual([120, 40]);
    expect(t).toMatchObject({ kind: "tui", sessionId: "claude:s1", projectPath: PROJ });
    expect(state(core, "claude:s1")).toMatchObject({ mode: "terminal", status: "idle", terminal: { kind: "handoff" } });
    expect(modes).toEqual(["stored->live", "live->terminal"]);
    // The browser's PTY attaches to that tmux session.
    expect(FakePty.all.at(-1)!.argv).toEqual(["tmux", "-L", "fake", "-f", "/dev/null", "attach-session", "-t", "=t-claude-s1"]);
    // Its row says terminal.
    expect(frames.some((f) => f.t === "summary" && f.summary.kind !== "remove" && f.summary.sessions.some((s) => s.id === "claude:s1" && s.mode === "terminal"))).toBe(true);
  });

  test("a running turn: refused unless stop is set (the UI asks first); stop ends the turn, cancels requests, holds the queue", async () => {
    const { adapter, core, live, term, tmux } = setup();
    adapter.addStored("s1", []);
    adapter.script = () => [ask("Write", { file_path: "/p/a" }), say("a1", "ok"), idle];
    await core.subscribe("claude:s1");
    void live.send("claude:s1", "write it").catch(() => {});
    await until(() => state(core, "claude:s1").requests.length === 1);
    core.sessions.get("claude:s1")!.setState({ queue: [{ id: "q1", text: "later", queuedAt: 1 }] });

    await expect(term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 })).rejects.toThrow(TERMINAL_BUSY);
    expect(tmux.sessions.size).toBe(0);
    expect(state(core, "claude:s1").mode).toBe("live");

    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24, stop: true });
    const st = state(core, "claude:s1");
    expect(st.mode).toBe("terminal");
    expect(st.requests).toEqual([]);
    expect(adapter.drivers[0]!.interrupted).toBe(1);
    expect(adapter.drivers[0]!.closed).toBe(true);
    // Held, not discarded.
    expect(st.queue.map((q) => q.text)).toEqual(["later"]);
    expect(st.queueHeld).toBe(true);
    expect(st.queueHeldBy).toBe("terminal");
  });

  test("a stored session opens straight into the terminal; a second device attaches to the same TUI", async () => {
    const { adapter, core, term, tmux } = setup();
    adapter.addStored("s1", []);
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 120, rows: 40 });
    await term.open({ sessionId: "claude:s1", attachId: "a2", cols: 45, rows: 30 });
    expect(tmux.sessions.size).toBe(1);
    expect(adapter.drivers.length).toBe(0);
    expect(term.attaches.of("t-claude-s1")).toEqual([{ upstream: "primary", id: "a1" }, { upstream: "primary", id: "a2" }]);
    expect(state(core, "claude:s1").mode).toBe("terminal");
  });

  test("while the TUI drives nothing is typed into it: a send waits in the queue for Back to Tether, Stop does nothing; the transcript follows the store", async () => {
    const { adapter, core, live, term, tmux, frames } = setup();
    adapter.addStored("s1", [{ id: "m1", role: "user", ts: 1, parts: [{ type: "text", text: "hi" }] }]);
    await core.subscribe("claude:s1");
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    await live.send("claude:s1", "use /model");
    expect(tmux.typed).toEqual([]);
    expect(state(core, "claude:s1")).toMatchObject({ queue: [{ text: "use /model" }], queueHeld: true, queueHeldBy: "terminal" });
    expect(adapter.drivers.length).toBe(0);
    await live.interrupt("claude:s1");
    expect(tmux.pressed).toEqual([]);
    // The TUI writes to the store: the transcript follows.
    adapter.write("s1", [
      { id: "m1", role: "user", ts: 1, parts: [{ type: "text", text: "hi" }] },
      { id: "m2", role: "assistant", ts: 2, parts: [{ type: "text", text: "from the TUI" }] },
    ]);
    expect(frames.some((f) => f.t === "event" && f.event.type === "msg" && f.event.msg.id === "m2")).toBe(true);
  });

  test("Back to Tether: the TUI is asked to quit, the driver resumes the same session, the next message continues it", async () => {
    const { adapter, core, live, term, tmux, modes, frames } = setup();
    adapter.addStored("s1", []);
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    await term.end("claude:s1");
    // It quit on /exit: the steps after it (Enter) were skipped.
    expect(tmux.pressed).toEqual([["t-claude-s1", "Escape"]]);
    expect(tmux.typed).toEqual([["t-claude-s1", "/exit"]]);
    expect(tmux.sessions.size).toBe(0);
    // A device coming back after a reconnect doesn't start it again.
    await expect(term.open({ sessionId: "claude:s1", attachId: "a9", cols: 80, rows: 24, reattach: true })).rejects.toThrow(/closed/);
    const st = state(core, "claude:s1");
    expect(st.mode).toBe("live");
    expect(st.terminal).toBeUndefined();
    expect(modes).toEqual(["stored->terminal", "terminal->live"]);
    // Resumed, not started fresh, on the same id.
    expect(adapter.drivers.length).toBe(1);
    expect(adapter.drivers[0]!.nativeId).toBe("s1");
    // The browser's attach was told.
    expect(frames).toContainEqual({ t: "termEnd", attachId: "a1", reason: "exited" });
    await live.send("claude:s1", "continue");
    expect(adapter.drivers[0]!.sent).toEqual(["continue"]);
  });

  test("Back to Tether kills a TUI that doesn't quit", async () => {
    const tmux = new FakeTmux();
    tmux.quitsOn = null;
    const { adapter, core, term } = setup({ tmux });
    adapter.addStored("s1", []);
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    await term.end("claude:s1");
    expect(tmux.sessions.size).toBe(0);
    expect(state(core, "claude:s1").mode).toBe("live");
  });

  test("a TUI that exits by itself leaves the session stored", async () => {
    const { adapter, core, term, tmux, modes, frames } = setup();
    adapter.addStored("s1", []);
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    tmux.sessions.clear();
    await until(() => state(core, "claude:s1").mode === "stored");
    expect(state(core, "claude:s1").terminal).toBeUndefined();
    expect(modes).toEqual(["stored->terminal", "terminal->stored"]);
    expect(adapter.drivers.length).toBe(0);
    expect(frames).toContainEqual({ t: "termEnd", attachId: "a1", reason: "exited" });
    // It can be opened again.
    await term.open({ sessionId: "claude:s1", attachId: "a2", cols: 80, rows: 24 });
    expect(state(core, "claude:s1").mode).toBe("terminal");
  });

  test("a new session nobody used, back from memory: its terminal starts under its own id", async () => {
    const { adapter, core, live, term } = setup();
    const { sessionId: id } = await live.newSession({ harness: "claude", projectPath: tmpdir(), model: "haiku" });
    await (live as any).close(core.sessions.get(id));
    expect(core.sessions.has(id)).toBe(false);
    await term.open({ sessionId: id, attachId: "a1", cols: 80, rows: 24 });
    expect(adapter.launches[0]!.opts).toMatchObject({ fresh: true, model: "haiku" });
  });

  test("a new session can start in the terminal under its own id", async () => {
    const { adapter, core, live, tmux, term, rows } = setup();
    const dir = mkdtempSync(join(tmpdir(), "tether-proj-"));
    const { sessionId } = await live.newSession({ harness: "claude", projectPath: dir, model: "haiku", terminal: true });
    expect(sessionId).toBe("claude:new-1");
    expect(adapter.drivers.length).toBe(0);
    expect(tmux.sessions.get("t-claude-new-1")!.argv).toEqual(["tui", "--session-id", "new-1"]);
    expect(adapter.launches[0]!.opts).toMatchObject({ fresh: true, model: "haiku" });
    expect(state(core, sessionId)).toMatchObject({ mode: "terminal", terminal: { kind: "handoff" } });
    expect(rows()[sessionId]?.mode).toBe("terminal");
    // Quit before anything was typed: nothing of it is anywhere.
    tmux.sessions.clear();
    await until(() => !core.sessions.has(sessionId));
    expect(rows()[sessionId]).toBeUndefined();
    void term;
  });

  test("a new terminal session that got a message goes live on its id afterwards (resumed)", async () => {
    const { adapter, core, live, term } = setup();
    const dir = mkdtempSync(join(tmpdir(), "tether-proj-"));
    const { sessionId } = await live.newSession({ harness: "claude", projectPath: dir, terminal: true });
    term.report({ sessionId, event: "UserPromptSubmit" });
    adapter.addStored("new-1", [{ id: "m1", role: "user", ts: 1, parts: [{ type: "text", text: "hi" }] }], { projectPath: dir });
    await term.end(sessionId);
    expect(state(core, sessionId).mode).toBe("live");
    expect(adapter.drivers.length).toBe(1);
  });

  test("a session whose folder is gone isn't handed over", async () => {
    const { adapter, core, live, term, tmux } = setup();
    adapter.addStored("s1", [], { projectPath: "/nonexistent/tether-test" });
    await live.send("claude:s1", "hi");
    await expect(term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 })).rejects.toThrow(/doesn't exist/);
    expect(tmux.sessions.size).toBe(0);
    expect(adapter.drivers[0]!.closed).toBe(false);
    expect(state(core, "claude:s1").mode).toBe("live");
  });

  test("subagents have no terminal of their own", async () => {
    const { adapter, term } = setup();
    adapter.addStored("s1/agent", [], { parentSessionId: "claude:s1" });
    await expect(term.open({ sessionId: "claude:s1/agent", attachId: "a1", cols: 80, rows: 24 })).rejects.toThrow(/main session/);
  });
});

describe("review round 1", () => {
  test("a send while the session is being handed to the TUI never starts an SDK process beside it", async () => {
    const tmux = new FakeTmux();
    const { adapter, core, live, term } = setup({ tmux });
    adapter.addStored("s1", []);
    await live.send("claude:s1", "first");
    // The driver is slow to close: the handoff is mid-way when the sends arrive.
    const d = adapter.drivers[0]!;
    let release!: () => void;
    d.close = () => ((d.closed = true), new Promise<void>((r) => (release = r)));
    const opening = term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    const sends = [8, 12, 20].map((ms) => Bun.sleep(ms).then(() => live.send("claude:s1", `late ${ms}`)));
    await Bun.sleep(30);
    release();
    await opening;
    await Promise.all(sends);
    expect(adapter.drivers.length).toBe(1);
    expect(state(core, "claude:s1").mode).toBe("terminal");
    // They wait in the queue, in order, held for Back to Tether; nothing is typed into the TUI.
    expect(tmux.typed).toEqual([]);
    expect(state(core, "claude:s1").queue.map((m) => m.text)).toEqual(["late 8", "late 12", "late 20"]);
    expect(state(core, "claude:s1").queueHeldBy).toBe("terminal");
  });

  test("a send during Back to Tether goes to the driver once it's live", async () => {
    const { adapter, live, term, tmux } = setup();
    adapter.addStored("s1", []);
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    const back = term.end("claude:s1");
    const sent = live.send("claude:s1", "after");
    await back;
    await sent;
    expect(tmux.typed.filter(([, t]) => t === "after")).toEqual([]);
    expect(adapter.drivers[0]!.sent).toEqual(["after"]);
  });

  test("a session isn't evicted while its terminal opens (Back to Tether and sends find the same one)", async () => {
    const { adapter, core, live, term, tmux } = setup();
    adapter.addStored("s1", []);
    // Opening arms the eviction (20 ms here): tmux is slower, and the session isn't in terminal mode yet.
    const create = tmux.create.bind(tmux);
    tmux.create = async (o) => (await Bun.sleep(60), create(o));
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    expect(core.sessions.get("claude:s1")?.state.mode).toBe("terminal");
    const back = term.end("claude:s1");
    const sent = live.send("claude:s1", "after");
    await back;
    await sent;
    expect(tmux.sessions.size).toBe(0);
    expect(adapter.drivers[0]!.sent).toEqual(["after"]);
  });

  test("a terminal that couldn't open leaves its session to be evicted as usual", async () => {
    const { adapter, core, term, tmux } = setup();
    adapter.addStored("s1", []);
    tmux.create = async () => (await Bun.sleep(40), Promise.reject(new Error("no tmux")));
    await expect(term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 })).rejects.toThrow("no tmux");
    await until(() => !core.sessions.has("claude:s1"));
  });

  test("a stored session the TUI moves to isn't evicted on the way", async () => {
    const { adapter, core, term, tmux } = setup();
    const next = "00000003-0000-4000-8000-000000000000";
    adapter.addStored("s1", [{ id: "m1", role: "user", ts: 1, parts: [{ type: "text", text: "hi" }] }]);
    adapter.addStored(next, [{ id: "m2", role: "user", ts: 1, parts: [{ type: "text", text: "there" }] }]);
    await core.subscribe("claude:s1");
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    const tag = tmux.tag.bind(tmux);
    tmux.tag = async (n, k, v) => (await Bun.sleep(60), tag(n, k, v));
    term.report({ sessionId: "claude:s1", event: "SessionStart", nativeId: next, source: "resume" });
    await until(() => state(core, "claude:s1").mode === "stored");
    expect(core.sessions.get(`claude:${next}`)?.state.mode).toBe("terminal");
  });

  test("attaches end when the runner's link drops (the relay forgot them)", async () => {
    const { adapter, term, bus } = setup();
    adapter.addStored("s1", []);
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    const pty = FakePty.all.at(-1)!;
    bus.emit("disconnected", { upstream: "primary" });
    expect(pty.closed).toBe(true);
    expect(term.attaches.size).toBe(0);
  });

  test("/clear in the TUI: the terminal, the view and Back to Tether follow the new session", async () => {
    const { adapter, core, live, term, tmux, frames } = setup();
    adapter.addStored("s1", [{ id: "m1", role: "user", ts: 1, parts: [{ type: "text", text: "hi" }] }]);
    await core.subscribe("claude:s1");
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    // Something that isn't a session id never moves it.
    term.report({ sessionId: "claude:s1", event: "SessionStart", nativeId: "../../etc", source: "clear" });
    await Bun.sleep(5);
    expect(state(core, "claude:s1").mode).toBe("terminal");
    // The hook URL still names claude:s1; the payload names the new session.
    term.report({ sessionId: "claude:s1", event: "SessionStart", nativeId: "00000002-0000-4000-8000-000000000000", source: "clear" });
    await until(() => core.sessions.get("claude:00000002-0000-4000-8000-000000000000")?.state.mode === "terminal");
    expect(tmux.sessions.get("t-claude-s1")!.sessionId).toBe("claude:00000002-0000-4000-8000-000000000000");
    const old = state(core, "claude:s1");
    expect(old).toMatchObject({ mode: "stored", continuedIn: "claude:00000002-0000-4000-8000-000000000000" });
    const n = frames.find((f) => f.t === "event" && f.sessionId === "claude:s1" && f.event.type === "msg" && (f.event.msg as any).link);
    expect((n as any).event.msg.link).toEqual({ sessionId: "claude:00000002-0000-4000-8000-000000000000", label: "Open it" });
    // Hooks keep arriving under the old URL: they go to the new session.
    term.report({ sessionId: "claude:s1", event: "PermissionRequest", toolName: "Write", nativeId: "00000002-0000-4000-8000-000000000000" });
    expect(state(core, "claude:00000002-0000-4000-8000-000000000000").terminal?.attention).toBe("Claude needs your permission to use Write");
    void live;
    adapter.addStored("00000002-0000-4000-8000-000000000000", [{ id: "x", role: "user", ts: 1, parts: [{ type: "text", text: "on the new one" }] }]);
    // Opening the old session's terminal starts a TUI of its own, never the moved one.
    await term.open({ sessionId: "claude:s1", attachId: "a2", cols: 80, rows: 24 });
    expect(state(core, "claude:s1").mode).toBe("terminal");
    const own = [...tmux.sessions.values()].find((t) => t.sessionId === "claude:s1")!;
    expect(own.name).toMatch(/^t-claude-s1-/);
    expect(own.argv).toEqual(["tui", "--resume", "s1"]);
    await term.end("claude:s1");
    // A second /clear (its hooks still name claude:s1), and a runner restart: still followed.
    term.report({ sessionId: "claude:s1", event: "SessionStart", nativeId: "00000003-0000-4000-8000-000000000000", source: "clear" });
    await until(() => core.sessions.get("claude:00000003-0000-4000-8000-000000000000")?.state.mode === "terminal");
    expect(state(core, "claude:00000002-0000-4000-8000-000000000000")).toMatchObject({ mode: "stored", continuedIn: "claude:00000003-0000-4000-8000-000000000000" });
    expect(tmux.sessions.get("t-claude-s1")).toMatchObject({ sessionId: "claude:00000003-0000-4000-8000-000000000000", launchedFor: "claude:s1" });
    const second = setup({ tmux, adapter, prefsFile: undefined });
    await second.term.readopt();
    second.term.report({ sessionId: "claude:s1", event: "SessionStart", nativeId: "00000004-0000-4000-8000-000000000000", source: "clear" });
    await until(() => second.core.sessions.get("claude:00000004-0000-4000-8000-000000000000")?.state.mode === "terminal");
    second.term.report({ sessionId: "claude:s1", event: "Elicitation", nativeId: "00000004-0000-4000-8000-000000000000" });
    expect(state(second.core, "claude:00000004-0000-4000-8000-000000000000").status).toBe("waiting");
    // Back to Tether resumes the session the TUI is on now.
    adapter.addStored("00000004-0000-4000-8000-000000000000", [{ id: "y", role: "user", ts: 1, parts: [{ type: "text", text: "x" }] }]);
    await second.term.end("claude:00000004-0000-4000-8000-000000000000");
    expect(state(second.core, "claude:00000004-0000-4000-8000-000000000000").mode).toBe("live");
    expect(adapter.drivers.at(-1)!.nativeId).toBe("00000004-0000-4000-8000-000000000000");
  });

  test("a model picked in the TUI goes on with the session after Back to Tether", async () => {
    const { adapter, core, term, prefsFile } = setup();
    adapter.addStored("s1", []);
    await core.open("claude:s1");
    core.sessions.get("claude:s1")!.setState({ model: "haiku" });
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    adapter.write("s1", [{ id: "a", role: "assistant", ts: 2, model: "claude-sonnet-5-5", parts: [{ type: "text", text: "hi" }] }]);
    await term.end("claude:s1");
    expect(state(core, "claude:s1").model).toBe("claude-sonnet-5-5");
    expect(adapter.drivers[0]!.opts.model).toBe("claude-sonnet-5-5");
    void prefsFile;
  });

  test("the same family keeps Tether's alias", async () => {
    const { adapter, core, term } = setup();
    adapter.addStored("s1", [{ id: "a", role: "assistant", ts: 2, model: "claude-haiku-5-5", parts: [{ type: "text", text: "hi" }] }]);
    await core.open("claude:s1");
    core.sessions.get("claude:s1")!.setState({ model: "haiku" });
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    await term.end("claude:s1");
    expect(state(core, "claude:s1").model).toBe("haiku");
  });

  test("two new shells at once get two numbers", async () => {
    const { term } = setup();
    const dir = mkdtempSync(join(tmpdir(), "tether-proj-"));
    const [a, b] = await Promise.all([term.newShell(dir), term.newShell(dir)]);
    expect([a.n, b.n].sort()).toEqual([1, 2]);
  });
});

describe("review round 3", () => {
  test("after /clear, the old session's own TUI gets its own hooks (each TUI names itself)", async () => {
    const { adapter, core, term } = setup({ hookSocket: join(mkdtempSync(join(tmpdir(), "tether-hk-")), "hooks.sock") });
    await term.start();
    adapter.addStored("s1", [{ id: "m1", role: "user", ts: 1, parts: [{ type: "text", text: "hi" }] }]);
    await core.subscribe("claude:s1");
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    const B = "9b0c7c1e-2f0a-4a55-9d0e-111111111111";
    term.report({ sessionId: "claude:s1", tui: "t-claude-s1", event: "SessionStart", nativeId: B, source: "clear" });
    await until(() => state(core, "claude:s1").mode === "stored");
    // A's terminal again: a TUI of its own, under another tmux name.
    await term.open({ sessionId: "claude:s1", attachId: "a2", cols: 80, rows: 24 });
    // The last real launch: a screen read also asks terminalCommand (for its reader, no report),
    // and the poll's first read can land after this open.
    const own = (adapter.launches.filter((l) => l.opts.report).at(-1)!.opts.report as any).tui as string;
    expect(own).toStartWith("t-claude-s1-");
    expect(state(core, "claude:s1").mode).toBe("terminal");
    // A's TUI reports (its hooks name the launch session A): A needs you, B doesn't.
    term.report({ sessionId: "claude:s1", tui: own, event: "PermissionRequest", toolName: "Bash", nativeId: "s1" });
    expect(state(core, "claude:s1").status).toBe("waiting");
    expect(state(core, `claude:${B}`).status).toBe("idle");
    // B's TUI (launched for A too) still reports to B.
    term.report({ sessionId: "claude:s1", tui: "t-claude-s1", event: "Notification", notificationType: "permission_prompt", message: "x", nativeId: B });
    expect(state(core, `claude:${B}`).status).toBe("waiting");
  });

});

describe("review round 7: while the TUI drives, only Needs you is tracked", () => {
  test("no Working or idle: prompts, tools, Stop, the interrupt marker change nothing, and no turn events", async () => {
    const { adapter, core, term, ev } = setup();
    adapter.addStored("s1", [{ id: "u", role: "user", ts: 1, parts: [{ type: "text", text: "hi" }] }]);
    await core.subscribe("claude:s1");
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    for (const event of ["UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "StopFailure"]) {
      term.report({ sessionId: "claude:s1", event });
      expect(state(core, "claude:s1")).toMatchObject({ mode: "terminal", status: "idle" });
    }
    adapter.write("s1", [
      { id: "u", role: "user", ts: 1, parts: [{ type: "text", text: "hi" }] },
      { id: "n", role: "notice", ts: 2, parts: [{ type: "text", text: "Interrupted" }] },
    ]);
    await Bun.sleep(30);
    expect(state(core, "claude:s1").status).toBe("idle");
    expect(ev.filter((e) => e === "turnStarted" || e === "turnEnded")).toEqual([]);
  });

  test("Needs you: set by PermissionRequest, Elicitation or Notification, pushed once, never cleared by a hook (a subagent's tools)", async () => {
    const { adapter, core, term, tmux, ev } = setup({ clearAfterMs: 60_000 });
    adapter.addStored("s1", []);
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    tmux.screens.set("t-claude-s1", "ASK");
    term.report({ sessionId: "claude:s1", event: "PermissionRequest", toolName: "AskUserQuestion" });
    expect(state(core, "claude:s1")).toMatchObject({ status: "waiting", terminal: { attention: "Claude is asking you something." } });
    term.report({ sessionId: "claude:s1", event: "Notification", notificationType: "permission_prompt", message: "Claude needs your permission" });
    expect(state(core, "claude:s1").terminal?.attention).toBe("Claude is asking you something.");
    for (const event of ["PreToolUse", "PostToolUse", "Stop", "UserPromptSubmit"]) term.report({ sessionId: "claude:s1", event, toolName: "Bash" });
    await Bun.sleep(60);
    expect(state(core, "claude:s1").status).toBe("waiting");
    expect(ev.filter((e) => e.startsWith("attention:"))).toEqual(["attention:Claude is asking you something."]);
  });

  test("Needs you clears once the TUI's prompt shows (no dialog) for a while, not on a passing glimpse", async () => {
    const { adapter, core, term, tmux } = setup({ clearAfterMs: 80 });
    adapter.addStored("s1", []);
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    tmux.screens.set("t-claude-s1", "ASK");
    term.report({ sessionId: "claude:s1", event: "PermissionRequest", toolName: "Write" });
    // The prompt flashes between two dialogs: not long enough.
    tmux.screens.set("t-claude-s1", "IDLE");
    await Bun.sleep(30);
    tmux.screens.set("t-claude-s1", "ASK");
    await Bun.sleep(100);
    expect(state(core, "claude:s1").status).toBe("waiting");
    // A menu or an unreadable screen isn't evidence either.
    tmux.screens.set("t-claude-s1", "PICK");
    await Bun.sleep(120);
    expect(state(core, "claude:s1").status).toBe("waiting");
    tmux.screens.set("t-claude-s1", "working");
    await until(() => state(core, "claude:s1").status === "idle");
    expect(state(core, "claude:s1").terminal?.attention).toBeUndefined();
  });

  test("Back to Tether quits with /exit at an empty prompt, else Esc and Ctrl-C; Needs you goes with it", async () => {
    const tmux = new FakeTmux();
    const adapter = new TermAdapter();
    adapter.quitAtPrompt = [{ text: "/bye" }];
    const { core, term } = setup({ tmux, adapter });
    tmux.quitsOn = "/bye";
    adapter.addStored("s1", []);
    adapter.addStored("s2", []);
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    tmux.screens.set("t-claude-s1", "IDLE BOX:");
    await term.end("claude:s1");
    expect(tmux.typed).toEqual([["t-claude-s1", "/bye"]]);
    expect(state(core, "claude:s1").mode).toBe("live");
    // Something typed in its box (or a dialog): the keys instead, never /exit into it.
    await term.open({ sessionId: "claude:s2", attachId: "a2", cols: 80, rows: 24 });
    term.report({ sessionId: "claude:s2", event: "PermissionRequest", toolName: "Write" });
    tmux.screens.set("t-claude-s2", "IDLE BOX:a draft");
    tmux.quitsOn = "/exit";
    await term.end("claude:s2");
    expect(tmux.pressed.filter(([n]) => n === "t-claude-s2")[0]).toEqual(["t-claude-s2", "Escape"]);
    expect(state(core, "claude:s2")).toMatchObject({ mode: "live", status: "idle" });
    expect(state(core, "claude:s2").terminal).toBeUndefined();
  });

  test("after a restart: Driving in the terminal, no status inferred; a question on screen is Needs you (no new push)", async () => {
    const tmux = new FakeTmux();
    const first = setup({ tmux });
    for (const id of ["s1", "s2"]) {
      first.adapter.addStored(id, []);
      await first.term.open({ sessionId: `claude:${id}`, attachId: `a-${id}`, cols: 80, rows: 24 });
    }
    first.term.stop();
    first.core.stop();
    tmux.screens.set("t-claude-s1", "working");
    tmux.screens.set("t-claude-s2", "ASK");
    const adapter = new TermAdapter();
    adapter.addStored("s1", [{ id: "u", role: "user", ts: 1, parts: [{ type: "text", text: "count" }] }]);
    adapter.addStored("s2", []);
    const second = setup({ tmux, adapter, prefsFile: first.prefsFile, clearAfterMs: 60_000 });
    await second.term.readopt();
    expect(state(second.core, "claude:s1")).toMatchObject({ mode: "terminal", status: "idle" });
    expect(state(second.core, "claude:s2")).toMatchObject({ status: "waiting", terminal: { attention: "Claude needs you in the terminal." } });
    expect(second.ev.filter((e) => e.startsWith("attention:"))).toEqual([]);
  });
});

describe("handoff without attention hooks (Antigravity)", () => {
  const agyFixture = (name: string) => readFileSync(join(import.meta.dir, "../adapters/antigravity/fixtures", name), "utf8");

  test("trust prompt sets attention after the debounce, clears when the screen changes; Claude sessions unaffected", async () => {
    const agy = new TermAdapter({ canSteer: false, terminal: "handoff", terminalHooks: false });
    agy.id = "antigravity";
    agy.screen = agyScreen;
    const claude = new TermAdapter();

    const { core, term, tmux, ev } = setup({ adapters: [claude, agy], clearAfterMs: 30 });
    agy.addStored("s1", []);
    claude.addStored("c1", []);

    await term.open({ sessionId: "antigravity:s1", attachId: "a1", cols: 80, rows: 24 });
    expect(state(core, "antigravity:s1")).toMatchObject({ mode: "terminal", status: "idle" });

    // Trust prompt appears on screen
    tmux.screens.set("t-antigravity-s1", agyFixture("screen-trust.txt"));

    // Debounce: waiting for two consecutive checks
    await until(() => state(core, "antigravity:s1").terminal?.attention !== undefined);

    expect(state(core, "antigravity:s1")).toMatchObject({
      status: "waiting",
      terminal: { attention: "Antigravity needs you in the terminal." },
    });
    expect(ev.filter((e) => e.startsWith("attention:"))).toEqual(["attention:Antigravity needs you in the terminal."]);

    // Sustained asking screen emits attention only once per prompt
    await Bun.sleep(40);
    expect(ev.filter((e) => e.startsWith("attention:"))).toEqual(["attention:Antigravity needs you in the terminal."]);

    // Clears when screen changes to idle (prompt answered in terminal)
    tmux.screens.set("t-antigravity-s1", agyFixture("screen-idle.txt"));
    await until(() => state(core, "antigravity:s1").terminal?.attention === undefined);
    expect(state(core, "antigravity:s1").status).toBe("idle");

    // Claude session unaffected: screen showing trust prompt does not set attention
    await term.open({ sessionId: "claude:c1", attachId: "a2", cols: 80, rows: 24 });
    tmux.screens.set("t-claude-c1", agyFixture("screen-trust.txt"));
    await Bun.sleep(50);
    expect(state(core, "claude:c1").terminal?.attention).toBeUndefined();
    expect(state(core, "claude:c1").status).toBe("idle");
    expect(ev.filter((e) => e.startsWith("attention:"))).toEqual(["attention:Antigravity needs you in the terminal."]);
  });

  test("a single-check flicker of an asking screen does not set attention", async () => {
    const agy = new TermAdapter({ canSteer: false, terminal: "handoff", terminalHooks: false });
    agy.id = "antigravity";
    agy.screen = agyScreen;

    const { core, term, tmux, ev } = setup({ adapter: agy, pollMs: 30 });
    agy.addStored("s1", []);
    await term.open({ sessionId: "antigravity:s1", attachId: "a1", cols: 80, rows: 24 });

    // Set asking screen, let 1 check happen, then change back to idle
    tmux.screens.set("t-antigravity-s1", agyFixture("screen-trust.txt"));
    await Bun.sleep(35);
    tmux.screens.set("t-antigravity-s1", agyFixture("screen-idle.txt"));
    await Bun.sleep(50);

    expect(state(core, "antigravity:s1").terminal?.attention).toBeUndefined();
    expect(state(core, "antigravity:s1").status).toBe("idle");
    expect(ev.filter((e) => e.startsWith("attention:"))).toEqual([]);
  });

  test("permission prompt fixture sets attention after debounce and clears on busy (running command)", async () => {
    const agy = new TermAdapter({ canSteer: false, terminal: "handoff", terminalHooks: false });
    agy.id = "antigravity";
    agy.screen = agyScreen;

    const { core, term, tmux, ev } = setup({ adapter: agy, clearAfterMs: 30 });
    agy.addStored("s1", []);
    await term.open({ sessionId: "antigravity:s1", attachId: "a1", cols: 80, rows: 24 });

    tmux.screens.set("t-antigravity-s1", agyFixture("screen-permission.txt"));
    await until(() => state(core, "antigravity:s1").terminal?.attention !== undefined);
    expect(state(core, "antigravity:s1")).toMatchObject({
      status: "waiting",
      terminal: { attention: "Antigravity needs you in the terminal." },
    });
    expect(ev.filter((e) => e.startsWith("attention:"))).toEqual(["attention:Antigravity needs you in the terminal."]);

    // Answering permission runs the command -> screen becomes busy
    tmux.screens.set("t-antigravity-s1", agyFixture("screen-busy.txt"));
    await until(() => state(core, "antigravity:s1").terminal?.attention === undefined);
    expect(state(core, "antigravity:s1").status).toBe("idle");
  });

  test("after a restart: Antigravity session on trust prompt gets Needs you from screen (no new push)", async () => {
    const tmux = new FakeTmux();
    const agy1 = new TermAdapter({ canSteer: false, terminal: "handoff", terminalHooks: false });
    agy1.id = "antigravity";
    agy1.screen = agyScreen;
    const first = setup({ tmux, adapter: agy1 });
    agy1.addStored("s1", []);
    await first.term.open({ sessionId: "antigravity:s1", attachId: "a-s1", cols: 80, rows: 24 });
    first.term.stop();
    first.core.stop();

    tmux.screens.set("t-antigravity-s1", agyFixture("screen-trust.txt"));

    const agy2 = new TermAdapter({ canSteer: false, terminal: "handoff", terminalHooks: false });
    agy2.id = "antigravity";
    agy2.screen = agyScreen;
    agy2.addStored("s1", []);
    const second = setup({ tmux, adapter: agy2, prefsFile: first.prefsFile, clearAfterMs: 60_000 });
    await second.term.readopt();
    expect(state(second.core, "antigravity:s1")).toMatchObject({
      status: "waiting",
      terminal: { attention: "Antigravity needs you in the terminal." },
    });
    expect(second.ev.filter((e) => e.startsWith("attention:"))).toEqual([]);
  });
});

describe("review round 8: the edges of the simple model", () => {
  const BNEW = "9b0c7c1e-2f0a-4a55-9d0e-222222222222";
  const prompt = (id: string, text = "hi") => ({ id, role: "user" as const, ts: 1, parts: [{ type: "text" as const, text }] });

  test("/clear or /resume onto a stored session carries the TUI's model and mode, for Back to Tether too", async () => {
    const { adapter, core, term } = setup();
    adapter.addStored("s1", [prompt("m1")]);
    adapter.addStored(BNEW, [prompt("m2")]);
    await core.open("claude:s1");
    core.sessions.get("claude:s1")!.setState({ model: "haiku", effort: "low", permissionMode: "acceptEdits" });
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    term.report({ sessionId: "claude:s1", event: "SessionStart", nativeId: BNEW, source: "resume" });
    await until(() => core.sessions.get(`claude:${BNEW}`)?.state.mode === "terminal");
    term.report({ sessionId: "claude:s1", event: "PreToolUse", permissionMode: "acceptEdits" });
    expect(state(core, `claude:${BNEW}`)).toMatchObject({ model: "haiku", effort: "low", permissionMode: "acceptEdits" });
    expect(core.o.prefs.get(`claude:${BNEW}`)).toMatchObject({ model: "haiku", effort: "low", permissionMode: "acceptEdits" });
    await term.end(`claude:${BNEW}`);
    expect(adapter.drivers.at(-1)!.opts).toMatchObject({ model: "haiku", effort: "low", permissionMode: "acceptEdits" });
  });

  test("a queue held for a terminal that is gone after a restart waits for Resume, not for ever", async () => {
    const tmux = new FakeTmux();
    const first = setup({ tmux });
    first.adapter.addStored("s1", [prompt("m1")]);
    await first.term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    await first.live.send("claude:s1", "waits");
    first.term.stop();
    first.core.stop();
    first.core.o.prefs.flush();
    tmux.sessions.clear(); // the TUI died while the runner was away
    const adapter = new TermAdapter();
    adapter.addStored("s1", [prompt("m1")]);
    const second = setup({ tmux, adapter, prefsFile: first.prefsFile });
    await second.term.readopt();
    await second.live.queue.restore();
    expect(state(second.core, "claude:s1")).toMatchObject({ queueHeld: true, queueHeldBy: "restart" });
    await second.live.queue.resume("claude:s1");
    await until(() => adapter.drivers[0]?.sent.includes("waits") === true);
  });

  test("a queue on a TUI that outlived the restart stays held for it; an untouched new session's queue too", async () => {
    const tmux = new FakeTmux();
    const first = setup({ tmux });
    const dir = mkdtempSync(join(tmpdir(), "tether-proj-"));
    const { sessionId } = await first.live.newSession({ harness: "claude", projectPath: dir, model: "haiku", terminal: true });
    await first.live.send(sessionId, "first words");
    first.term.stop();
    first.core.stop();
    first.core.o.prefs.flush();
    const second = setup({ tmux, adapter: new TermAdapter(), prefsFile: first.prefsFile });
    await second.term.readopt();
    await second.live.queue.restore();
    expect(state(second.core, sessionId)).toMatchObject({ mode: "terminal", queueHeld: true, queueHeldBy: "terminal", queue: [{ text: "first words" }] });
  });

  test("a prompt typed in a new TUI that never reached the store: Back to Tether starts the session, it doesn't resume nothing", async () => {
    const { adapter, core, live, term } = setup();
    const dir = mkdtempSync(join(tmpdir(), "tether-proj-"));
    const { sessionId } = await live.newSession({ harness: "claude", projectPath: dir, terminal: true });
    term.report({ sessionId, event: "UserPromptSubmit" });
    await term.end(sessionId);
    expect(state(core, sessionId).mode).toBe("live");
    expect(adapter.drivers.length).toBe(1);
    expect(adapter.resumed).toEqual([]);
  });

  test("/exit typed in a TUI nobody used: its store holds only that, so the session never was", async () => {
    const { adapter, core, live, tmux } = setup();
    const dir = mkdtempSync(join(tmpdir(), "tether-proj-"));
    const { sessionId } = await live.newSession({ harness: "claude", projectPath: dir, terminal: true });
    adapter.addStored("new-1", [prompt("m1", "/exit")], { projectPath: dir });
    adapter.neverStarted = async () => true;
    tmux.sessions.clear();
    await until(() => !core.sessions.has(sessionId));
  });

  test("reopened after leaving memory while its TUI runs, with only /exit stored: its TUI going still drops it", async () => {
    const { adapter, core, live, tmux } = setup();
    const dir = mkdtempSync(join(tmpdir(), "tether-proj-"));
    const { sessionId } = await live.newSession({ harness: "claude", projectPath: dir, terminal: true });
    adapter.addStored("new-1", [prompt("m1", "/exit")], { projectPath: dir });
    adapter.idTaken = async (id) => id === "new-1";
    adapter.neverStarted = async () => true;
    const s = core.sessions.get(sessionId)!;
    s.rebuilt = true;
    await live.current(s);
    expect(s.fresh).toBe(false);
    expect(core.book.get(sessionId)).toBeDefined();
    tmux.sessions.clear();
    // Dropped from the lists, not only from memory.
    await until(() => !core.book.get(sessionId));
  });

  test("a new TUI where only a local command was typed (/hooks): no list shows its store, yet Back to Tether and the next terminal resume it", async () => {
    const { adapter, core, live, term } = setup();
    const dir = mkdtempSync(join(tmpdir(), "tether-proj-"));
    const { sessionId } = await live.newSession({ harness: "claude", projectPath: dir, terminal: true });
    expect(adapter.launches[0]!.opts.fresh).toBe(true);
    // As Claude does: the store holds /hooks and its output, no list shows it (sessionInfo has nothing
    // to name it by), and the id is taken: --session-id is refused ("already in use").
    adapter.idTaken = async (id) => id === "new-1";
    adapter.neverStarted = async () => true;
    expect(await adapter.sessionInfo("new-1")).toBeUndefined();
    await term.end(sessionId);
    expect(state(core, sessionId).mode).toBe("live");
    expect(state(core, sessionId).error).toBeUndefined();
    expect(adapter.drivers.length).toBe(1);
    expect(adapter.resumed).toEqual(["new-1"]);
    expect(core.sessions.get(sessionId)!.fresh).toBe(false);
    // The terminal again: --resume, not a second --session-id that exits at once.
    const before = adapter.launches.length;
    await term.open({ sessionId, attachId: "a2", cols: 80, rows: 24 });
    expect(adapter.launches.slice(before).filter((l) => l.opts.fresh !== undefined).map((l) => l.opts.fresh)).toEqual([false]);
  });

  test("a /hooks-only session back in Tether opens again after leaving memory, and resumes", async () => {
    const { adapter, core, live, term } = setup();
    const dir = mkdtempSync(join(tmpdir(), "tether-proj-"));
    const { sessionId } = await live.newSession({ harness: "claude", projectPath: dir, terminal: true });
    adapter.idTaken = async (id) => id === "new-1";
    adapter.neverStarted = async () => true;
    await term.end(sessionId);
    expect(state(core, sessionId).mode).toBe("live");
    // It leaves memory (idle, unwatched): no list shows its store, but it isn't gone.
    await core.sessions.get(sessionId)!.driver?.close?.();
    core.sessions.delete(sessionId);
    // And the next look at the store drops its row: no list shows a store holding only /hooks.
    core.book.remove([sessionId]);
    const again = await core.open(sessionId);
    expect(again.summary.nativeId).toBe("new-1");
    const resumedBefore = adapter.resumed.length;
    await live.send(sessionId, "go on");
    expect(adapter.resumed.slice(resumedBefore)).toEqual(["new-1"]);
  });

  test("a new TUI that exits with a message waiting stays, to start when you send", async () => {
    const { core, live, tmux } = setup();
    const dir = mkdtempSync(join(tmpdir(), "tether-proj-"));
    const { sessionId } = await live.newSession({ harness: "claude", projectPath: dir, terminal: true });
    await live.send(sessionId, "keep me");
    tmux.sessions.clear();
    await until(() => state(core, sessionId).mode === "stored");
    await Bun.sleep(40);
    expect(core.sessions.has(sessionId)).toBe(true);
    expect(state(core, sessionId).queue.map((m) => m.text)).toEqual(["keep me"]);
  });

  test("a message waiting, a store with only local commands, /exit: it resumes (the id is taken), and the row stays", async () => {
    const { adapter, core, live, tmux } = setup();
    const dir = mkdtempSync(join(tmpdir(), "tether-proj-"));
    const { sessionId } = await live.newSession({ harness: "claude", projectPath: dir, terminal: true });
    await live.send(sessionId, "keep me");
    adapter.addStored("new-1", [prompt("m1", "/exit")], { projectPath: dir });
    adapter.neverStarted = async () => true;
    tmux.sessions.clear();
    await until(() => state(core, sessionId).mode === "stored");
    await Bun.sleep(40);
    expect(core.sessions.get(sessionId)!.fresh).toBe(false);
    await live.queue.resume(sessionId);
    await until(() => adapter.drivers[0]?.sent.includes("keep me") === true);
    expect(adapter.resumed).toContain("new-1");
  });

  test("/clear on a new TUI with a message waiting, a store with only local commands: Resume resumes the old one", async () => {
    const { adapter, core, live, term } = setup();
    const dir = mkdtempSync(join(tmpdir(), "tether-proj-"));
    const { sessionId } = await live.newSession({ harness: "claude", projectPath: dir, terminal: true });
    await live.send(sessionId, "keep me");
    adapter.addStored("new-1", [prompt("m1", "/clear")], { projectPath: dir });
    adapter.neverStarted = async () => true;
    term.report({ sessionId, event: "SessionStart", nativeId: "00000009-0000-4000-8000-000000000000", source: "clear" });
    await until(() => state(core, sessionId).mode === "stored");
    await until(() => !core.sessions.get(sessionId)!.fresh);
    await live.queue.resume(sessionId);
    await until(() => adapter.drivers[0]?.sent.includes("keep me") === true);
    expect(adapter.resumed).toContain("new-1");
  });

  test("/resume onto a live session with a message queued: it waits for Back to Tether, then goes", async () => {
    const { adapter, core, live, term } = setup();
    const next = "00000009-0000-4000-8000-000000000000";
    adapter.addStored("s1", [prompt("m1")]);
    adapter.addStored(next, [prompt("m2")]);
    const B = `claude:${next}`;
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    adapter.script = () => [ask("Write", { file_path: "/p/a" }), say("a1", "ok"), idle];
    void live.send(B, "write it").catch(() => {});
    await until(() => core.sessions.get(B)?.state.requests.length === 1);
    await live.queue.add(B, "after", []);
    term.report({ sessionId: "claude:s1", event: "SessionStart", nativeId: next, source: "resume" });
    await until(() => state(core, B).mode === "terminal");
    expect(state(core, B)).toMatchObject({ queueHeld: true, queueHeldBy: "terminal", queue: [{ text: "after" }] });
    await term.end(B);
    await until(() => state(core, B).queue.length === 0);
    expect(adapter.drivers.at(-1)!.sent).toContain("after");
  });

  test("a subagent's hook doesn't change the session's mode", async () => {
    const { adapter, core, term } = setup();
    adapter.addStored("s1", []);
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    const before = state(core, "claude:s1").permissionMode;
    term.report({ sessionId: "claude:s1", event: "PreToolUse", permissionMode: "bypassPermissions", agentId: "ag1" });
    expect(state(core, "claude:s1").permissionMode).toBe(before);
    term.report({ sessionId: "claude:s1", event: "PreToolUse", permissionMode: "plan" });
    expect(state(core, "claude:s1").permissionMode).toBe("plan");
  });

  test("a queued message going out as a handoff takes over goes back to the front, as it was", async () => {
    const { adapter, core, live, term } = setup();
    adapter.addStored("s1", []);
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    await expect(live.send("claude:s1", "one", [], { queued: true })).rejects.toThrow(/open in the terminal/);
    expect(state(core, "claude:s1").queue).toEqual([]);
  });

  test("Back to Tether leaves copy mode first, and vim's NORMAL mode gets the keys, not /exit", async () => {
    const tmux = new FakeTmux();
    const adapter = new TermAdapter();
    adapter.quitAtPrompt = [{ text: "/bye" }];
    const { term } = setup({ tmux, adapter });
    adapter.addStored("s1", []);
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    tmux.screens.set("t-claude-s1", "IDLE VIM BOX:");
    await term.end("claude:s1");
    expect(tmux.left).toEqual(["t-claude-s1"]);
    expect(tmux.typed.map(([, t]) => t)).toEqual(["/exit"]);
  });
});

describe("a runner restart", () => {
  test("terminals outlive the runner and the next one readopts them, new sessions included", async () => {
    const tmux = new FakeTmux();
    const first = setup({ tmux });
    first.adapter.addStored("s1", []);
    await first.term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    const dir = mkdtempSync(join(tmpdir(), "tether-proj-"));
    await first.live.newSession({ harness: "claude", projectPath: dir, terminal: true });
    first.term.stop();
    first.core.stop();
    expect(FakePty.all.at(-1)!.closed).toBe(true); // browsers' PTYs end with the runner
    expect(tmux.sessions.size).toBe(2); // the TUIs don't

    const adapter = new TermAdapter();
    adapter.addStored("s1", []);
    const second = setup({ tmux, adapter, prefsFile: first.prefsFile });
    await second.term.readopt();
    expect(state(second.core, "claude:s1")).toMatchObject({ mode: "terminal", terminal: { kind: "handoff" } });
    expect(state(second.core, "claude:new-1")).toMatchObject({ mode: "terminal" });
    // No status inferred: "Driving in the terminal". Hooks keep working, and Back to Tether too.
    expect(state(second.core, "claude:s1").status).toBe("idle");
    second.term.report({ sessionId: "claude:s1", event: "PermissionRequest", toolName: "Write" });
    expect(state(second.core, "claude:s1").status).toBe("waiting");
    await second.term.end("claude:s1");
    expect(state(second.core, "claude:s1").mode).toBe("live");
  });
});

describe("shared (Codex, P4 seam)", () => {
  test("the TUI joins the live thread: nothing changes mode, the driver keeps going, Back only quits the TUI", async () => {
    const adapter = new TermAdapter({ terminal: "shared", canSteer: true });
    const { core, live, term, tmux, modes } = setup({ adapter });
    adapter.addStored("s1", []);
    // A stored session: opening the shared TUI makes it live first (it joins the live thread).
    await term.open({ sessionId: "claude:s1", attachId: "a0", cols: 80, rows: 24 });
    expect(state(core, "claude:s1").mode).toBe("live");
    expect(adapter.drivers.length).toBe(1);
    term.detach(["a0"]);
    await live.send("claude:s1", "hello");
    adapter.script = () => [say("a2", "still going")];
    void live.send("claude:s1", "more").catch(() => {});
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    expect(adapter.drivers[0]!.closed).toBe(false);
    expect(state(core, "claude:s1")).toMatchObject({ mode: "live", terminal: { kind: "shared" } });
    expect(adapter.launches[0]!.opts.report).toBeUndefined();
    // Hooks don't drive a shared session's status (the driver does).
    term.report({ sessionId: "claude:s1", event: "Stop" });
    expect(state(core, "claude:s1").status).toBe("running");
    // Detaching leaves it running.
    term.detach(["a1"]);
    expect(tmux.sessions.size).toBe(1);
    await term.end("claude:s1");
    expect(tmux.sessions.size).toBe(0);
    expect(state(core, "claude:s1").terminal).toBeUndefined();
    expect(state(core, "claude:s1").mode).toBe("live");
    expect(modes).toEqual(["stored->live"]);
  });
});

describe("project shells", () => {
  test("shells belong to the project, number up, persist without viewers, and close", async () => {
    const { term, tmux } = setup();
    const dir = mkdtempSync(join(tmpdir(), "tether-proj-"));
    const a = await term.newShell(dir, 100, 30);
    const b = await term.newShell(dir);
    expect([a.n, b.n]).toEqual([1, 2]);
    expect(tmux.sessions.get(a.id)).toMatchObject({ kind: "shell", projectPath: dir, argv: ["sh"], cols: 100, rows: 30 });
    expect((await term.listShells(dir)).map((s) => s.id)).toEqual([a.id, b.id]);
    expect(await term.listShells(mkdtempSync(join(tmpdir(), "tether-other-")))).toEqual([]);
    await term.open({ shellId: a.id, attachId: "x1", cols: 80, rows: 24 });
    term.detach(["x1"]);
    expect(tmux.sessions.has(a.id)).toBe(true);
    await term.closeShell(a.id);
    expect((await term.listShells(dir)).map((s) => s.n)).toEqual([2]);
    await expect(term.open({ shellId: a.id, attachId: "x2", cols: 80, rows: 24 })).rejects.toThrow(/closed/);
    // The next one takes the next number.
    expect((await term.newShell(dir)).n).toBe(3);
  });
});

test("the TUI's permission mode (Shift+Tab there) comes with every hook: shown, refused from Tether, kept for Back to Tether", async () => {
  const { adapter, core, live, term } = setup();
  adapter.addStored("s1", []);
  await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
  term.report({ sessionId: "claude:s1", event: "UserPromptSubmit", nativeId: "s1", permissionMode: "acceptEdits" });
  expect(state(core, "claude:s1").permissionMode).toBe("acceptEdits");
  expect(core.o.prefs.get("claude:s1").permissionMode).toBe("acceptEdits");
  await expect(live.setPermissionMode("claude:s1", "default")).rejects.toThrow("open in the terminal");
  expect(state(core, "claude:s1").permissionMode).toBe("acceptEdits");
});

describe("review round 9", () => {
  const S = "claude:s1";
  /** a stored session with its TUI up, in `mode`, and a fake store of mode entries */
  const inTui = async (mode: string, entries: { mode?: string; entries: number } = { entries: 3, mode }) => {
    const x = setup();
    const store = { ...entries };
    x.adapter.storedMode = async () => store;
    x.adapter.addStored("s1", []);
    await x.core.subscribe(S);
    await x.live.setPermissionMode(S, mode);
    await x.term.open({ sessionId: S, attachId: "a1", cols: 80, rows: 24 });
    return { ...x, store };
  };

  /** The runner stops; `meanwhile` is what happens before the next one starts. */
  const restarted = async (x: Awaited<ReturnType<typeof inTui>>, meanwhile: () => void) => {
    x.term.stop();
    x.core.stop();
    x.core.o.prefs.flush();
    meanwhile();
    const adapter = new TermAdapter();
    adapter.addStored("s1", []);
    adapter.storedMode = async () => x.store;
    const next = setup({ tmux: x.tmux, adapter, prefsFile: x.prefsFile });
    await next.term.readopt();
    return next;
  };

  test("the TUI tightened and quit while the runner was away: the store's newest entry stands", async () => {
    const x = await inTui("acceptEdits");
    expect(x.core.o.prefs.get(S).tui).toEqual({ entries: 3 });
    const next = await restarted(x, () => {
      x.store.mode = "default";
      x.store.entries = 4;
      x.tmux.sessions.clear();
    });
    expect(state(next.core, S)).toMatchObject({ mode: "stored", permissionMode: "default" });
    expect(next.core.o.prefs.get(S)).toMatchObject({ permissionMode: "default" });
    expect(next.core.o.prefs.get(S).tui).toBeUndefined();
    await next.live.send(S, "go on");
    expect(next.adapter.drivers[0]!.opts?.permissionMode).toBe("default");
  });

  test("gone while the runner was away with no entry of its own: at most default, plan stays plan", async () => {
    const a = await inTui("acceptEdits", { entries: 3, mode: "acceptEdits" });
    const next = await restarted(a, () => a.tmux.sessions.clear());
    expect(next.core.o.prefs.get(S).permissionMode).toBe("default");
    const b = await inTui("plan", { entries: 3, mode: "plan" });
    const again = await restarted(b, () => b.tmux.sessions.clear());
    expect(again.core.o.prefs.get(S).permissionMode).toBe("plan");
  });

  test("gone while the runner was away, its entry looser than last seen: never looser than that either", async () => {
    const x = await inTui("default");
    const next = await restarted(x, () => {
      x.store.mode = "acceptEdits";
      x.store.entries = 4;
      x.tmux.sessions.clear();
    });
    expect(next.core.o.prefs.get(S).permissionMode).toBe("default");
  });

  test("a TUI that outlived the restart keeps the baseline of its start", async () => {
    const x = await inTui("acceptEdits");
    const next = await restarted(x, () => {
      x.store.mode = "default";
      x.store.entries = 4;
    });
    expect(state(next.core, S).mode).toBe("terminal");
    expect(next.core.o.prefs.get(S).tui).toEqual({ entries: 3 });
    next.tmux.sessions.clear();
    await until(() => state(next.core, S).mode === "stored");
    expect(state(next.core, S).permissionMode).toBe("default");
    expect(next.core.o.prefs.get(S).tui).toBeUndefined();
  });

  test("Back to Tether says it's going back until the mode changes, then all at once", async () => {
    const { adapter, core, term } = await inTui("default");
    const resume = adapter.resume.bind(adapter);
    const seen: unknown[] = [];
    adapter.resume = async (...a: Parameters<typeof resume>) => (seen.push(state(core, S).terminal), resume(...a));
    await term.end(S);
    expect(seen).toEqual([{ kind: "handoff", returning: true }]);
    expect(state(core, S).mode).toBe("live");
    expect(state(core, S).terminal).toBeUndefined();
  });

  test("a session from outside Tether launches on what was set in Tether only", async () => {
    const { adapter, core, term } = setup();
    adapter.addStored("s1", []);
    await core.subscribe(S);
    core.sessions.get(S)!.setState({ model: "shown-default", permissionMode: "acceptEdits" });
    await term.open({ sessionId: S, attachId: "a1", cols: 80, rows: 24 });
    expect(adapter.launches[0]!.opts).toEqual({ fresh: false, report: undefined });
  });

  test("Shift+Tab with no hook after it: the mode on the status line goes with Back, and shows before it", async () => {
    const { adapter, core, term, tmux } = await inTui("acceptEdits");
    tmux.screens.set("t-claude-s1", "IDLE MODE:default");
    await until(() => state(core, S).permissionMode === "default");
    expect(core.o.prefs.get(S).permissionMode).toBe("default");
    await term.end(S);
    expect(adapter.drivers.at(-1)!.opts.permissionMode).toBe("default");
  });

  test("Shift+Tab just before Back: read off the screen as it quits", async () => {
    const { adapter, term, tmux } = await inTui("acceptEdits");
    tmux.screens.set("t-claude-s1", "IDLE MODE:default");
    await term.end(S);
    expect(adapter.drivers.at(-1)!.opts.permissionMode).toBe("default");
  });

  test("the entry Claude wrote as it exited counts, one from before this TUI doesn't", async () => {
    const a = await inTui("default", { entries: 3, mode: "acceptEdits" });
    a.term.report({ sessionId: S, event: "PreToolUse", permissionMode: "default" });
    await a.term.end(S);
    expect(a.adapter.drivers.at(-1)!.opts.permissionMode).toBe("default");
    const b = await inTui("acceptEdits");
    Object.assign(b.store, { entries: 4, mode: "plan" });
    await b.term.end(S);
    expect(b.adapter.drivers.at(-1)!.opts.permissionMode).toBe("plan");
  });

  test("screen and store differ: the tighter", async () => {
    const { adapter, term, tmux, store } = await inTui("acceptEdits");
    tmux.screens.set("t-claude-s1", "ODD MODE:default");
    term.report({ sessionId: S, event: "PreToolUse", permissionMode: "default" });
    Object.assign(store, { entries: 4, mode: "acceptEdits" });
    await term.end(S);
    expect(adapter.drivers.at(-1)!.opts.permissionMode).toBe("default");
  });

  test("a killed TUI, neither screen nor store knows: at most default; plan stays", async () => {
    for (const [from, to] of [["bypassPermissions", "default"], ["acceptEdits", "default"], ["plan", "plan"]] as const) {
      const { core, tmux } = await inTui(from);
      tmux.sessions.clear();
      await until(() => state(core, S).mode === "stored");
      expect(state(core, S).permissionMode).toBe(to);
      expect(core.o.prefs.get(S).permissionMode).toBe(to);
    }
  });

  test("background shells on the status line reach the state, for the question", async () => {
    const { core, tmux } = await inTui("default");
    tmux.screens.set("t-claude-s1", "IDLE BG");
    await until(() => state(core, S).terminal?.background === true);
    tmux.screens.set("t-claude-s1", "IDLE");
    await until(() => !state(core, S).terminal?.background);
  });

  test("/clear in a session started in the terminal: once its store has it, a message resumes it", async () => {
    const { adapter, core, live, term } = setup();
    const dir = mkdtempSync(join(tmpdir(), "tether-proj-"));
    const { sessionId } = await live.newSession({ harness: "claude", projectPath: dir, terminal: true });
    adapter.addStored("new-1", [{ id: "m1", role: "user", ts: 1, parts: [{ type: "text", text: "hello" }] }], { projectPath: dir });
    const next = "00000009-0000-4000-8000-000000000000";
    term.report({ sessionId, event: "SessionStart", nativeId: next, source: "clear" });
    await until(() => state(core, sessionId).mode === "stored");
    await until(() => !core.sessions.get(sessionId)!.fresh);
    await live.send(sessionId, "still there?");
    expect(adapter.resumed).toContain("new-1");
  });

  test("a resume that fails on Back to Tether leaves the queue paused, with Resume", async () => {
    const { adapter, core, live, term } = await inTui("default");
    await live.send(S, "later");
    adapter.startError = "boom";
    await term.end(S);
    expect(state(core, S)).toMatchObject({ mode: "stored", error: "boom", queueHeld: true, queueHeldBy: "stopped" });
    adapter.startError = undefined;
    await live.queue.resume(S);
    await until(() => state(core, S).queue.length === 0);
    expect(adapter.drivers.length).toBe(1);
  });
});

describe("keys reach the program from copy mode", () => {
  const LEAVE = "\x1b[59990~";
  const keys = (s: string) => encodeChunk(new TextEncoder().encode(s));
  const shell = async () => {
    const { term } = setup();
    const sh = await term.newShell(PROJ);
    await term.open({ shellId: sh.id, attachId: "a1", cols: 80, rows: 24 });
    const pty = FakePty.all.at(-1)!;
    pty.written.length = 0;
    return { term, pty };
  };

  test("typing leaves it first, in one write; scrolling keys and what the terminal says by itself don't", async () => {
    const { term, pty } = await shell();
    term.input("a1", keys("x"));
    term.input("a1", keys("\r"));
    // Esc too: it reaches the program, so it stops a Claude turn while scrolled back.
    term.input("a1", keys("\x1b"));
    expect(pty.written).toEqual([`${LEAVE}x`, `${LEAVE}\r`, `${LEAVE}\x1b`]);
    pty.written.length = 0;
    for (const k of ["\x1b[A", "\x1b[5~", "\x1b[I", "\x1b[<64;1;1M"]) term.input("a1", keys(k));
    expect(pty.written).toEqual(["\x1b[A", "\x1b[5~", "\x1b[I", "\x1b[<64;1;1M"]);
  });

  test("the key bar says so itself: its arrows leave too, and so does its Esc", async () => {
    const { term, pty } = await shell();
    term.input("a1", keys("\x1b[A"), { leave: true });
    term.input("a1", keys("\x1b"), { leave: true });
    expect(pty.written).toEqual([`${LEAVE}\x1b[A`, `${LEAVE}\x1b`]);
  });

  test("a swipe's notches go as one-line keys", async () => {
    const { term, pty } = await shell();
    term.input("a1", keys("\x1b[<64;1;1M\x1b[<64;1;1M"), { swipe: true });
    term.input("a1", keys("\x1b[<65;1;1M"), { swipe: true });
    expect(pty.written).toEqual(["\x1b[59991~\x1b[59991~", "\x1b[59992~"]);
  });
});

describe("a harness Tether always tells its model and effort (Adapter.unset)", () => {
  const OPUS = { model: "claude-opus-5-5", effort: "medium" };
  const claudeLike = (known: StartOpts = {}) => {
    const a = new TermAdapter();
    a.unset = OPUS;
    a.sessionDefaults = known;
    return setup({ adapter: a });
  };
  const said = (a: { drivers: { opts: StartOpts }[] }) => a.drivers.at(-1)!.opts;

  test("a new session with nothing chosen shows and runs Opus at medium, saved as nothing chosen", async () => {
    const { adapter, core, live } = claudeLike();
    const { sessionId: id } = await live.newSession({ harness: "claude", projectPath: tmpdir(), permissionMode: "default" });
    expect(state(core, id)).toMatchObject(OPUS);
    expect(said(adapter)).toMatchObject(OPUS);
    expect(core.o.prefs.get(id).model).toBeUndefined();
    expect(core.o.prefs.get(id).effort).toBeUndefined();
  });

  test("each is on its own: a chosen model keeps it and gets medium; a chosen effort keeps it and gets Opus", async () => {
    const { adapter, live } = claudeLike();
    await live.newSession({ harness: "claude", projectPath: tmpdir(), model: "haiku" });
    expect(said(adapter)).toMatchObject({ model: "haiku", effort: "medium" });
    await live.newSession({ harness: "claude", projectPath: tmpdir(), effort: "low" });
    expect(said(adapter)).toMatchObject({ model: OPUS.model, effort: "low" });
  });

  test("a new session started in the terminal gets them too", async () => {
    const { adapter, core, live } = claudeLike();
    const { sessionId: id } = await live.newSession({ harness: "claude", projectPath: mkdtempSync(join(tmpdir(), "tether-proj-")), terminal: true });
    expect(adapter.launches[0]!.opts).toMatchObject({ fresh: true, ...OPUS });
    expect(state(core, id)).toMatchObject(OPUS);
  });

  test("a rebuilt blank session comes back on them", async () => {
    const { adapter, core, live } = claudeLike();
    const { sessionId: id } = await live.newSession({ harness: "claude", projectPath: tmpdir() });
    await live.release(core.sessions.get(id)!);
    core.dropFresh(core.sessions.get(id)!);
    expect((await core.open(id)).state).toMatchObject(OPUS);
    await live.send(id, "hi");
    expect(said(adapter)).toMatchObject(OPUS);
  });

  test("a stored session the store says nothing about shows them, and its resume and TUI are told", async () => {
    const { adapter, core, term } = claudeLike();
    adapter.addStored("s1", []);
    expect((await core.open("claude:s1")).state).toMatchObject(OPUS);
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    expect(adapter.launches[0]!.opts).toMatchObject(OPUS);
    await term.end("claude:s1");
    expect(said(adapter)).toMatchObject(OPUS);
  });

  test("what the store knows stays: a stored Haiku session stays Haiku, at the store's effort, in Tether and in its TUI", async () => {
    const { adapter, core, term } = claudeLike({ model: "claude-haiku-5-5", effort: "low" });
    adapter.addStored("s1", []);
    expect((await core.open("claude:s1")).state).toMatchObject({ model: "claude-haiku-5-5", effort: "low" });
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    expect(adapter.launches[0]!.opts).toMatchObject({ model: "claude-haiku-5-5", effort: "low" });
    await term.end("claude:s1");
    expect(said(adapter)).toMatchObject({ model: "claude-haiku-5-5", effort: "low" });
  });

  test("a known model with an unknown effort keeps the model and gets medium", async () => {
    const { adapter, core, live } = claudeLike({ model: "claude-haiku-5-5" });
    adapter.addStored("s1", []);
    expect((await core.open("claude:s1")).state).toMatchObject({ model: "claude-haiku-5-5", effort: "medium" });
    await live.send("claude:s1", "hi");
    expect(said(adapter)).toMatchObject({ model: "claude-haiku-5-5", effort: "medium" });
  });

  test("a resume goes by the store as it is now, not as it was when the session opened", async () => {
    const { adapter, core, live } = claudeLike({ model: "claude-haiku-5-5" });
    adapter.addStored("s1", []);
    await core.open("claude:s1");
    adapter.sessionDefaults = { model: "claude-sonnet-5-5", effort: "high" };
    await live.send("claude:s1", "hi");
    expect(said(adapter)).toMatchObject({ model: "claude-sonnet-5-5", effort: "high" });
    expect(state(core, "claude:s1")).toMatchObject({ model: "claude-sonnet-5-5", effort: "high" });
  });

  test("what you set in Tether beats the store, and a mode is never filled in", async () => {
    const { adapter, core, live } = claudeLike({ model: "claude-haiku-5-5", effort: "low", permissionMode: "acceptEdits" });
    adapter.addStored("s1", []);
    await core.open("claude:s1");
    await live.setModel("claude:s1", "sonnet");
    await live.setEffort("claude:s1", "high");
    await live.send("claude:s1", "hi");
    expect(said(adapter).model).toBe("sonnet");
    expect(said(adapter).effort).toBe("high");
    expect(said(adapter).permissionMode).toBeUndefined();
  });

  test("a Default picked before it went (a saved one, or from an old page) is nothing chosen", async () => {
    const { adapter, core, live } = claudeLike();
    adapter.addStored("s1", []);
    core.o.prefs.set("claude:s1", { projectPath: tmpdir(), model: "default" });
    expect((await core.open("claude:s1")).state.model).toBe(OPUS.model);
    await live.send("claude:s1", "hi");
    expect(said(adapter).model).toBe(OPUS.model);
    await live.setModel("claude:s1", "default");
    expect(adapter.drivers.at(-1)!.settings.model).toBe(OPUS.model);
    expect(state(core, "claude:s1").model).toBe(OPUS.model);
  });

  test("a model and effort picked in the TUI go on after it exits, over what was set in Tether", async () => {
    const { adapter, core, term } = claudeLike();
    adapter.addStored("s1", []);
    core.o.prefs.set("claude:s1", { projectPath: tmpdir(), model: "haiku", effort: "low" });
    await core.open("claude:s1");
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    adapter.write("s1", [{ id: "a", role: "assistant", ts: 2, model: "claude-sonnet-5-5", parts: [{ type: "text", text: "hi" }] }]);
    adapter.sessionDefaults = { model: "claude-sonnet-5-5", effort: "high" };
    await term.end("claude:s1");
    expect(said(adapter)).toMatchObject({ model: "claude-sonnet-5-5", effort: "high" });
    expect(core.o.prefs.get("claude:s1")).toMatchObject({ model: "claude-sonnet-5-5", effort: "high" });
  });

  test("no answer in the TUI: what's set in Tether stands, whatever the store's last answer says", async () => {
    const { adapter, core, term } = claudeLike({ model: "claude-sonnet-5-5", effort: "high" });
    adapter.addStored("s1", [{ id: "a", role: "assistant", ts: 2, model: "claude-sonnet-5-5", parts: [{ type: "text", text: "hi" }] }]);
    core.o.prefs.set("claude:s1", { projectPath: tmpdir(), model: "haiku", effort: "low" });
    await core.open("claude:s1");
    await core.subscribe("claude:s1");
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    await term.end("claude:s1");
    expect(said(adapter)).toMatchObject({ model: "haiku", effort: "low" });
  });

  test("a harness without it starts on what was chosen, nothing more", async () => {
    const { adapter, core, live } = setup();
    const { sessionId: id } = await live.newSession({ harness: "claude", projectPath: tmpdir() });
    expect(said(adapter).model).toBeUndefined();
    expect(said(adapter).effort).toBeUndefined();
    expect(state(core, id).model).toBeUndefined();
  });
});


describe("terminal provider costs, per TUI", () => {
  const usd = (n: number) => ({ usd: n, estimated: true, complete: true });
  const tuiOf = (tmux: FakeTmux, id: string) => [...tmux.sessions.values()].find((t) => t.sessionId === id)!.name;
  async function on(id: string, o: { costs?: CostLedger; reuse?: ReturnType<typeof setup> } = {}) {
    const t = o.reuse ?? setup({ costs: o.costs ?? new CostLedger() });
    const native = id.slice(7);
    if (!t.core.sessions.get(id)) t.adapter.addStored(native, [{ id: "m1", role: "user", ts: 1, parts: [{ type: "text", text: "hi" }] }]);
    await t.core.subscribe(id);
    await t.term.open({ sessionId: id, attachId: `a-${Math.random()}`, cols: 80, rows: 24 });
    return t;
  }
  // As real hooks do: naming the TUI (its tmux name) that reported.
  const clear = async (t: ReturnType<typeof setup>, launch: string, next: string) => {
    const tui = [...t.tmux.sessions.values()].find((x) => x.kind === "tui")?.name;
    t.term.report({ sessionId: launch, ...(tui ? { tui } : {}), event: "SessionStart", nativeId: next.slice(7), source: "clear" });
    await until(() => t.core.sessions.get(next)?.state.mode === "terminal");
  };
  const ended = async (t: ReturnType<typeof setup>, id: string) => {
    t.tmux.sessions.clear();
    await until(() => t.core.sessions.get(id)?.state.mode !== "terminal");
  };

  test("a lease's running totals replace one another on the session the TUI is on", async () => {
    const costs = new CostLedger();
    const t = await on("claude:c1", { costs });
    const tui = tuiOf(t.tmux, "claude:c1");
    for (const n of [0.01, 0.03, 0.03]) t.term.terminalCost({ sessionId: "claude:c1", tui, lease: "l1", cost: usd(n) });
    expect(costs.get("claude:c1")).toMatchObject({ usd: 0.03 });
    expect(t.tmux.sessions.get(tui)!.costLeases).toEqual(["l1"]);
    expect(() => t.term.terminalCost({ sessionId: "claude:c1", tui, lease: "l2", cost: { usd: -1 } })).toThrow();
  });

  test("A: a terminal that ended keeps its spend; /clear in the next terminal on the session moves only that one's", async () => {
    const costs = new CostLedger();
    const t = await on("claude:a1", { costs });
    const first = tuiOf(t.tmux, "claude:a1");
    t.term.terminalCost({ sessionId: "claude:a1", tui: first, lease: "old", cost: usd(5) });
    await ended(t, "claude:a1");
    await on("claude:a1", { reuse: t });
    const second = tuiOf(t.tmux, "claude:a1");
    t.term.terminalCost({ sessionId: "claude:a1", tui: second, lease: "new", cost: usd(1) });
    const next = "claude:00000011-0000-4000-8000-000000000000";
    await clear(t, "claude:a1", next);
    expect(costs.get("claude:a1")).toMatchObject({ usd: 5 });
    expect(costs.get(next)).toMatchObject({ usd: 1 });
    // The new TUI's later report replaces its one total there.
    t.term.terminalCost({ sessionId: "claude:a1", tui: second, lease: "new", cost: usd(2) });
    expect(costs.get(next)).toMatchObject({ usd: 2 });
    expect(costs.get("claude:a1")).toMatchObject({ usd: 5 });
  });

  test("B: an old /clear doesn't send the next terminal's spend to where that one went; its own /clear counts once", async () => {
    const costs = new CostLedger();
    const t = await on("claude:b1", { costs });
    const y = "claude:00000021-0000-4000-8000-000000000000", z = "claude:00000022-0000-4000-8000-000000000000";
    const tuiOf0 = tuiOf(t.tmux, "claude:b1");
    t.term.terminalCost({ sessionId: "claude:b1", tui: tuiOf0, lease: "l1", cost: usd(3) });
    await clear(t, "claude:b1", y);
    expect(costs.get(y)).toMatchObject({ usd: 3 });
    await ended(t, y);
    await on("claude:b1", { reuse: t });
    const tui = tuiOf(t.tmux, "claude:b1");
    t.term.terminalCost({ sessionId: "claude:b1", tui, lease: "l2", cost: usd(1) });
    expect(costs.reportOf("claude:b1", terminalCostId(tui, "l2"))).toMatchObject({ usd: 1 });
    await clear(t, "claude:b1", z);
    t.term.terminalCost({ sessionId: "claude:b1", tui, lease: "l2", cost: usd(2) });
    // y was never used: when its TUI ended, its $3 went back to b1, where it was spent.
    expect([costs.reportOf("claude:b1", terminalCostId(tuiOf0, "l1"))?.usd, costs.holds(y, () => true), costs.get(z).usd]).toEqual([3, false, 2]);
  });

  test("an unused launch session dropped after /clear loses nothing: its TUI's totals went along", async () => {
    const costs = new CostLedger();
    const t = setup({ costs });
    const dir = mkdtempSync(join(tmpdir(), "tether-proj-"));
    t.adapter.neverStarted = async () => true;
    const { sessionId } = await t.live.newSession({ harness: "claude", projectPath: dir, terminal: true });
    const tui = tuiOf(t.tmux, sessionId);
    t.term.terminalCost({ sessionId, tui, lease: "l1", cost: usd(0.02) });
    const next = "claude:00000031-0000-4000-8000-000000000000";
    await clear(t, sessionId, next);
    await Bun.sleep(20);
    expect(t.core.book.all().sessions.some((r) => r.id === sessionId)).toBe(false);
    expect(costs.get(next)).toMatchObject({ usd: 0.02 });
    t.term.terminalCost({ sessionId, tui, lease: "l1", cost: usd(0.05) });
    expect(costs.get(next)).toMatchObject({ usd: 0.05 });
  });

  test("after a runner restart the readopted TUI's route (session and leases) comes from its tmux tags", async () => {
    const costs = new CostLedger();
    const t = await on("claude:r1", { costs });
    const tui = tuiOf(t.tmux, "claude:r1");
    t.term.terminalCost({ sessionId: "claude:r1", tui, lease: "l1", cost: usd(1) });
    const next = "claude:00000041-0000-4000-8000-000000000000";
    await clear(t, "claude:r1", next);
    const second = setup({ tmux: t.tmux, adapter: t.adapter, costs });
    await second.term.readopt();
    const later = "claude:00000042-0000-4000-8000-000000000000";
    await clear(second, "claude:r1", later);
    expect(costs.get(later)).toMatchObject({ usd: 1 });
    second.term.terminalCost({ sessionId: "claude:r1", tui, lease: "l1", cost: usd(4) });
    expect([costs.get(next).usd ?? 0, costs.get(later).usd]).toEqual([0, 4]);
  });

  test("/clear into a fresh session, then /exit before typing: the spend goes back to where it was made", async () => {
    const costs = new CostLedger();
    const t = await on("claude:q1", { costs });
    const tui = tuiOf(t.tmux, "claude:q1");
    t.term.terminalCost({ sessionId: "claude:q1", tui, lease: "l1", cost: usd(5) });
    const y = "claude:00000081-0000-4000-8000-000000000000";
    await clear(t, "claude:q1", y);
    expect(costs.get(y)).toMatchObject({ usd: 5 });
    await ended(t, y);
    await Bun.sleep(20);
    expect(t.core.book.all().sessions.some((r) => r.id === y)).toBe(false);
    expect(costs.get("claude:q1")).toMatchObject({ usd: 5 });
    expect(costs.holds(y, (id) => id.startsWith("terminal:"))).toBe(false);
    // A late report from the launcher lands there too.
    t.term.terminalCost({ sessionId: "claude:q1", tui, lease: "l1", cost: usd(6) });
    expect(costs.get("claude:q1")).toMatchObject({ usd: 6 });
  });

  test("/clear, a runner restart, then /exit: the costs go back to the session they were spent on, through discovery and another restart", async () => {
    const costs = new CostLedger();
    const t = await on("claude:r9", { costs });
    const tui = tuiOf(t.tmux, "claude:r9");
    t.term.terminalCost({ sessionId: "claude:r9", tui, lease: "l1", cost: usd(5) });
    const y = "claude:00000091-0000-4000-8000-000000000000";
    await clear(t, "claude:r9", y);
    // The runner stops and a new one starts: where the TUI was cleared from is in prefs.
    t.term.stop();
    t.core.o.prefs.flush();
    const second = setup({ tmux: t.tmux, adapter: t.adapter, costs, prefsFile: t.prefsFile });
    await second.term.readopt();
    await ended(second, y);
    await Bun.sleep(80);
    await second.core.discover();
    expect(costs.get("claude:r9")).toMatchObject({ usd: 5 });
    expect(costs.holds(y, () => true)).toBe(false);
    const third = setup({ adapter: t.adapter, costs, prefsFile: t.prefsFile });
    await third.core.discover();
    expect(third.core.book.all().sessions.find((r) => r.id === "claude:r9")?.cost).toMatchObject({ usd: 5 });
  });

  test("an unused launch session dropped at /clear, then /exit of the session it went to: nowhere to go back to, so it stays listed with its costs, after discovery and a restart", async () => {
    const costs = new CostLedger();
    const t = setup({ costs });
    const dir = mkdtempSync(join(tmpdir(), "tether-proj-"));
    t.adapter.neverStarted = async () => true;
    const { sessionId: launch } = await t.live.newSession({ harness: "claude", projectPath: dir, terminal: true });
    const tui = tuiOf(t.tmux, launch);
    t.term.terminalCost({ sessionId: launch, tui, lease: "l1", cost: usd(4) });
    const y = "claude:00000092-0000-4000-8000-000000000000";
    await clear(t, launch, y);
    await Bun.sleep(20);
    expect(t.core.book.all().sessions.some((r) => r.id === launch)).toBe(false);
    await ended(t, y);
    await Bun.sleep(80);
    await t.core.discover();
    expect(t.core.book.all().sessions.some((r) => r.id === y)).toBe(true);
    expect(costs.get(y)).toMatchObject({ usd: 4 });
    t.core.o.prefs.flush();
    const again = setup({ adapter: t.adapter, costs, prefsFile: t.prefsFile });
    await again.core.discover();
    expect(again.core.book.all().sessions.find((r) => r.id === y)?.cost).toMatchObject({ usd: 4 });
    // Four days on, past Recent's cutoff: still listed, as a pinned row would be.
    const later = setup({ adapter: t.adapter, costs, prefsFile: t.prefsFile, now: () => Date.now() + 4 * 24 * 60 * 60 * 1000 });
    await later.core.discover();
    expect(later.core.book.all().sessions.find((r) => r.id === y)?.cost).toMatchObject({ usd: 4 });
  });

  test("a pinned session used in a terminal, older than Recent, keeps its own row: never the orphan one", async () => {
    const costs = new CostLedger();
    const t = await on("claude:p7", { costs });
    const tui = tuiOf(t.tmux, "claude:p7");
    t.term.terminalCost({ sessionId: "claude:p7", tui, lease: "l1", cost: usd(2) });
    // As a new session used in its TUI was: blank in prefs, pinned, and now old.
    t.core.o.prefs.set("claude:p7", { blank: true, pinned: 1, pinnedRow: { title: "My pinned work", projectPath: PROJ, updatedAt: 1 } });
    t.core.o.prefs.flush();
    const later = setup({ adapter: t.adapter, costs, prefsFile: t.prefsFile, now: () => Date.now() + 4 * 24 * 60 * 60 * 1000 });
    await later.core.discover();
    const row = later.core.book.all().sessions.find((r) => r.id === "claude:p7");
    expect(row?.title).not.toBe("New session");
  });

  test("a new session used in its TUI is no longer blank in prefs once it's stored", async () => {
    const t = setup();
    const dir = mkdtempSync(join(tmpdir(), "tether-proj-"));
    const { sessionId } = await t.live.newSession({ harness: "claude", projectPath: dir, terminal: true });
    expect(t.core.o.prefs.get(sessionId).blank).toBe(true);
    t.adapter.addStored(sessionId.slice(7), [{ id: "m1", role: "user", ts: 1, parts: [{ type: "text", text: "real work" }] }], { projectPath: dir });
    t.adapter.neverStarted = async () => false;
    await ended(t, sessionId);
    expect(t.core.o.prefs.get(sessionId).blank).toBeUndefined();
  });

  test("a move that couldn't be saved is redone before the next report: one copy", async () => {
    const costs = new CostLedger();
    const t = await on("claude:m1", { costs });
    const tui = tuiOf(t.tmux, "claude:m1");
    t.term.terminalCost({ sessionId: "claude:m1", tui, lease: "l1", cost: usd(1) });
    const claim = costs.claimReport.bind(costs);
    costs.claimReport = () => { throw new Error("disk full"); };
    const next = "claude:00000051-0000-4000-8000-000000000000";
    await clear(t, "claude:m1", next);
    expect(costs.get("claude:m1")).toMatchObject({ usd: 1 });
    costs.claimReport = claim;
    t.term.terminalCost({ sessionId: "claude:m1", tui, lease: "l1", cost: usd(2) });
    expect([costs.get("claude:m1").usd ?? 0, costs.get(next).usd]).toEqual([0, 2]);
  });

  test("reports 1, 2, 3 around a restart (2 before readopt): one total of 3, on the session the TUI is on", async () => {
    const costs = new CostLedger();
    const t = await on("claude:x1", { costs });
    const tui = tuiOf(t.tmux, "claude:x1");
    t.term.terminalCost({ sessionId: "claude:x1", tui, lease: "l1", cost: usd(1) });
    const b = "claude:00000061-0000-4000-8000-000000000000";
    await clear(t, "claude:x1", b);
    expect(costs.get(b)).toMatchObject({ usd: 1 });
    // The runner restarts; a report lands before readopt (no route yet: the launch session).
    const second = setup({ tmux: t.tmux, adapter: t.adapter, costs });
    second.term.terminalCost({ sessionId: "claude:x1", tui, lease: "l1", cost: usd(2) });
    await second.term.readopt();
    second.term.terminalCost({ sessionId: "claude:x1", tui, lease: "l1", cost: usd(3) });
    expect([costs.get("claude:x1").usd ?? 0, costs.get(b).usd]).toEqual([0, 3]);
  });

  test("a failed move, then a restart with the leases tag lost: still one copy at the next report", async () => {
    const costs = new CostLedger();
    const t = await on("claude:y1", { costs });
    const tui = tuiOf(t.tmux, "claude:y1");
    t.term.terminalCost({ sessionId: "claude:y1", tui, lease: "l1", cost: usd(1) });
    costs.claimReport = () => { throw new Error("disk full"); };
    const b = "claude:00000071-0000-4000-8000-000000000000";
    await clear(t, "claude:y1", b);
    delete (costs as any).claimReport;
    t.tmux.sessions.get(tui)!.costLeases = undefined;
    const second = setup({ tmux: t.tmux, adapter: t.adapter, costs });
    await second.term.readopt();
    second.term.terminalCost({ sessionId: "claude:y1", tui, lease: "l1", cost: usd(2) });
    expect([costs.get("claude:y1").usd ?? 0, costs.get(b).usd]).toEqual([0, 2]);
  });
});

test("a launch tmux couldn't start leaves no cost token file behind", async () => {
  const { adapter, core, term, tmux } = setup();
  adapter.addStored("s9", [{ id: "m1", role: "user", ts: 1, parts: [{ type: "text", text: "hi" }] }]);
  await core.subscribe("claude:s9");
  const token = join(mkdtempSync(join(tmpdir(), "tether-tok-")), "cost-000000000000000000.token");
  writeFileSync(token, "t", { mode: 0o600 });
  const launch = adapter.terminalCommand.bind(adapter);
  adapter.terminalCommand = (n, p, o) => ({ ...launch(n, p, o), env: { TETHER_TERMINAL_COST_TOKEN_FILE: token } });
  tmux.create = async () => { throw new Error("no tmux"); };
  await expect(term.open({ sessionId: "claude:s9", attachId: "a1", cols: 80, rows: 24 })).rejects.toThrow("Couldn't open the terminal");
  expect(existsSync(token)).toBe(false);
});

describe("a TUI-only command typed for you (openTerminal `type`, SPEC §9 Commands)", () => {
  const withCommands = () => {
    const adapter = new TermAdapter();
    adapter.terminalCommands = [
      { name: "skills", description: "List skills", terminal: "opens", typed: true },
      { name: "hooks", description: "Hooks", terminal: "opens", typed: true },
      { name: "mcp", description: "Opens, but you type it", terminal: "opens" },
      { name: "doctor", description: "A turn: opens, but you type it", terminal: "opens" },
      { name: "config", description: "Settings", terminal: "needs" },
    ];
    return adapter;
  };
  const typedText = (tmux: FakeTmux) => tmux.typed.map(([, t]) => t);

  test("typed into the box once the TUI is at an empty, plain prompt; never Enter; once", async () => {
    const adapter = withCommands();
    const { term, tmux } = setup({ adapter });
    adapter.addStored("s1", []);
    tmux.screens.set("t-claude-s1", "ODD starting up");
    tmux.afterType = (name, text) => tmux.screens.set(name, `IDLE BOX:${text}`);
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24, type: "/skills", typeId: "t1" });
    await Bun.sleep(40);
    expect(tmux.typed).toEqual([]);
    tmux.screens.set("t-claude-s1", "IDLE");
    await until(() => tmux.typed.length > 0);
    await Bun.sleep(40);
    // The person presses Enter there: Tether never does.
    expect(tmux.log).toEqual(["type /skills"]);
    expect(tmux.pressed).toEqual([]);
    // A second device attaching types nothing; nor does the same request again (a page showing the terminal again).
    tmux.screens.set("t-claude-s1", "IDLE");
    await term.open({ sessionId: "claude:s1", attachId: "a2", cols: 80, rows: 24 });
    await term.open({ sessionId: "claude:s1", attachId: "a3", cols: 80, rows: 24, type: "/skills", typeId: "t1" });
    await Bun.sleep(60);
    expect(tmux.typed).toEqual([["t-claude-s1", "/skills"]]);
  });

  test("a trust question first is waited for (the person answers it there), then it's typed", async () => {
    const adapter = withCommands();
    const { term, tmux } = setup({ adapter });
    adapter.addStored("s1", []);
    tmux.screens.set("t-claude-s1", "ASK Do you trust this folder? 1. Yes 2. No");
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24, type: "/hooks", typeId: "t1" });
    await Bun.sleep(40);
    expect(tmux.typed).toEqual([]);
    tmux.screens.set("t-claude-s1", "IDLE");
    await until(() => tmux.typed.length > 0);
    expect(typedText(tmux)).toEqual(["/hooks"]);
  });

  test("the person uses the TUI before its first prompt is read (text in its box, a turn, a picker, another prompt mode): nothing typed, then or after", async () => {
    for (const used of ["IDLE BOX:fix the login bug", "working on it", "PICK a menu", "IDLE SHELL", "IDLE VIM"]) {
      const adapter = withCommands();
      const { term, tmux } = setup({ adapter });
      adapter.addStored("s1", []);
      tmux.screens.set("t-claude-s1", "ODD starting up");
      await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24, type: "/skills", typeId: "t1" });
      await Bun.sleep(20);
      tmux.screens.set("t-claude-s1", used);
      await Bun.sleep(40);
      // The turn they sent finishes; the prompt is empty again: still nothing.
      tmux.screens.set("t-claude-s1", "IDLE");
      await Bun.sleep(80);
      expect(tmux.typed).toEqual([]);
      expect(tmux.pressed).toEqual([]);
    }
  });

  test("after typing, whatever the box holds is left alone: nothing cleared, nothing pressed", async () => {
    for (const box of ["/ski", "/skills and my notes", "x/skills"]) {
      const adapter = withCommands();
      const { term, tmux } = setup({ adapter });
      adapter.addStored("s1", []);
      tmux.screens.set("t-claude-s1", "IDLE");
      tmux.afterType = (name) => tmux.screens.set(name, `IDLE BOX:${box}`);
      await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24, type: "/skills", typeId: "t1" });
      await until(() => tmux.log.length > 0);
      await Bun.sleep(120);
      expect(tmux.log).toEqual(["type /skills"]);
      expect(tmux.pressed).toEqual([]);
    }
    // A dialog between typing and the Enter that never comes: nothing more goes in.
    const adapter = withCommands();
    const { term, tmux } = setup({ adapter });
    adapter.addStored("s1", []);
    tmux.screens.set("t-claude-s1", "IDLE");
    tmux.afterType = (name) => tmux.screens.set(name, "ASK Allow this? 1. Yes 2. No");
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24, type: "/hooks", typeId: "t2" });
    await until(() => tmux.log.length > 0);
    await Bun.sleep(60);
    expect(tmux.log).toEqual(["type /hooks"]);
    expect(tmux.pressed).toEqual([]);
  });

  test("a box still redrawing (half the text, then all of it) is waited for", async () => {
    const adapter = withCommands();
    const { term, tmux } = setup({ adapter });
    adapter.addStored("s1", []);
    tmux.screens.set("t-claude-s1", "IDLE");
    tmux.afterType = (name, text) => {
      tmux.screens.set(name, `IDLE BOX:${text.slice(0, 3)}`);
      setTimeout(() => tmux.screens.set(name, `IDLE BOX:${text}`), 12);
    };
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24, type: "/skills", typeId: "t1" });
    await until(() => tmux.typed.length > 0);
    await Bun.sleep(80);
    expect(tmux.log).toEqual(["type /skills"]);
  });

  test("two requests at once: only one types; a reattach never types", async () => {
    const adapter = withCommands();
    const { term, tmux } = setup({ adapter });
    adapter.addStored("s1", []);
    tmux.screens.set("t-claude-s1", "ODD starting up");
    tmux.afterType = (name, text) => tmux.screens.set(name, `IDLE BOX:${text}`);
    await Promise.all([
      term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24, type: "/skills", typeId: "t1" }),
      term.open({ sessionId: "claude:s1", attachId: "a2", cols: 80, rows: 24, type: "/hooks", typeId: "t2" }),
    ]);
    await Bun.sleep(30);
    tmux.screens.set("t-claude-s1", "IDLE");
    await until(() => tmux.typed.length > 0);
    await Bun.sleep(80);
    expect(tmux.typed).toHaveLength(1);
    await expect(term.open({ sessionId: "claude:s1", attachId: "a3", cols: 80, rows: 24, reattach: true, type: "/skills", typeId: "t3" })).rejects.toThrow("first attach only");
  });

  test("a TUI that was up already (another device's) gets nothing typed, even at an empty prompt", async () => {
    const adapter = withCommands();
    const { term, tmux } = setup({ adapter });
    adapter.addStored("s1", []);
    tmux.screens.set("t-claude-s1", "IDLE");
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
    await term.open({ sessionId: "claude:s1", attachId: "a2", cols: 80, rows: 24, type: "/skills", typeId: "t1" });
    await Bun.sleep(80);
    expect(tmux.typed).toEqual([]);
  });

  test("request ids: one is needed; one over 100 characters is refused; seen ones are kept for the TUI's life, forgotten when it goes", async () => {
    const adapter = withCommands();
    const { term, tmux } = setup({ adapter });
    adapter.addStored("s1", []);
    tmux.screens.set("t-claude-s1", "IDLE");
    tmux.afterType = (name, text) => tmux.screens.set(name, `IDLE BOX:${text}`);
    // Refused before anything opens.
    await expect(term.open({ sessionId: "claude:s1", attachId: "a0", cols: 80, rows: 24, type: "/skills" })).rejects.toThrow("needs its request id");
    await expect(term.open({ sessionId: "claude:s1", attachId: "a0", cols: 80, rows: 24, type: "/skills", typeId: "x".repeat(101) })).rejects.toThrow("shorter request id");
    expect(tmux.sessions.size).toBe(0);
    const long = "y".repeat(100);
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24, type: "/skills", typeId: long });
    await until(() => tmux.typed.length > 0);
    // The TUI goes (quit there); a new one takes the same request id again (its page asked again).
    tmux.sessions.delete("t-claude-s1");
    tmux.screens.set("t-claude-s1", "IDLE");
    await until(() => !(term as any).tuis.has("claude:s1"));
    (term as any).costRoutes.clear();
    await term.open({ sessionId: "claude:s1", attachId: "a2", cols: 80, rows: 24, type: "/skills", typeId: long });
    await until(() => tmux.typed.length > 1);
    expect(typedText(tmux)).toEqual(["/skills", "/skills"]);
  });

  test("Back to Tether with a type in flight: the type lands first, then no /exit goes in over it; the TUI still quits", async () => {
    const adapter = withCommands();
    adapter.quitAtPrompt = [{ text: "/exit" }, { waitMs: 1 }, { keys: ["Enter"] }];
    adapter.quitSteps = [{ keys: ["Escape"] }, { keys: ["C-c"] }];
    const { term, tmux } = setup({ adapter });
    adapter.addStored("s1", []);
    tmux.quitsOn = null;
    tmux.screens.set("t-claude-s1", "IDLE");
    // tmux takes a while to type, and the box shows it a little later still.
    tmux.typeMs = 30;
    let box = "";
    tmux.afterType = (name, text) => {
      box += text;
      setTimeout(() => tmux.screens.set(name, `IDLE BOX:${box}`), 3);
    };
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24, type: "/skills", typeId: "t1" });
    // Typing has started (the screen was read at the empty prompt) but hasn't landed.
    await Bun.sleep(8);
    await term.end("claude:s1");
    // It waited for "/skills" to land and show, so the box wasn't empty: no /exit at all.
    expect(typedText(tmux)).toEqual(["/skills"]);
    // Never /exit + Enter over "/skills": its keys quit it instead.
    expect(tmux.pressed.map(([, k]) => k)).not.toContain("Enter");
    expect(tmux.pressed.map(([, k]) => k)).toContain("Escape");
    expect(tmux.sessions.has("t-claude-s1")).toBe(false);
  });

  test("Back to Tether at an empty prompt: /exit, and Enter only once the box holds exactly /exit", async () => {
    for (const [shows, enter] of [["/exit", true], ["/hooks/exit", false]] as const) {
      const adapter = withCommands();
      adapter.quitAtPrompt = [{ text: "/exit" }, { waitMs: 1 }, { keys: ["Enter"] }];
      adapter.quitSteps = [{ keys: ["Escape"] }, { keys: ["C-c"] }];
      const { term, tmux } = setup({ adapter });
      adapter.addStored("s1", []);
      tmux.quitsOn = null;
      tmux.screens.set("t-claude-s1", "IDLE");
      await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24 });
      tmux.afterType = (name) => tmux.screens.set(name, `IDLE BOX:${shows}`);
      await term.end("claude:s1");
      expect(tmux.log[0]).toBe("type /exit");
      expect(tmux.pressed.map(([, k]) => k)).toEqual(enter ? ["Enter"] : ["Escape", "C-c"]);
    }
  });

  test("back to Tether before the prompt came up: nothing typed", async () => {
    const adapter = withCommands();
    const { term, tmux } = setup({ adapter });
    adapter.addStored("s1", []);
    tmux.screens.set("t-claude-s1", "ODD starting up");
    // It takes its time to quit: its prompt comes up meanwhile.
    tmux.quitsOn = null;
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24, type: "/skills", typeId: "t1" });
    const back = term.end("claude:s1");
    tmux.screens.set("t-claude-s1", "IDLE");
    await back.catch(() => {});
    await Bun.sleep(60);
    expect(typedText(tmux).filter((t) => t === "/skills")).toEqual([]);
  });

  test("a quick quit and relaunch under the same name: the old request isn't typed into the new TUI", async () => {
    const adapter = withCommands();
    const { term, tmux } = setup({ adapter, typePollMs: 150 });
    adapter.addStored("s1", []);
    tmux.screens.set("t-claude-s1", "ODD starting up");
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24, type: "/skills", typeId: "t1" });
    // It quits there, and is opened again (no command) before the pending one looks again.
    await Bun.sleep(5);
    tmux.sessions.delete("t-claude-s1");
    await until(() => !(term as any).tuis.has("claude:s1"));
    (term as any).costRoutes.clear();
    await term.open({ sessionId: "claude:s1", attachId: "a2", cols: 80, rows: 24 });
    expect((term as any).tuis.get("claude:s1")).toBe("t-claude-s1");
    tmux.screens.set("t-claude-s1", "IDLE");
    await Bun.sleep(400);
    expect(tmux.typed).toEqual([]);
  });

  test("a harness with no screen reader: never typed (a steady screen may be a trust question); its terminal still opens", async () => {
    const adapter = withCommands();
    (adapter as any).screen = undefined;
    const { term, tmux } = setup({ adapter });
    adapter.addStored("s1", []);
    tmux.screens.set("t-claude-s1", "Do you trust the files in this folder? 1. Yes 2. No");
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24, type: "/skills", typeId: "tx" });
    await Bun.sleep(200);
    expect(tmux.typed).toEqual([]);
    expect(tmux.pressed).toEqual([]);
    expect(tmux.sessions.has("t-claude-s1")).toBe(true);
  });

  test("never typed: an account or global one (\"needs\"), an \"opens\" one not on the allowlist (/mcp, /doctor), one it doesn't list, one with arguments; nothing opens", async () => {
    const adapter = withCommands();
    const { core, term, tmux } = setup({ adapter });
    adapter.addStored("s1", []);
    for (const t of ["/config", "/mcp", "/doctor", "/nosuch", "/skills now", "rm -rf /"]) await expect(term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24, type: t, typeId: "t1" })).rejects.toThrow("Tether doesn't type");
    expect(tmux.sessions.size).toBe(0);
    expect(state(core, "claude:s1").mode).not.toBe("terminal");
  });

  test("a TUI that quits before its prompt comes up gets nothing", async () => {
    const adapter = withCommands();
    const { term, tmux } = setup({ adapter });
    adapter.addStored("s1", []);
    tmux.screens.set("t-claude-s1", "ODD starting up");
    await term.open({ sessionId: "claude:s1", attachId: "a1", cols: 80, rows: 24, type: "/skills", typeId: "tx" });
    tmux.sessions.delete("t-claude-s1");
    tmux.screens.set("t-claude-s1", "IDLE");
    await Bun.sleep(60);
    expect(tmux.typed).toEqual([]);
  });
});
