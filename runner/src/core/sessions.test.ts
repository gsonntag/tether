import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { capEvent } from "../../../shared/limits";
import type { RunnerToServer, SummaryUpdate } from "../../../shared/protocol";
import { applySummary, emptySummary } from "../../../shared/summary";
import type { Msg, SessionEvent, SessionSnapshot } from "../../../shared/transcript";
import { applyToWindow, prependPage, type TranscriptWindow } from "../../../shared/window";
import { RequestBroker } from "./broker";
import { EventBus } from "./bus";
import type { CoreEvents } from "./events";
import { FakeAdapter, idle, say, stream, subagent, subagentEnds, toolCall, toolDone } from "./fakeAdapter";
import { LiveControl } from "./live";
import type { Session } from "./session";
import { Prefs } from "./prefs";
import { NoticeStore } from "./notices";
import { saveConfig } from "../config";
import { OpRegistry } from "./ops";
import { registerSessionOps } from "./sessionOps";
import { checkFolder, hidePattern, SessionCore } from "./sessions";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((f) => f()));

const user = (id: string, text = id): Msg => ({ id, role: "user", ts: 0, parts: [{ type: "text", text }] });

function setup(opts: { idleMs?: number; evictMs?: number; hideProjects?: string; prefsFile?: string } = {}) {
  const adapter = new FakeAdapter();
  const bus = new EventBus<CoreEvents>();
  const frames: RunnerToServer[] = [];
  const prefsFile = opts.prefsFile ?? join(mkdtempSync(join(tmpdir(), "tether-core-")), "runner.json");
  if (!opts.prefsFile) saveConfig({ runnerId: "test" }, prefsFile);
  const core = new SessionCore({ adapters: [adapter], bus, send: (m) => (frames.push(m.t === "event" ? { ...m, event: capEvent(m.event) } : m), true), epoch: "e1", prefs: new Prefs(prefsFile), evictMs: opts.evictMs ?? 50, hideProjects: opts.hideProjects, log: () => {} });
  const live = new LiveControl(core, new RequestBroker(), { idleMs: opts.idleMs ?? 60_000 });
  cleanups.push(() => core.stop());
  const events = (sessionId: string) => frames.filter((f): f is Extract<RunnerToServer, { t: "event" }> => f.t === "event" && f.sessionId === sessionId);
  const summaries = () => frames.filter((f): f is Extract<RunnerToServer, { t: "summary" }> => f.t === "summary").map((f) => f.summary);
  return { adapter, bus, core, live, frames, events, summaries, prefsFile };
}

/** A browser's copy of one session: a snapshot, then events applied by the one sync rule. */
class Viewer {
  w: TranscriptWindow = { messages: [], hasOlder: false };
  seq = 0;
  state: any;
  constructor(snap: SessionSnapshot) {
    this.w = { messages: snap.messages, hasOlder: snap.hasOlder };
    this.seq = snap.seq;
    this.state = snap.state;
  }
  apply(evs: { seq: number; event: SessionEvent }[]) {
    for (const e of evs) {
      if (e.seq <= this.seq) continue;
      if (e.seq !== this.seq + 1) throw new Error(`gap: ${this.seq} -> ${e.seq}`);
      this.seq = e.seq;
      this.w = applyToWindow(this.w, e.event);
      if (e.event.type === "state") this.state = { ...this.state, ...e.event.state };
    }
  }
}

describe("stored sessions", () => {
  test("opening a stored session reads its store, starts no process, and pages from the newest", async () => {
    const { adapter, core } = setup();
    adapter.addStored("s1", Array.from({ length: 120 }, (_, i) => user(`m${i}`)));
    const snap = await core.subscribe("claude:s1");
    expect(adapter.drivers).toHaveLength(0);
    expect(snap.state).toMatchObject({ mode: "stored", status: "idle", model: "default" });
    expect(snap.messages.map((m) => m.id)).toEqual(Array.from({ length: 50 }, (_, i) => `m${70 + i}`));
    expect(snap.hasOlder).toBe(true);
    expect(snap.capabilities.subagents.view).toBe(true);
    const s = await core.open("claude:s1");
    let w: TranscriptWindow = { messages: snap.messages, hasOlder: snap.hasOlder };
    while (w.hasOlder) w = prependPage(w, core.history(s, w.messages[0]!.id, 50));
    expect(w.messages.map((m) => m.id)).toEqual(Array.from({ length: 120 }, (_, i) => `m${i}`));
  });

  test("a stored session that changes in its store (a terminal) updates its watchers", async () => {
    const { adapter, core, events } = setup();
    adapter.addStored("s1", [user("m0")]);
    const v = new Viewer(await core.subscribe("claude:s1"));
    adapter.write("s1", [user("m0"), user("m1", "from the terminal")]);
    adapter.write("s1", [user("m0", "edited"), user("m1", "from the terminal")]);
    v.apply(events("claude:s1"));
    expect(v.w.messages.map((m) => (m.parts[0] as any).text)).toEqual(["edited", "from the terminal"]);
    // A rewrite that drops messages is a reset.
    adapter.write("s1", [user("x9")]);
    v.apply(events("claude:s1"));
    expect(v.w.messages.map((m) => m.id)).toEqual(["x9"]);
    // Unwatched: no more tailing.
    core.unwatch("claude:s1");
    expect(adapter.watchers.size).toBe(0);
  });

  test("an unwatched stored session leaves memory, and its numbering goes on when reopened", async () => {
    const { adapter, core } = setup({ evictMs: 10 });
    adapter.addStored("s1", [user("m0")]);
    await core.subscribe("claude:s1");
    adapter.write("s1", [user("m0"), user("m1")]);
    const seq = (await core.open("claude:s1")).seq;
    expect(seq).toBeGreaterThan(0);
    core.unwatch("claude:s1");
    await Bun.sleep(30);
    expect(core.sessions.has("claude:s1")).toBe(false);
    const again = await core.subscribe("claude:s1");
    expect(again.seq).toBe(seq);
    expect(again.messages).toHaveLength(2);
  });

  test("an unknown session is an error and leaves nothing watched", async () => {
    const { core } = setup();
    await expect(core.subscribe("claude:nope")).rejects.toThrow("isn't on this runner");
    await expect(core.subscribe("bogus")).rejects.toThrow();
    expect(core.watched.size).toBe(0);
  });
});

describe("live sessions", () => {
  test("send takes a stored session live; two viewers end with identical transcripts", async () => {
    const { adapter, core, live, events } = setup();
    adapter.addStored("s1", [user("m0")]);
    adapter.script = (t) => [stream(`a-${t}`, ["Hel", "lo"]), toolCall("t-msg", "t1"), toolDone("t-msg", "t1", "a.ts"), say("a2", "done"), idle];
    const a = new Viewer(await core.subscribe("claude:s1"));
    await live.send("claude:s1", "hi");
    // A second device opens mid-way (here: after), from a fresh snapshot.
    const b = new Viewer(await core.subscribe("claude:s1"));
    a.apply(events("claude:s1"));
    b.apply(events("claude:s1"));
    expect(a.w).toEqual(b.w);
    expect(a.w.messages.map((m) => m.id)).toEqual(["m0", "u1", "a-hi", "t-msg", "a2"]);
    expect((a.w.messages[2]!.parts[0] as any).text).toBe("Hello");
    expect(a.w.messages[3]!.parts[0]).toMatchObject({ status: "done", output: "a.ts" });
    expect(a.state).toMatchObject({ mode: "live", status: "idle" });
    // Seqs are contiguous from 1.
    expect(events("claude:s1").map((e) => e.seq)).toEqual(events("claude:s1").map((_, i) => i + 1));
  });

  test("a viewer that joins mid-turn sees the rest stream in", async () => {
    const { adapter, core, live, events } = setup();
    adapter.addStored("s1", []);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    adapter.script = () => [stream("a1", ["one "]), async () => gate, (s) => s.event({ type: "delta", msgId: "a1", part: 0, text: "two" }), idle];
    await core.subscribe("claude:s1");
    const sending = live.send("claude:s1", "go");
    await Bun.sleep(5);
    const late = new Viewer(await core.subscribe("claude:s1"));
    expect(late.state.status).toBe("running");
    const at = late.seq;
    release();
    await sending;
    late.apply(events("claude:s1").filter((e) => e.seq > at));
    expect((late.w.messages.find((m) => m.id === "a1")!.parts[0] as any).text).toBe("one two");
    expect(late.state.status).toBe("idle");
  });

  test("send while running is refused; interrupt reaches the driver", async () => {
    const { adapter, core, live } = setup();
    adapter.addStored("s1", []);
    adapter.script = () => [say("a1", "working")];
    await live.send("claude:s1", "go");
    await expect(live.send("claude:s1", "again")).rejects.toThrow("still working");
    await live.interrupt("claude:s1");
    expect(adapter.drivers[0]!.interrupted).toBe(1);
    expect((await core.open("claude:s1")).state.status).toBe("idle");
  });

  test("model, effort and permission mode: saved while stored, applied at start and live", async () => {
    const { adapter, core, live } = setup();
    adapter.addStored("s1", []);
    await live.setModel("claude:s1", "haiku");
    await live.setPermissionMode("claude:s1", "acceptEdits");
    expect((await core.open("claude:s1")).state).toMatchObject({ mode: "stored", model: "haiku", permissionMode: "acceptEdits" });
    await live.send("claude:s1", "go");
    expect(adapter.drivers[0]!.opts).toMatchObject({ model: "haiku", permissionMode: "acceptEdits" });
    await live.setEffort("claude:s1", "high");
    expect(adapter.drivers[0]!.settings.effort).toBe("high");
    expect((await core.open("claude:s1")).state.effort).toBe("high");
  });

  test("idle close: back to stored after the idle time, never while background work runs", async () => {
    const { adapter, core, live, bus } = setup({ idleMs: 30 });
    adapter.addStored("s1", []);
    const modes: string[] = [];
    bus.on("modeChanged", (e) => modes.push(`${e.from}>${e.to}`));
    await core.subscribe("claude:s1");
    await live.send("claude:s1", "go");
    const d = adapter.drivers[0]!;
    d.isBusy = true;
    await Bun.sleep(80);
    expect(d.closed).toBe(false);
    d.isBusy = false;
    await Bun.sleep(80);
    expect(d.closed).toBe(true);
    expect(modes).toEqual(["stored>live", "live>stored"]);
    const s = await core.open("claude:s1");
    expect(s.state.mode).toBe("stored");
    // Watched again from the store.
    expect(adapter.watchers.has("s1")).toBe(true);
  });

  test("a process that dies says why and the session goes stored", async () => {
    const { adapter, core, live } = setup();
    adapter.addStored("s1", []);
    await core.subscribe("claude:s1");
    await live.send("claude:s1", "go");
    adapter.drivers[0]!.onExit?.("Claude Code exited (code 1).");
    const s = await core.open("claude:s1");
    expect(s.state).toMatchObject({ mode: "stored", status: "idle", error: "Claude Code exited (code 1)." });
    expect(s.transcript!.messages.at(-1)).toMatchObject({ role: "notice", level: "error" });
  });

  test("a harness that can't start: the error is in the state and the transcript", async () => {
    const { adapter, core, live } = setup();
    adapter.addStored("s1", []);
    adapter.startError = "Claude Code isn't signed in. Run `claude` on the runner machine and log in.";
    await expect(live.send("claude:s1", "go")).rejects.toThrow("signed in");
    const s = await core.open("claude:s1");
    expect(s.state.error).toContain("signed in");
    expect(s.state.mode).toBe("stored");
    expect(core.book.get("claude:s1")).toMatchObject({ unread: "failed", failure: adapter.startError });
  });

  const errorRows = (s: Session) => s.transcript!.messages.filter((m) => m.role === "notice" && m.level === "error");

  test("a start that keeps failing: one row in the chat and in notices, and each send still fails", async () => {
    const { adapter, core, live } = setup();
    adapter.addStored("s1", []);
    adapter.startError = "No way to start.";
    const ended: (string | undefined)[] = [];
    core.o.bus.on("turnEnded", ({ error }) => ended.push(error));
    for (let i = 0; i < 3; i++) await expect(live.send("claude:s1", "go")).rejects.toThrow("No way to start.");
    const s = await core.open("claude:s1");
    expect(errorRows(s).map((m) => m.parts)).toEqual([[{ type: "text", text: "Couldn't start Claude Code: No way to start." }]]);
    expect(s.overlay.length).toBe(1);
    expect(s.state).toMatchObject({ status: "idle", error: "No way to start." });
    expect(ended).toEqual(["No way to start.", "No way to start.", "No way to start."]);
  });

  test("a send that fails past the start says so in the chat", async () => {
    const { adapter, core, live } = setup();
    adapter.addStored("s1", []);
    await core.subscribe("claude:s1");
    await live.send("claude:s1", "go");
    const s = await core.open("claude:s1");
    await new Promise((r) => setTimeout(r, 20));
    s.driver!.send = () => Promise.reject(new Error("The pipe broke."));
    await expect(live.send("claude:s1", "again")).rejects.toThrow("The pipe broke.");
    expect(s.state.error).toBe("The pipe broke.");
    expect(errorRows(s).map((m) => m.parts)).toEqual([[{ type: "text", text: "The pipe broke." }]]);
  });

  test("the same error from a harness's turn adds no row, and the turn still reads as failed", async () => {
    const { adapter, core, live } = setup();
    adapter.addStored("s1", []);
    await core.subscribe("claude:s1");
    const ended: (string | undefined)[] = [];
    core.o.bus.on("turnEnded", ({ error }) => ended.push(error));
    await live.send("claude:s1", "go");
    const s = await core.open("claude:s1");
    const say = (id: string) => (adapter.drivers[0] as any).sink.event({ type: "msg", msg: { id, role: "notice", level: "error", ts: 1, parts: [{ type: "text", text: "Overloaded." }] } });
    await new Promise((r) => setTimeout(r, 20));
    const sink = (adapter.drivers[0] as any).sink;
    sink.state({ status: "running" });
    say("n-1");
    sink.state({ status: "idle" });
    sink.state({ status: "running" });
    say("n-2");
    sink.state({ status: "idle" });
    expect(errorRows(s).map((m) => m.id)).toEqual(["n-1"]);
    expect(ended.slice(-2)).toEqual(["Overloaded.", "Overloaded."]);
  });
});

describe("new sessions", () => {
  test("a new session starts its harness at once, lists, and vanishes if never used", async () => {
    const { adapter, core, live, summaries } = setup({ idleMs: 20, evictMs: 10 });
    const { sessionId } = await live.newSession({ harness: "claude", projectPath: tmpdir(), model: "haiku", permissionMode: "bypassPermissions" });
    expect(sessionId).toBe("claude:new-1");
    expect(adapter.drivers[0]!.opts).toMatchObject({ model: "haiku", permissionMode: "bypassPermissions" });
    let list = emptySummary();
    for (const u of summaries()) list = applySummary(list, u).state;
    expect(list.sessions[sessionId]).toMatchObject({ mode: "live", projectPath: tmpdir() });
    await Bun.sleep(60);
    expect(core.sessions.has(sessionId)).toBe(false);
    for (const u of summaries()) list = applySummary(list, u).state;
    expect(list.sessions[sessionId]).toBeUndefined();
  });

  test("a browser's new session opens before its harness has started, saying it's starting; a first send waits for that start", async () => {
    const { adapter, core, live, events } = setup();
    let open!: () => void;
    adapter.startGate = new Promise<void>((r) => (open = r));
    adapter.script = (t) => [say(`a-${t}`, "ok"), idle];
    const { sessionId } = await live.newSession({ harness: "claude", projectPath: tmpdir() }, true);
    const s = core.sessions.get(sessionId)!;
    expect(adapter.drivers).toHaveLength(0);
    expect(s.state.starting).toBe("start");
    const v = new Viewer(await core.subscribe(sessionId));
    const sent = live.send(sessionId, "hi", [], { clientId: "c-1" });
    await Bun.sleep(5);
    expect(s.state).toMatchObject({ status: "running", starting: "start" });
    open();
    await sent;
    v.apply(events(sessionId));
    expect(v.state.starting ?? undefined).toBeUndefined();
    expect(adapter.drivers).toHaveLength(1);
    expect(v.w.messages[0]).toMatchObject({ role: "user", clientId: "c-1" });
    // Only the message of that send carries it.
    await live.send(sessionId, "again");
    expect(s.transcript!.messages.filter((m) => m.clientId)).toHaveLength(1);
  });

  test("a resume says so, and a start that fails clears it with the error", async () => {
    const { adapter, core, live } = setup();
    adapter.addStored("s1", [user("m0")]);
    let open!: () => void;
    adapter.startGate = new Promise<void>((r) => (open = r));
    adapter.startError = "No way to start.";
    const sent = live.send("claude:s1", "go", [], { clientId: "c-2" });
    await Bun.sleep(5);
    const s = await core.open("claude:s1");
    expect(s.state.starting).toBe("resume");
    open();
    await expect(sent).rejects.toThrow("No way to start.");
    expect(s.state.starting).toBeUndefined();
    expect(s.state.error).toBe("No way to start.");
    expect(s.clientId).toBeUndefined();
  });

  test("a folder that isn't there is refused", async () => {
    const { live } = setup();
    await expect(live.newSession({ harness: "claude", projectPath: "/no/such/folder" })).rejects.toThrow("no folder");
    await expect(live.newSession({ harness: "codex", projectPath: tmpdir() })).rejects.toThrow("can't drive codex");
  });
});

describe("a new session nobody sent to", () => {
  const rows = (summaries: () => SummaryUpdate[]) => {
    let list = emptySummary();
    for (const u of summaries()) list = applySummary(list, u).state;
    return list.sessions;
  };
  /** The idle time ran out. */
  const closeIdle = (t: ReturnType<typeof setup>, id: string) => (t.live as any).close(t.core.sessions.get(id));
  /** A new session whose process has closed and which has left memory. */
  const abandoned = async (t: ReturnType<typeof setup>) => {
    const { sessionId } = await t.live.newSession({ harness: "claude", projectPath: tmpdir(), model: "haiku", effort: "low", permissionMode: "plan" });
    await closeIdle(t, sessionId);
    expect(t.core.sessions.has(sessionId)).toBe(false);
    return sessionId;
  };

  test("evicted, then opened, then sent to: same id, folder and settings, started as new", async () => {
    const t = setup({ evictMs: 10 });
    const id = await abandoned(t);
    const snap = await t.core.subscribe(id);
    expect(snap.messages).toEqual([]);
    expect(snap.session).toMatchObject({ id, projectPath: tmpdir(), title: "New session" });
    expect(snap.state).toMatchObject({ mode: "stored", status: "idle", model: "haiku", effort: "low", permissionMode: "plan" });
    expect(t.adapter.drivers).toHaveLength(1); // opening starts nothing
    await t.live.send(id, "hello");
    expect(t.adapter.drivers).toHaveLength(2);
    expect(t.adapter.drivers[1]).toMatchObject({ nativeId: "new-1", sent: ["hello"], opts: { model: "haiku", effort: "low", permissionMode: "plan" } });
    expect(t.adapter.resumed).toEqual([]);
    expect((await t.core.open(id)).state.mode).toBe("live");
  });

  test("sent to straight from a tab left open: its numbering goes on", async () => {
    const t = setup();
    const { sessionId: id } = await t.live.newSession({ harness: "claude", projectPath: tmpdir() });
    const v = new Viewer(await t.core.subscribe(id));
    await closeIdle(t, id);
    await t.live.send(id, "hello");
    v.apply(t.events(id));
    expect(v.w.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  test("a runner restart, then opened, then sent to", async () => {
    const a = setup();
    const { sessionId: id } = await a.live.newSession({ harness: "claude", projectPath: tmpdir(), model: "haiku" });
    a.core.o.prefs.flush();
    a.core.stop();
    const b = setup({ prefsFile: a.prefsFile });
    expect((await b.core.subscribe(id)).state).toMatchObject({ mode: "stored", model: "haiku" });
    await b.live.send(id, "hello");
    expect(b.adapter.drivers[0]).toMatchObject({ nativeId: "new-1", sent: ["hello"], opts: { model: "haiku" } });
    expect(b.adapter.resumed).toEqual([]);
  });

  test("it doesn't come back to the lists by itself, and goes again when nobody has it open", async () => {
    const t = setup({ evictMs: 10 });
    const id = await abandoned(t);
    await t.core.discover();
    expect(rows(t.summaries)[id]).toBeUndefined();
    await t.core.subscribe(id);
    await t.live.setEffort(id, "high"); // a row while it's open
    t.core.unwatch(id);
    await Bun.sleep(30);
    expect(t.core.sessions.has(id)).toBe(false);
    expect(rows(t.summaries)[id]).toBeUndefined();
    expect((await t.core.subscribe(id)).state.effort).toBe("high");
  });

  test("a store that appeared means the id is taken: it resumes", async () => {
    const t = setup();
    const id = await abandoned(t);
    t.adapter.addStored("new-1", [user("m0")]);
    await t.live.send(id, "hello");
    expect(t.adapter.resumed).toEqual(["new-1"]);
    const u = setup();
    const id2 = await abandoned(u);
    await u.core.subscribe(id2);
    u.adapter.addStored("new-1", [user("m0")]);
    await u.live.send(id2, "hello");
    expect(u.adapter.resumed).toEqual(["new-1"]);
  });

  test("two tabs and two sends at once: one object, one start", async () => {
    const t = setup();
    const id = await abandoned(t);
    const [a, b] = await Promise.all([t.core.open(id), t.core.open(id)]);
    expect(a).toBe(b);
    t.core.sessions.delete(id);
    const r = await Promise.allSettled([t.live.send(id, "one"), t.live.send(id, "two")]);
    expect(r.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(t.adapter.drivers).toHaveLength(2);
  });

  test("a stored session whose store went stays gone; so does an id nothing is known of", async () => {
    const t = setup();
    t.adapter.addStored("s1", []);
    await t.live.setModel("claude:s1", "haiku"); // prefs with a folder
    t.adapter.stored.delete("s1");
    t.core.sessions.delete("claude:s1");
    t.core.book.remove(["claude:s1"]);
    await expect(t.core.open("claude:s1")).rejects.toThrow("isn't on this runner");
    await expect(t.core.open("claude:nope")).rejects.toThrow("isn't on this runner");
    // Once it has had a message it isn't blank any more.
    const { sessionId: id } = await t.live.newSession({ harness: "claude", projectPath: tmpdir() });
    await t.live.send(id, "hello");
    await closeIdle(t, id);
    t.core.sessions.delete(id);
    t.core.book.remove([id]);
    await expect(t.core.open(id)).rejects.toThrow("isn't on this runner");
  });

  test("a restart during its first start: nothing to continue, it's just new", async () => {
    const a = setup();
    const { sessionId: id } = await a.live.newSession({ harness: "claude", projectPath: tmpdir() });
    a.core.o.prefs.set(id, { running: true });
    a.core.o.prefs.flush();
    a.core.stop();
    const b = setup({ prefsFile: a.prefsFile });
    await b.live.rejoin();
    expect(b.core.o.prefs.get(id).running).toBeUndefined();
    expect(b.adapter.drivers).toHaveLength(0);
  });

  describe("on a harness that can't start an id twice", () => {
    /** Like Codex: the id stays known with nothing stored, and a new id takes over. */
    const codexLike = (o: Parameters<typeof setup>[0] = {}) => {
      const t = setup(o);
      const known = new Map<string, string>();
      const info = t.adapter.sessionInfo.bind(t.adapter);
      t.adapter.sessionInfo = async (n) => (await info(n)) ?? (known.has(n) ? { id: `claude:${n}`, harness: "claude", nativeId: n, projectPath: known.get(n)!, title: "New session", mode: "stored", status: "idle", updatedAt: 1 } : undefined);
      t.adapter.noStore = async (n) => known.has(n) && !t.adapter.stored.has(n);
      const start = t.adapter.start.bind(t.adapter);
      const used = new Set<string>();
      t.adapter.start = async (p, n, opts, sink) => {
        if (used.has(n)) throw new Error("is gone");
        used.add(n);
        return start(p, n, opts, sink);
      };
      t.adapter.renew = async (p, opts) => {
        const nativeId = await t.adapter.newId(p, opts);
        known.set(nativeId, p);
        return { nativeId, opts };
      };
      const newId = t.adapter.newId.bind(t.adapter);
      t.adapter.newId = (p, opts) => {
        const n = newId(p, opts) as string;
        known.set(n, p!);
        return n;
      };
      return t;
    };

    test("a send moves it to a new id with the same folder and settings, and no message is lost", async () => {
      const t = codexLike();
      const id = await abandoned(t);
      const v = new Viewer(await t.core.subscribe(id));
      expect(v.state).toMatchObject({ mode: "stored", model: "haiku" });
      const prefs = t.core.o.prefs;
      const saved = { title: "Saved", projectPath: tmpdir(), updatedAt: 3 };
      prefs.set(id, { pinned: 7, pinnedRow: saved });
      await t.live.send(id, "hello");
      // The pin goes to the new id with its saved row, and the old one is no longer pinned.
      expect(prefs.get("claude:new-2").pinned).toBe(7);
      expect(prefs.get("claude:new-2").pinnedRow).toEqual(saved);
      expect(prefs.get(id).pinned).toBeUndefined();
      expect(prefs.get(id).pinnedRow).toBeUndefined();
      expect(prefs.pinned()).toEqual(["claude:new-2"]);
      expect(t.adapter.newIds.at(-1)).toMatchObject({ projectPath: tmpdir(), opts: { model: "haiku", effort: "low", permissionMode: "plan" } });
      expect(t.adapter.drivers.at(-1)).toMatchObject({ nativeId: "new-2", sent: ["hello"], opts: { model: "haiku", effort: "low", permissionMode: "plan" } });
      v.apply(t.events(id));
      expect(v.state.continuedIn).toBe("claude:new-2");
      expect(rows(t.summaries)[id]).toBeUndefined();
      expect(rows(t.summaries)["claude:new-2"]).toMatchObject({ projectPath: tmpdir() });
      // The old id: what's sent there still goes on there, also after it left memory.
      t.core.unwatch(id);
      t.core.sessions.delete(id);
      expect((await t.core.subscribe(id)).state.continuedIn).toBe("claude:new-2");
      await t.live.send(id, "more");
      expect(t.adapter.drivers.at(-1)!.sent).toEqual(["hello", "more"]);
    });

    test("two sends at once make one new session", async () => {
      const t = codexLike();
      const id = await abandoned(t);
      const r = await Promise.allSettled([t.live.send(id, "one"), t.live.send(id, "two")]);
      expect(r.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(t.adapter.newIds).toHaveLength(2); // the first session, and one more
    });

    test("a store that appeared keeps the id", async () => {
      const t = codexLike();
      const id = await abandoned(t);
      await t.core.open(id);
      t.adapter.addStored("new-1", [user("m0")]);
      await t.live.send(id, "hello");
      expect(t.adapter.resumed).toEqual(["new-1"]);
      expect(t.adapter.newIds).toHaveLength(1);
    });

    test("a folder that was deleted: the send says so, and it works once the folder is back", async () => {
      const t = codexLike();
      const dir = mkdtempSync(join(tmpdir(), "tether-gone-"));
      const { sessionId: id } = await t.live.newSession({ harness: "claude", projectPath: dir });
      await closeIdle(t, id);
      rmSync(dir, { recursive: true });
      await expect(t.live.send(id, "hello")).rejects.toThrow(`There's no folder ${dir} on this runner.`);
      expect(t.adapter.newIds).toHaveLength(1);
      mkdirSync(dir);
      await t.live.send(id, "hello");
      expect(t.adapter.drivers.at(-1)!.sent).toEqual(["hello"]);
    });

    test("a new session that can't start: nothing is left of it, and the old one stays", async () => {
      const t = codexLike();
      const id = await abandoned(t);
      t.adapter.startError = "nope";
      await expect(t.live.send(id, "hello")).rejects.toThrow("nope");
      expect(t.core.sessions.has("claude:new-2")).toBe(false);
      expect(rows(t.summaries)["claude:new-2"]).toBeUndefined();
      expect(t.core.o.prefs.get(id).blank).toBe(true);
      t.adapter.startError = undefined;
      await t.live.send(id, "hello");
      expect(t.adapter.drivers.at(-1)).toMatchObject({ nativeId: "new-3", sent: ["hello"] });
    });
  });
});

describe("subagents", () => {
  test("a subagent is a child session: linked from the parent's tool card, live, stoppable", async () => {
    const { adapter, core, live, events, summaries } = setup();
    adapter.addStored("s1", []);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    adapter.script = () => [
      toolCall("m-agent", "toolu_A", "Agent", { description: "Count lines", prompt: "Count the lines" }),
      subagent("s1/agent1", "toolu_A", [say("sub-a1", "Running wc"), toolCall("sub-a2", "toolu_wc"), toolDone("sub-a2", "toolu_wc", "4 total")]),
      say("a-main", "Started a subagent"),
      idle,
      async () => gate,
    ];
    const parent = new Viewer(await core.subscribe("claude:s1"));
    const sending = live.send("claude:s1", "count");
    await Bun.sleep(5);
    parent.apply(events("claude:s1"));
    const card = parent.w.messages.find((m) => m.id === "m-agent")!.parts[0] as any;
    expect(card.childSessionId).toBe("claude:s1/agent1");
    // The child is listed as a running session of its own.
    let list = emptySummary();
    for (const u of summaries()) list = applySummary(list, u).state;
    expect(list.sessions["claude:s1/agent1"]).toMatchObject({ parentSessionId: "claude:s1", parentToolId: "toolu_A", status: "running", mode: "live", agentType: "general-purpose" });
    // Its view shows its exact turns.
    const child = new Viewer(await core.subscribe("claude:s1/agent1"));
    expect(child.w.messages.map((m) => m.id)).toEqual(["s1/agent1:prompt", "sub-a1", "sub-a2"]);
    expect(child.w.messages[2]!.parts[0]).toMatchObject({ status: "done", output: "4 total" });
    // The parent's turn is over but its subagent runs: busy, not idle-closed.
    expect((await core.open("claude:s1/agent1")).childRunning).toBe(true);
    // Stop works on the child.
    await live.interrupt("claude:s1/agent1");
    expect(adapter.drivers[0]!.stopped).toEqual(["s1/agent1"]);
    child.apply(events("claude:s1/agent1"));
    expect(child.state).toMatchObject({ status: "idle", mode: "stored" });
    await expect(live.send("claude:s1/agent1", "hi")).rejects.toThrow("Subagents can't take messages");
    expect((await core.listSessions({ parentSessionId: "claude:s1" })).sessions.map((s) => s.id)).toEqual(["claude:s1/agent1"]);
    release();
    await sending;
  });

  test("when the parent's process ends, its running subagents end too", async () => {
    const { adapter, core, live } = setup();
    adapter.addStored("s1", []);
    adapter.script = () => [toolCall("m", "toolu_A", "Agent"), subagent("s1/a", "toolu_A"), idle];
    await live.send("claude:s1", "go");
    expect((await core.open("claude:s1/a")).childRunning).toBe(true);
    adapter.drivers[0]!.onExit?.();
    expect((await core.open("claude:s1/a")).state).toMatchObject({ status: "idle", mode: "stored" });
  });

  test("a nested subagent is stopped through the main session's driver, even after the one between has ended", async () => {
    const { adapter, core, live } = setup();
    adapter.addStored("s1", []);
    adapter.script = () => [
      toolCall("m", "toolu_A", "Agent"),
      subagent("s1/mid", "toolu_A"),
      (_s, d) => {
        const nested = d.children.get("s1/mid")!.subagent({ nativeId: "s1/deep", parentToolId: "toolu_B", title: "Deep" });
        d.children.set("s1/deep", nested);
      },
      subagentEnds("s1/mid"),
      idle,
    ];
    await live.send("claude:s1", "go");
    const deep = await core.open("claude:s1/deep");
    expect(deep.summary.parentSessionId).toBe("claude:s1/mid");
    expect(deep.childRunning).toBe(true);
    // Its end counts for the main session, whose driver says whether anything else runs.
    const main = await core.open("claude:s1");
    core.o.prefs.set(main.id, { running: true });
    await live.interrupt("claude:s1/deep");
    expect(adapter.drivers[0]!.stopped).toEqual(["s1/deep"]);
    adapter.drivers[0]!.children.get("s1/deep")!.ended?.();
    expect(deep.childRunning).toBe(false);
    expect(core.o.prefs.get(main.id).running).toBeUndefined();
  });

  test("a subagent that finishes by itself ends", async () => {
    const { adapter, core, live } = setup();
    adapter.addStored("s1", []);
    adapter.script = () => [toolCall("m", "toolu_A", "Agent"), subagent("s1/a", "toolu_A", [say("x", "hi")]), subagentEnds("s1/a"), idle];
    await live.send("claude:s1", "go");
    const c = await core.open("claude:s1/a");
    expect(c.childRunning).toBe(false);
    expect(c.state.status).toBe("idle");
  });
});

describe("summaries and discovery", () => {
  test("discovery lists recent stored sessions, keeps live rows its own, and drops what's gone", async () => {
    const { adapter, core, live, summaries } = setup();
    adapter.addStored("old", [], { updatedAt: Date.now() - 10 * 24 * 3600_000 });
    adapter.addStored("s1", []);
    adapter.addStored("s2", []);
    await core.discover();
    let list = emptySummary();
    const fold = () => {
      for (const u of summaries()) list = applySummary(list, u).state;
      return Object.keys(list.sessions).sort();
    };
    expect(fold()).toEqual(["claude:s1", "claude:s2"]);
    await live.send("claude:s1", "go");
    adapter.stored.delete("s2");
    await core.discover();
    expect(fold()).toEqual(["claude:s1"]);
    expect(list.sessions["claude:s1"]!.mode).toBe("live");
    // A session started outside Tether shows up on the next pass.
    adapter.addStored("cli", [], { title: "From the terminal" });
    await core.discover();
    expect(fold()).toEqual(["claude:cli", "claude:s1"]);
    // listSessions without filters is the same list, with its epoch and seq.
    const all = await core.listSessions({});
    expect(all.epoch).toBe("e1");
    expect(all.sessions.map((s) => s.id).sort()).toEqual(["claude:cli", "claude:s1"]);
    // Search finds old ones too.
    expect((await core.listSessions({ query: "session old" })).sessions.map((s) => s.id)).toEqual(["claude:old"]);
  });

  test("events go out only for watched sessions; a disconnect forgets every watch", async () => {
    const { adapter, core, live, bus, events } = setup();
    adapter.addStored("s1", []);
    await live.send("claude:s1", "go");
    expect(events("claude:s1")).toHaveLength(0);
    await core.subscribe("claude:s1");
    bus.emit("disconnected", { upstream: "primary" });
    expect(core.watched.size).toBe(0);
  });

  test("a turn's end refreshes the title the harness gave it", async () => {
    const { adapter, core, live } = setup();
    adapter.addStored("s1", [], { title: "Untitled" });
    adapter.script = () => [
      (s) => {
        adapter.stored.get("s1")!.summary.title = "Fix the build";
        s.event({ type: "msg", msg: { id: "a", role: "assistant", ts: 1, parts: [] } });
      },
      idle,
    ];
    await live.send("claude:s1", "go");
    await Bun.sleep(5);
    expect((await core.open("claude:s1")).summary.title).toBe("Fix the build");
  });
});

test("SummaryUpdate frames carry the runner's epoch", () => {
  const { core, summaries } = setup();
  core.book.announce();
  expect(summaries().every((u: SummaryUpdate) => u.epoch === "e1")).toBe(true);
});

test("a turn cut off by a runner restart is reported when the session reopens", async () => {
  const first = setup();
  first.adapter.addStored("s1", [user("m0")]);
  first.adapter.script = () => [say("a1", "working…")];
  await first.live.send("claude:s1", "go");
  first.core.o.prefs.flush();
  // A new runner process on the same runner.json.
  const file = (first.core.o.prefs as any).file as string;
  const adapter = new FakeAdapter();
  adapter.addStored("s1", [user("m0"), user("u1", "go")]);
  const core = new SessionCore({ adapters: [adapter], bus: new EventBus<CoreEvents>(), send: () => true, epoch: "e2", prefs: new Prefs(file), log: () => {} });
  cleanups.push(() => core.stop());
  const snap = await core.subscribe("claude:s1");
  expect(snap.messages.at(-1)).toMatchObject({ role: "notice", level: "warning" });
  expect((snap.messages.at(-1)!.parts[0] as any).text).toContain("runner restarted");
});

describe("review round 1", () => {
  test("two sends at once: one starts the turn, the other is refused", async () => {
    const { adapter, live } = setup();
    adapter.addStored("s1", []);
    adapter.script = () => [say("a1", "hi")];
    const results = await Promise.allSettled([live.send("claude:s1", "one"), live.send("claude:s1", "two")]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(adapter.drivers).toHaveLength(1);
    expect(adapter.drivers[0]!.sent).toHaveLength(1);
  });

  test("Stop while Claude is still starting: the message never goes out, the session is idle", async () => {
    const { adapter, core, live } = setup();
    adapter.addStored("s1", []);
    let release!: () => void;
    adapter.startGate = new Promise((r) => (release = r));
    const sending = live.send("claude:s1", "go");
    await Bun.sleep(5);
    const s = await core.open("claude:s1");
    expect(s.state.status).toBe("running"); // shown as working (with Stop) while it starts
    await live.interrupt("claude:s1");
    expect(s.state.status).toBe("idle");
    release();
    // The caller hears nothing went out (a queued message goes back; your text stays in the box).
    await expect(sending).rejects.toThrow("Stopped before it went out.");
    expect(adapter.drivers[0]!.sent).toEqual([]);
    expect(s.state.status).toBe("idle");
  });

  test("a failed resume of a watched stored session keeps tailing its store; a failed new session is stored and evictable", async () => {
    const { adapter, core, live } = setup({ evictMs: 10 });
    adapter.addStored("s1", [user("m0")]);
    await core.subscribe("claude:s1");
    adapter.startError = "boom";
    await expect(live.send("claude:s1", "go")).rejects.toThrow("boom");
    expect(adapter.watchers.has("s1")).toBe(true);
    const { sessionId } = await live.newSession({ harness: "claude", projectPath: tmpdir() });
    const n = core.sessions.get(sessionId)!;
    expect(n.state).toMatchObject({ mode: "stored", status: "idle", error: "boom" });
    await Bun.sleep(40);
    expect(core.sessions.has(sessionId)).toBe(false);
  });

  test("Tether's own notices survive the store changing under them", async () => {
    const { adapter, core, live, events } = setup();
    adapter.addStored("s1", [user("m0")]);
    adapter.script = () => [(sink) => sink.event({ type: "msg", msg: { id: "n-denied", role: "notice", level: "warning", ts: 1, parts: [{ type: "text", text: "Denied" }] } }), idle];
    const v = new Viewer(await core.subscribe("claude:s1"));
    await live.send("claude:s1", "go");
    // Back to stored; the store then grows (a terminal continues the session).
    adapter.drivers[0]!.onExit?.();
    adapter.write("s1", [user("m0"), user("u1", "go"), user("t1", "from the terminal")]);
    v.apply(events("claude:s1"));
    const roles = v.w.messages.map((m) => `${m.role}:${m.id.startsWith("n-") ? "tether" : m.id}`);
    expect(roles).toEqual(["user:m0", "user:u1", "notice:tether", "user:t1"]);
  });

  test("a session opened by an op without subscribing leaves memory again", async () => {
    const { adapter, core, live } = setup({ evictMs: 10 });
    adapter.addStored("s1", []);
    await live.setModel("claude:s1", "haiku");
    expect(core.sessions.has("claude:s1")).toBe(true);
    await Bun.sleep(40);
    expect(core.sessions.has("claude:s1")).toBe(false);
  });
});

describe("review round 2", () => {
  test("Tether's notices survive the session leaving memory and the runner restarting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tether-notices-"));
    const noticesFile = join(dir, "notices.json");
    const make = () => {
      const adapter = new FakeAdapter();
      adapter.addStored("s1", [user("m0")]);
      const bus = new EventBus<CoreEvents>();
      const prefsFile = join(dir, "runner.json");
      saveConfig({ runnerId: "t" }, prefsFile);
      const core = new SessionCore({ adapters: [adapter], bus, send: () => true, epoch: "e", prefs: new Prefs(prefsFile), notices: new NoticeStore(noticesFile), evictMs: 10, log: () => {} });
      cleanups.push(() => core.stop());
      return { adapter, core, live: new LiveControl(core, new RequestBroker()) };
    };
    const a = make();
    await a.core.subscribe("claude:s1");
    await a.live.send("claude:s1", "go");
    a.adapter.drivers[0]!.onExit?.("Claude Code stopped: boom");
    a.core.unwatch("claude:s1");
    await Bun.sleep(40);
    expect(a.core.sessions.has("claude:s1")).toBe(false);
    const again = await a.core.subscribe("claude:s1");
    expect(again.messages.some((m) => (m.parts[0] as any)?.text === "Claude Code stopped: boom")).toBe(true);
    a.core.stop();
    const b = make();
    const fresh = await b.core.subscribe("claude:s1");
    expect(fresh.messages.some((m) => (m.parts[0] as any)?.text === "Claude Code stopped: boom")).toBe(true);
  });

  test("a turn cut off: output its orphaned process writes later stays above the notice", async () => {
    const first = setup();
    first.adapter.addStored("s1", [user("m0")]);
    first.adapter.script = () => [say("a1", "working…")];
    await first.live.send("claude:s1", "go");
    first.core.o.prefs.flush();
    const adapter = new FakeAdapter();
    adapter.addStored("s1", [user("m0"), user("u1", "go")]);
    const core = new SessionCore({ adapters: [adapter], bus: new EventBus<CoreEvents>(), send: () => true, epoch: "e2", prefs: new Prefs((first.core.o.prefs as any).file), log: () => {} });
    cleanups.push(() => core.stop());
    const v = new Viewer(await core.subscribe("claude:s1"));
    expect(v.w.messages.at(-1)!.role).toBe("notice");
    // The orphaned Claude finishes writing its step.
    adapter.write("s1", [user("m0"), user("u1", "go"), say0("late", "late output")]);
    const s = await core.open("claude:s1");
    expect(s.transcript!.messages.map((m) => m.id.startsWith("n-") ? "notice" : m.id)).toEqual(["m0", "u1", "late", "notice"]);
  });
});

function say0(id: string, text: string): Msg {
  return { id, role: "assistant", ts: 0, parts: [{ type: "text", text }] };
}

test("a setting changed while Claude starts is applied once it's up; Stop then send right away works", async () => {
  const { adapter, core, live } = setup();
  adapter.addStored("s1", []);
  let release!: () => void;
  adapter.startGate = new Promise((r) => (release = r));
  const first = live.send("claude:s1", "one");
  await Bun.sleep(5);
  const setting = live.setModel("claude:s1", "haiku");
  await live.interrupt("claude:s1");
  // Not "still working": the cancelled send freed the session.
  const second = live.send("claude:s1", "two");
  release();
  await expect(first).rejects.toThrow("Stopped before it went out.");
  await Promise.all([setting, second]);
  const d = adapter.drivers[0]!;
  expect(adapter.drivers).toHaveLength(1);
  expect(d.settings.model).toBe("haiku");
  expect(d.sent).toEqual(["two"]);
  expect((await core.open("claude:s1")).state.model).toBe("haiku");
});

test("a notice right after another of Tether's is anchored to the store's message, and kept", async () => {
  const { adapter, core, live, events } = setup();
  adapter.addStored("s1", [user("m0")]);
  const notice = (id: string) => (sink: any) => sink.event({ type: "msg", msg: { id, role: "notice", level: "warning", ts: 1, parts: [{ type: "text", text: id }] } });
  adapter.script = () => [notice("n-a"), notice("n-b"), idle];
  const v = new Viewer(await core.subscribe("claude:s1"));
  await live.send("claude:s1", "go");
  expect(core.notices.get("claude:s1").every((n) => n.after && !n.after.startsWith("n-"))).toBe(true);
  adapter.drivers[0]!.onExit?.();
  adapter.write("s1", [user("m0"), user("u1", "go"), { ...user("t1", "later"), ts: Date.now() + 1000 }]);
  v.apply(events("claude:s1"));
  expect(v.w.messages.map((m) => m.id)).toEqual(["m0", "u1", "n-a", "n-b", "t1"]);
  expect(core.notices.get("claude:s1")).toHaveLength(2);
});

test("a notice whose anchor the store no longer has goes once the store has moved on", async () => {
  const { adapter, core, live, events } = setup();
  adapter.addStored("s1", [user("m0")]);
  adapter.script = () => [idle];
  const v = new Viewer(await core.subscribe("claude:s1"));
  await live.send("claude:s1", "go");
  adapter.drivers[0]!.onExit?.("Claude Code stopped: boom");
  expect(core.notices.get("claude:s1")).toHaveLength(1);
  // A rewind: the prompt the notice followed is gone, and newer messages are there.
  adapter.write("s1", [user("m0"), { ...user("r1", "rewound"), ts: Date.now() + 1000 }]);
  v.apply(events("claude:s1"));
  expect(v.w.messages.map((m) => m.id)).toEqual(["m0", "r1"]);
  expect(core.notices.get("claude:s1")).toEqual([]);
});

test("a path in New session: ~ and relative paths are in the home folder", async () => {
  const { expandPath } = await import("./sessions");
  const { homedir } = await import("node:os");
  expect(expandPath("~")).toBe(homedir());
  expect(expandPath(" ~/a/b ")).toBe(`${homedir()}/a/b`);
  expect(expandPath("projects/x")).toBe(`${homedir()}/projects/x`);
  expect(expandPath("/tmp/x/../y")).toBe("/tmp/y");
});

describe("hidden folders (TETHER_HIDE_PROJECTS)", () => {
  const ids = (l: { id: string }[]) => l.map((s) => s.id).sort();
  const hiding = (idleMs?: number) => {
    const t = setup({ hideProjects: "/tmp/*, */scratch", idleMs });
    t.adapter.addStored("kept", [user("m0")], { projectPath: "/home/me/app" });
    t.adapter.addStored("old", [user("m0")], { projectPath: "/tmp/a/b" });
    t.adapter.addStored("other", [user("m0")], { projectPath: "/home/me/scratch" });
    t.adapter.listProjects = async () => ["/home/me/app", "/tmp/a/b"].map((path) => ({ path, name: path, harnesses: ["claude" as const], updatedAt: 1, sessions: 1 }));
    return t;
  };

  test("globs: * crosses /, the whole path has to match, the rest is literal", () => {
    const re = hidePattern("/tmp/*,*/scratch,/a.b")!;
    for (const p of ["/tmp/x", "/tmp/x/y/z", "/home/me/scratch", "/a.b"]) expect(re.test(p)).toBe(true);
    for (const p of ["/tmp", "/home/me/scratch/x", "/home/tmp/x", "/axb"]) expect(re.test(p)).toBe(false);
    expect(hidePattern(undefined)).toBeUndefined();
    expect(hidePattern(" , ")).toBeUndefined();
  });

  test("left out of the summary list, project lists, folder lists and search; nothing deleted", async () => {
    const { core, adapter } = hiding();
    await core.discover();
    expect(ids(core.book.list())).toEqual(["claude:kept"]);
    expect((await core.listSessions({})).sessions.map((s) => s.id)).toEqual(["claude:kept"]);
    expect((await core.listSessions({ query: "Session" })).sessions.map((s) => s.id)).toEqual(["claude:kept"]);
    expect((await core.listSessions({ projectPath: "/tmp/a/b" })).sessions).toEqual([]);
    expect((await core.listProjects()).map((p) => p.path)).toEqual(["/home/me/app"]);
    expect(adapter.stored.size).toBe(3);
  });

  test("unset: everything is listed", async () => {
    const { core, adapter } = setup();
    adapter.addStored("a", [user("m0")], { projectPath: "/tmp/a" });
    await core.discover();
    expect(ids(core.book.list())).toEqual(["claude:a"]);
    expect((await core.listSessions({ query: "Session" })).sessions).toHaveLength(1);
  });

  test("opened directly by id it works and stays listed until nobody has it open", async () => {
    const { core } = hiding();
    await core.discover();
    const snap = await core.subscribe("claude:old");
    expect(snap.messages).toHaveLength(1);
    await core.discover();
    expect(ids(core.book.list())).toEqual(["claude:kept", "claude:old"]);
    expect((await core.listSessions({ query: "Session" })).sessions).toHaveLength(2);
    core.unwatch("claude:old");
    await core.discover();
    expect(ids(core.book.list())).toEqual(["claude:kept"]);
  });

  test("a live session stays listed; when it stops being live it goes", async () => {
    const { core, live } = hiding(30);
    await core.discover();
    await live.send("claude:old", "go");
    await core.discover();
    expect(core.sessions.get("claude:old")?.live).toBe(true);
    expect(ids(core.book.list())).toContain("claude:old");
    expect((await core.listSessions({ projectPath: "/tmp/a/b" })).sessions.map((s) => s.id)).toEqual(["claude:old"]);
    await Bun.sleep(60);
    expect(core.sessions.get("claude:old")?.live).toBe(false);
    await core.discover();
    expect(ids(core.book.list())).toEqual(["claude:kept"]);
  });
});

describe("a folder that doesn't exist yet", () => {
  const scratch = () => {
    const dir = mkdtempSync(join(tmpdir(), "tether-newdir-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  const opsOf = (t: ReturnType<typeof setup>) => {
    const ops = new OpRegistry();
    registerSessionOps(ops, t.core, t.live);
    return ops;
  };

  test("checkFolder tells existing, missing and unusable paths apart, and makes nothing", () => {
    const dir = scratch();
    writeFileSync(join(dir, "file"), "");
    symlinkSync(join(dir, "gone"), join(dir, "dangling"));
    expect(checkFolder(dir)).toEqual({ path: dir, state: "exists" });
    expect(checkFolder(` ${dir} `)).toEqual({ path: dir, state: "exists" });
    expect(checkFolder(join(dir, "a/b/c"))).toEqual({ path: join(dir, "a/b/c"), state: "missing" });
    expect(checkFolder(join(dir, "file"))).toMatchObject({ state: "error", error: `${join(dir, "file")} isn't a folder.` });
    expect(checkFolder(join(dir, "file/sub"))).toMatchObject({ state: "error", error: `${join(dir, "file")} isn't a folder.` });
    expect(checkFolder(join(dir, "dangling/sub"))).toMatchObject({ state: "error", error: `${join(dir, "dangling")} isn't a folder.` });
    expect(readdirSync(dir).sort()).toEqual(["dangling", "file"]);
  });

  test("~ expands; a loose relative path isn't made", () => {
    expect(checkFolder("~")).toEqual({ path: homedir(), state: "exists" });
    expect(checkFolder("~/tether-no-such-folder/x")).toEqual({ path: join(homedir(), "tether-no-such-folder/x"), state: "missing" });
    expect(checkFolder("tether-no-such-folder").state).toBe("relative");
    expect(checkFolder("~nobody/x").state).toBe("relative");
  });

  test("without permission: refused, by the check and by newSession", async () => {
    if (process.getuid?.() === 0) return;
    const dir = scratch();
    const shut = join(dir, "shut");
    mkdirSync(shut);
    chmodSync(shut, 0o555);
    try {
      const { live } = setup();
      expect(checkFolder(join(shut, "x"))).toMatchObject({ state: "error", error: `No permission to create ${join(shut, "x")}.` });
      await expect(live.newSession({ harness: "claude", projectPath: join(shut, "x"), createFolder: true })).rejects.toThrow("No permission");
    } finally {
      chmodSync(shut, 0o755);
    }
  });

  test("the flag is required: without it nothing is made and nothing starts", async () => {
    const dir = scratch();
    const t = setup();
    const target = join(dir, "a/b");
    await expect(t.live.newSession({ harness: "claude", projectPath: target })).rejects.toThrow("no folder");
    expect(existsSync(join(dir, "a"))).toBe(false);
    expect(t.adapter.drivers).toHaveLength(0);
    expect(t.core.sessions.size).toBe(0);
  });

  test("over the wire only a real true counts", async () => {
    const dir = scratch();
    const t = setup();
    const ops = opsOf(t);
    for (const createFolder of ["true", 1, {}, undefined]) {
      expect(await ops.handle("newSession", { harness: "claude", projectPath: join(dir, "a"), createFolder })).toMatchObject({ ok: false });
      expect(existsSync(join(dir, "a"))).toBe(false);
    }
    const r = await ops.handle("newSession", { harness: "claude", projectPath: join(dir, "a"), createFolder: true });
    expect(r.ok).toBe(true);
    expect(existsSync(join(dir, "a"))).toBe(true);
    expect(await ops.handle("checkFolder", { projectPath: join(dir, "b") })).toMatchObject({ ok: true, data: { state: "missing" } });
    expect(await ops.handle("checkFolder", {})).toMatchObject({ ok: false });
  });

  test("confirmed: the folder is made, parents too, and the session starts in it", async () => {
    const dir = scratch();
    const t = setup();
    const target = join(dir, "a/b/c");
    const { sessionId } = await t.live.newSession({ harness: "claude", projectPath: target, createFolder: true });
    expect(statSync(target).isDirectory()).toBe(true);
    expect(t.core.sessions.get(sessionId)?.summary.projectPath).toBe(target);
    expect(t.adapter.drivers).toHaveLength(1);
  });

  test("the flag changes nothing for a folder that exists, and can't get past a bad path", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "file"), "");
    const t = setup();
    const { sessionId } = await t.live.newSession({ harness: "claude", projectPath: dir, createFolder: true });
    expect(t.core.sessions.get(sessionId)?.summary.projectPath).toBe(dir);
    await expect(t.live.newSession({ harness: "claude", projectPath: join(dir, "file"), createFolder: true })).rejects.toThrow("isn't a folder");
    await expect(t.live.newSession({ harness: "claude", projectPath: join(dir, "file/sub"), createFolder: true })).rejects.toThrow("isn't a folder");
    await expect(t.live.newSession({ harness: "claude", projectPath: "tether-no-such-folder", createFolder: true })).rejects.toThrow("full path");
    expect(existsSync(join(homedir(), "tether-no-such-folder"))).toBe(false);
  });

  test("nothing is made for a session that can't start", async () => {
    const dir = scratch();
    const t = setup();
    await expect(t.live.newSession({ harness: "codex", projectPath: join(dir, "a"), createFolder: true })).rejects.toThrow("can't drive codex");
    await expect(t.live.newSession({ harness: "claude", projectPath: join(dir, "a"), createFolder: true, terminal: true })).rejects.toThrow("no terminal support");
    expect(existsSync(join(dir, "a"))).toBe(false);
  });

  test("a folder TETHER_HIDE_PROJECTS hides can still be made", async () => {
    const dir = scratch();
    const t = setup({ hideProjects: `${dir}/*` });
    expect(t.core.folder(dir)).toBe(dir);
    const target = join(dir, "hidden/x");
    expect(checkFolder(target).state).toBe("missing");
    const { sessionId } = await t.live.newSession({ harness: "claude", projectPath: target, createFolder: true });
    expect(existsSync(target)).toBe(true);
    expect(t.core.sessions.get(sessionId)?.summary.projectPath).toBe(target);
  });
});

describe("context", () => {
  test("a stored session's context comes with its snapshot and follows the store; unknown clears it", async () => {
    const { adapter, core } = setup();
    adapter.addStored("c", [user("a")]);
    let context: { used: number; total: number } | undefined = { used: 10, total: 100 };
    adapter.storedContext = async () => context;
    const snap = await core.subscribe("claude:c");
    expect(snap.state.context).toEqual({ used: 10, total: 100 });
    context = { used: 20, total: 100 };
    adapter.write("c", [user("a"), user("b")]);
    await Bun.sleep(0);
    expect(core.sessions.get("claude:c")!.state.context).toEqual({ used: 20, total: 100 });
    context = undefined;
    adapter.write("c", [user("a"), user("b"), user("c")]);
    await Bun.sleep(0);
    expect(core.sessions.get("claude:c")!.state.context).toBeUndefined();
  });

  test("a subagent shows none, and a harness without storedContext neither", async () => {
    const { adapter, core } = setup();
    adapter.addStored("p/sub", [user("a")], { parentSessionId: "claude:p" });
    adapter.addStored("c", [user("a")]);
    expect((await core.subscribe("claude:c")).state.context).toBeUndefined();
    adapter.storedContext = async () => ({ used: 10, total: 100 });
    expect((await core.subscribe("claude:p/sub")).state.context).toBeUndefined();
  });

  test("plan limits are the account's: the latest report on all its sessions, and on ones opened later", async () => {
    const { adapter, core } = setup();
    adapter.addStored("a", [user("a")]);
    adapter.addStored("b", [user("b")]);
    adapter.addStored("p/sub", [user("c")], { parentSessionId: "claude:p" });
    adapter.addStored("late", [user("d")]);
    await core.subscribe("claude:a");
    await core.subscribe("claude:b");
    await core.subscribe("claude:p/sub");
    core.notePlan("claude", { week: { percent: 10 } });
    core.notePlan("claude", { fiveHour: { percent: 3 } });
    for (const id of ["a", "b"]) expect(core.sessions.get(`claude:${id}`)!.state.plan).toEqual({ week: { percent: 10 }, fiveHour: { percent: 3 } });
    expect(core.sessions.get("claude:p/sub")!.state.plan).toBeUndefined();
    expect((await core.subscribe("claude:late")).state.plan).toEqual({ week: { percent: 10 }, fiveHour: { percent: 3 } });
  });

  test("a complete plan report clears a window the plan no longer has", async () => {
    const { adapter, core } = setup();
    adapter.addStored("a", [user("a")]);
    await core.subscribe("claude:a");
    core.notePlan("claude", { week: { percent: 10 }, fiveHour: { percent: 3 } });
    core.notePlan("claude", { week: { percent: 12 }, complete: true });
    expect(core.sessions.get("claude:a")!.state.plan).toEqual({ week: { percent: 12 } });
  });

  test("a harness that knows its plan limits without a turn reports them on opening", async () => {
    const { adapter, core } = setup();
    adapter.addStored("a", [user("a")]);
    adapter.planUsage = async () => ({ week: { percent: 7 } });
    await core.subscribe("claude:a");
    await Bun.sleep(0);
    expect(core.sessions.get("claude:a")!.state.plan).toEqual({ week: { percent: 7 } });
  });

  test("a stored session's billing comes with its snapshot; none recorded reads Unknown, a failed read too", async () => {
    const { adapter, core } = setup();
    adapter.addStored("a", [user("a")]);
    adapter.addStored("b", [user("b")]);
    adapter.storedBilling = async () => ({ kind: "unknown", label: "Unknown" });
    expect((await core.subscribe("claude:a")).state.billing).toEqual({ kind: "unknown", label: "Unknown" });
    adapter.storedBilling = async () => Promise.reject(new Error("no"));
    expect((await core.subscribe("claude:b")).state.billing).toEqual({ kind: "unknown", label: "Unknown" });
  });
});
