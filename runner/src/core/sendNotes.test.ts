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
import { FakeAdapter } from "./fakeAdapter";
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
