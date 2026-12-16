// Send notes (core/sendNotes.ts): a module's line goes in front of the person's next message to the
// harness and is taken once that went; Tether's own sends carry none, and a send that fails leaves it.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../config";
import { RequestBroker } from "./broker";
import { EventBus } from "./bus";
import type { CoreEvents } from "./events";
import { FakeAdapter, idle as idleStep, say } from "./fakeAdapter";
import { sessionMessage, tetherOrigin } from "../../../shared/fromTether";
import { LiveControl } from "./live";
import { Prefs } from "./prefs";
import { SendNotes } from "./sendNotes";
import { SessionCore } from "./sessions";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((f) => f()));

function setup() {
  const adapter = new FakeAdapter();
  const bus = new EventBus<CoreEvents>();
  const f = join(mkdtempSync(join(tmpdir(), "tether-notes-")), "runner.json");
  saveConfig({ runnerId: "test" }, f);
  const prefs = new Prefs(f);
  const sendNotes = new SendNotes(() => {});
  const core = new SessionCore({ adapters: [adapter], bus, send: () => true, epoch: crypto.randomUUID(), prefs, evictMs: 60_000, log: () => {}, sendNotes });
  const live = new LiveControl(core, new RequestBroker([], {}), { idleMs: 60_000 });
  cleanups.push(() => core.stop());
  /** one note for claude:s1 until it's taken */
  let note: string | undefined;
  const taken: string[] = [];
  sendNotes.on((id) => (id === "claude:s1" && note ? { line: note, sent: () => (taken.push(note!), (note = undefined)) } : undefined));
  return { adapter, core, live, set: (l: string) => (note = l), taken, sent: () => adapter.drivers.flatMap((d) => d.sent) };
}

const idle = async (core: SessionCore, id: string) => {
  const s = await core.open(id);
  for (let i = 0; i < 100 && (s.state.status !== "idle" || s.sending); i++) await Bun.sleep(5);
};

test("the person's next message carries the line in front, once; the transcript has it too", async () => {
  const { adapter, core, live, set, taken, sent } = setup();
  adapter.addStored("s1", []);
  set("[Tether: files restored] Files were restored.");
  await live.send("claude:s1", "go on");
  await idle(core, "claude:s1");
  await live.send("claude:s1", "and then");
  await idle(core, "claude:s1");
  expect(sent()).toEqual(["[Tether: files restored] Files were restored.\n\ngo on", "and then"]);
  expect(taken).toEqual(["[Tether: files restored] Files were restored."]);
  const s = await core.open("claude:s1");
  const users = s.transcript!.messages.filter((m) => m.role === "user").map((m) => (m.parts[0] as { text: string }).text);
  expect(users[0]).toBe("[Tether: files restored] Files were restored.\n\ngo on");
});

test("Tether's own sends carry none; a send that fails leaves the line for the next", async () => {
  const { adapter, core, live, set, taken, sent } = setup();
  adapter.addStored("s1", []);
  adapter.addStored("s2", []);
  set("[Tether: files restored] Files were restored.");
  await live.send("claude:s1", "[From Tether] the runner restarted", [], { tether: true });
  await idle(core, "claude:s1");
  // Another session's message: none of this one's notes.
  await live.send("claude:s2", "elsewhere");
  await idle(core, "claude:s2");
  expect(sent()).toEqual(["[From Tether] the runner restarted", "elsewhere"]);
  expect(taken).toEqual([]);
  const d = adapter.drivers.find((x) => x.nativeId === "s1")!;
  d.sendError = new Error("harness down");
  await expect(live.send("claude:s1", "try")).rejects.toThrow("harness down");
  expect(taken).toEqual([]);
  d.sendError = undefined;
  await idle(core, "claude:s1");
  await live.send("claude:s1", "again");
  await idle(core, "claude:s1");
  expect(d.sent.at(-1)).toBe("[Tether: files restored] Files were restored.\n\nagain");
  expect(taken).toHaveLength(1);
});

test("a message from the queue is the person's too", async () => {
  const { adapter, core, live, set, sent } = setup();
  adapter.addStored("s1", []);
  set("[Tether: files restored] Files were restored.");
  const release = live.hold("claude:s1", "Restoring files…");
  await live.send("claude:s1", "queued one");
  expect(sent()).toEqual([]);
  release();
  for (let i = 0; i < 100 && !sent().length; i++) await Bun.sleep(10);
  expect(sent()).toEqual(["[Tether: files restored] Files were restored.\n\nqueued one"]);
});

test("a person's steer into a running turn carries it (a turn Tether's own send started)", async () => {
  const { adapter, core, live, set, taken } = setup();
  adapter.capabilities = { ...adapter.capabilities, canSteer: true };
  adapter.addStored("s1", []);
  // A turn that runs until told otherwise, started on the person's behalf (a peer's message, say).
  adapter.script = () => [];
  await live.send("claude:s1", "[From Tether] a peer asks", [], { tether: true });
  const s = await core.open("claude:s1");
  expect(s.state.status).toBe("running");
  set("[Tether: files restored] Files were restored.");
  await live.steer("claude:s1", "also this");
  const d = adapter.drivers.find((x) => x.nativeId === "s1")!;
  expect(d.sent).toEqual(["[From Tether] a peer asks"]);
  expect(d.steered).toEqual(["[Tether: files restored] Files were restored.\n\nalso this"]);
  expect(taken).toHaveLength(1);
  await live.steer("claude:s1", "and this");
  expect(d.steered.at(-1)).toBe("and this");
});

test("with only background work running, the person's message goes as a steer and carries it", async () => {
  const { adapter, core, live, set, taken } = setup();
  adapter.addStored("s1", []);
  await live.send("claude:s1", "start");
  await idle(core, "claude:s1");
  const d = adapter.drivers.find((x) => x.nativeId === "s1")!;
  // The main agent is free; a background subagent runs on.
  d.freeBeside = true;
  set("[Tether: files restored] Files were restored.");
  await live.send("claude:s1", "while it runs");
  expect(d.sent).toEqual(["start"]);
  expect(d.steered).toEqual(["[Tether: files restored] Files were restored.\n\nwhile it runs"]);
  expect(taken).toHaveLength(1);
  // From the queue the same way; Tether's own, none.
  set("[Tether: files restored] Again.");
  await live.send("claude:s1", "[From Tether] note", [], { tether: true });
  expect(d.steered.at(-1)).toBe("[From Tether] note");
  const release = live.hold("claude:s1", "Restoring files…");
  await live.send("claude:s1", "queued");
  release();
  for (let i = 0; i < 100 && d.steered.length < 3; i++) await Bun.sleep(10);
  expect(d.steered.at(-1)).toBe("[Tether: files restored] Again.\n\nqueued");
  expect(taken).toHaveLength(2);
});

test("a source change's carry: the new thread gets it with the person's message, taken only once the carry is done", async () => {
  const { adapter, core, live, set, taken } = setup();
  adapter.capabilities = { ...adapter.capabilities, sourceCarry: true };
  adapter.addStored("s1", []);
  await live.send("claude:s1", "before");
  await idle(core, "claude:s1");
  let n = 0;
  let fail = false;
  live.carrier = async () => {
    const nativeId = `carried-${++n}`;
    adapter.addStored(nativeId, []);
    const id = `claude:${nativeId}`;
    core.o.prefs.set(id, { carrying: true, projectPath: "/p" });
    await live.resumeLive(await core.open(id));
    if (fail) adapter.drivers.at(-1)!.sendError = new Error("new thread down");
    return id;
  };
  set("[Tether: files restored] Files were restored.");
  // A carry that fails: the note stays for the next message.
  fail = true;
  core.o.prefs.set("claude:s1", { nextSource: "anthropic" });
  await expect(live.send("claude:s1", "on a key")).rejects.toThrow("new thread down");
  expect(taken).toEqual([]);
  fail = false;
  core.o.prefs.set("claude:s1", { nextSource: "anthropic" });
  await live.send("claude:s1", "on a key");
  const to = adapter.drivers.find((x) => x.nativeId === "carried-2")!;
  expect(to.sent).toEqual(["[Tether: files restored] Files were restored.\n\non a key"]);
  expect(taken).toHaveLength(1);
  expect((await core.open("claude:s1")).movedTo).toBe("claude:carried-2");
});

test("a steer right behind a send that carries it doesn't carry it again", async () => {
  const { adapter, core, live, set, taken } = setup();
  adapter.capabilities = { ...adapter.capabilities, canSteer: true };
  adapter.addStored("s1", []);
  adapter.script = () => [];
  set("[Tether: files restored] Files were restored.");
  let let_go!: () => void;
  const gate = new Promise<void>((r) => (let_go = r));
  adapter.onDriver = (d) => void (d.beforeSend = () => gate);
  const first = live.send("claude:s1", "first");
  const s = await core.open("claude:s1");
  for (let i = 0; i < 200 && !(s.sending && s.sentOut === s.sending); i++) await Bun.sleep(5);
  s.setState({ status: "running" });
  const steer = live.steer("claude:s1", "second");
  await Bun.sleep(20);
  let_go();
  await Promise.all([first, steer]);
  const d = adapter.drivers.find((x) => x.nativeId === "s1")!;
  expect(d.sent).toEqual(["[Tether: files restored] Files were restored.\n\nfirst"]);
  expect(d.steered).toEqual(["second"]);
  expect(taken).toHaveLength(1);
});

test("a command or a message with one of Tether's markers goes as it is: the note waits for the next plain message", async () => {
  const { adapter, core, live, set, taken, sent } = setup();
  adapter.addStored("s1", []);
  set("[Tether: files restored] Files were restored.");
  // The harness's own command (a skill, /compact): it must start with "/".
  await live.send("claude:s1", "/compact keep the plan");
  await idle(core, "claude:s1");
  // A peer's message from the person's queue: its marker must stay first.
  const peer = sessionMessage({ id: "claude:p", title: "Peer" }, "please look");
  await live.send("claude:s1", peer);
  await idle(core, "claude:s1");
  expect(taken).toEqual([]);
  await live.send("claude:s1", "plain");
  await idle(core, "claude:s1");
  expect(sent()).toEqual(["/compact keep the plan", peer, "[Tether: files restored] Files were restored.\n\nplain"]);
  expect(taken).toHaveLength(1);
  const s = await core.open("claude:s1");
  expect(tetherOrigin(s.transcript!.messages.filter((m) => m.role === "user").map((m) => (m.parts[0] as { text: string }).text)[1]!)).toMatchObject({ origin: { kind: "session" } });
});

test("a send the harness refused (a rate limit), then its retry: the note goes with the retry once, and not after", async () => {
  const { adapter, core, live, set, taken } = setup();
  adapter.addStored("s1", []);
  live.retries.gapMs = 1;
  live.retries.time = (_attempt, now) => now + 10;
  adapter.script = () => (adapter.drivers[0]?.sent.length === 1
    ? [() => { throw Object.assign(new Error("Rate limited"), { rateLimit: { retryAt: Date.now() - 1 } }); }]
    : [say("ok", "ok"), idleStep]);
  set("[Tether: files restored] Files were restored.");
  await live.send("claude:s1", "go on");
  const s = await core.open("claude:s1");
  const d = () => adapter.drivers[0]!;
  for (let i = 0; i < 300 && !(d().sent.length === 2 && !s.retry && s.state.status === "idle"); i++) await Bun.sleep(10);
  // The refused send had it; the retry has it once (asked again), and that took it.
  expect(d().sent).toEqual(["[Tether: files restored] Files were restored.\n\ngo on", "[Tether: files restored] Files were restored.\n\ngo on"]);
  expect(taken).toHaveLength(1);
  await live.send("claude:s1", "next");
  await idle(core, "claude:s1");
  expect(d().sent.at(-1)).toBe("next");
});

test("a carry whose handover fails after the new thread answered: the note stays for this thread's next message", async () => {
  const { adapter, core, live, set, taken } = setup();
  adapter.capabilities = { ...adapter.capabilities, sourceCarry: true };
  adapter.addStored("s1", []);
  live.carrier = async () => {
    adapter.addStored("carried", []);
    core.o.prefs.set("claude:carried", { carrying: true, projectPath: "/p" });
    await live.resumeLive(await core.open("claude:carried"));
    return "claude:carried";
  };
  (live as unknown as { replaceWith: () => Promise<void> }).replaceWith = async () => {
    throw new Error("handover failed");
  };
  set("[Tether: files restored] Files were restored.");
  core.o.prefs.set("claude:s1", { nextSource: "anthropic" });
  await expect(live.send("claude:s1", "on a key")).rejects.toThrow("handover failed");
  expect(adapter.drivers.find((x) => x.nativeId === "carried")!.sent).toEqual(["[Tether: files restored] Files were restored.\n\non a key"]);
  expect(taken).toEqual([]);
});
