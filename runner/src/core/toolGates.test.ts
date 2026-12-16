// Tool gates (SPEC §10 Checkpoints): a harness's `beforeTool` waits for every listener, at most the
// cap, and never fails; `afterTool` reaches listeners at once; a subagent's calls are on its main
// session's turn; a session with nothing listening, or a provisional one, waits on nothing.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../config";
import { RequestBroker } from "./broker";
import { EventBus } from "./bus";
import type { CoreEvents } from "./events";
import { FakeAdapter, idle, subagent, type Step } from "./fakeAdapter";
import { LiveControl } from "./live";
import { Prefs } from "./prefs";
import { SessionCore } from "./sessions";
import { ToolGates, type GateCall, type GateEnd } from "./toolGates";
import { BufferedSink } from "./bufferedSink";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((f) => f()));

const call: GateCall = { toolId: "t1", name: "Edit", kind: "edit", input: {}, sessionId: "s", cwd: "/", at: 0 };

test("before waits for its listeners, at most the cap; a failing one doesn't stop the call", async () => {
  const logs: string[] = [];
  const g = new ToolGates((l) => logs.push(l), 80);
  // Nothing listening: at once.
  let t0 = performance.now();
  await g.runBefore(call);
  expect(performance.now() - t0).toBeLessThan(20);
  const done: string[] = [];
  const offA = g.onBefore(async () => {
    await Bun.sleep(30);
    done.push("a");
  });
  g.onBefore(async () => {
    throw new Error("broken");
  });
  await g.runBefore(call);
  expect(done).toEqual(["a"]);
  expect(logs).toEqual(["s: a tool gate failed: broken"]);
  // One that hangs: the call goes on at the cap.
  offA();
  g.onBefore(() => new Promise(() => {}));
  t0 = performance.now();
  await g.runBefore(call);
  const waited = performance.now() - t0;
  expect(waited).toBeGreaterThanOrEqual(75);
  expect(waited).toBeLessThan(400);
});

test("after reaches listeners at once, and a throwing one is only logged", () => {
  const logs: string[] = [];
  const g = new ToolGates((l) => logs.push(l));
  const got: GateEnd[] = [];
  g.onAfter((c) => void got.push(c));
  g.onAfter(() => {
    throw new Error("no");
  });
  g.runAfter({ ...call, ok: false, afterOnly: true });
  expect(got).toMatchObject([{ toolId: "t1", ok: false, afterOnly: true }]);
  expect(logs).toEqual(["s: a tool gate failed after a call: no"]);
});

function setup() {
  const adapter = new FakeAdapter();
  const bus = new EventBus<CoreEvents>();
  const f = join(mkdtempSync(join(tmpdir(), "tether-gates-")), "runner.json");
  saveConfig({ runnerId: "test" }, f);
  const gates = new ToolGates(() => {}, 200);
  const core = new SessionCore({ adapters: [adapter], bus, send: () => true, epoch: crypto.randomUUID(), prefs: new Prefs(f), evictMs: 1000, log: () => {}, gates });
  const live = new LiveControl(core, new RequestBroker([], {}), { idleMs: 60_000 });
  cleanups.push(() => core.stop());
  const befores: GateCall[] = [];
  const afters: GateEnd[] = [];
  gates.onBefore(async (c) => void befores.push(c));
  gates.onAfter((c) => void afters.push(c));
  return { adapter, core, live, befores, afters };
}

const gated = (toolId: string, name = "Edit"): Step => async (s) => {
  await s.beforeTool!({ toolId, name, kind: "edit", input: { file_path: "a" } });
  s.afterTool!({ toolId, name, kind: "edit", input: { file_path: "a" }, ok: true });
};

test("a driver's gates reach modules on its session; a subagent's on its main session's", async () => {
  const { adapter, core, live, befores, afters } = setup();
  adapter.addStored("s1", [], { projectPath: "/work" });
  adapter.script = () => [gated("main1"), subagent("s1/agent1", "toolu_A", [gated("sub1", "Write")]), idle];
  await core.open("claude:s1");
  await live.send("claude:s1", "go");
  for (let i = 0; i < 50 && afters.length < 2; i++) await Bun.sleep(10);
  expect(befores.map((c) => [c.toolId, c.name, c.sessionId, c.childSessionId, c.cwd])).toEqual([
    ["main1", "Edit", "claude:s1", undefined, "/work"],
    ["sub1", "Write", "claude:s1", "claude:s1/agent1", "/work"],
  ]);
  expect(afters.map((c) => [c.toolId, c.sessionId, c.ok])).toEqual([
    ["main1", "claude:s1", true],
    ["sub1", "claude:s1", true],
  ]);
});

test("a provisional (buffered) sink takes no point until it's live, then passes them on", async () => {
  const b = new BufferedSink();
  const seen: string[] = [];
  await b.beforeTool({ toolId: "x", name: "Edit", kind: "edit", input: {} });
  b.afterTool({ toolId: "x", name: "Edit", kind: "edit", input: {}, ok: true });
  expect(seen).toEqual([]);
  b.commit({ event() {}, message: () => undefined, state() {}, request: async () => ({ allow: true }), subagent: () => b, beforeTool: async (t) => void seen.push(`before ${t.toolId}`), afterTool: (t) => void seen.push(`after ${t.toolId}`) });
  await b.beforeTool({ toolId: "y", name: "Edit", kind: "edit", input: {} });
  b.afterTool({ toolId: "y", name: "Edit", kind: "edit", input: {}, ok: true });
  expect(seen).toEqual(["before y", "after y"]);
});
