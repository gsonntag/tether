// Each harness's tool hooks as Tether's tool gates (core/toolGates.ts, SPEC §10 Checkpoints):
// Claude's in-process PreToolUse / PostToolUse (the call waits, its tool_use_id is the card's id, a
// subagent's goes to its own sink); Codex's points only after a call (decision 9), never for calls
// a joined turn replays; OpenCode's plugin through the runner's socket, its callID mapped to the
// transcript part, always failing open.

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Sink } from "../core/adapter";
import { toolGateHook, toolGateHooks } from "./claude/toolGate";
import { CodexStream } from "./codex/stream";
import { TestSink } from "./codex/testSink";
import { setDaemonForTests } from "./opencode/daemon";
import { OcDriver } from "./opencode/driver";
import { FakeServe } from "./opencode/fakeServe";
import { registerGate, setGateDirForTests, gateEnv, type GateRequest } from "./opencode/toolGate";
import { OcStream } from "./opencode/stream";
import { PLUGIN } from "./opencode/paths";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "tether-gates-"));
  dirs.push(d);
  return d;
};
const signal = { signal: new AbortController().signal };

// ---------- Claude ----------

test("Claude: PreToolUse waits for the gate, with the call's id and kind; Post* say how it ended", async () => {
  const main = new TestSink();
  const sub = new TestSink();
  let release!: () => void;
  main.gateWait = new Promise((r) => (release = r));
  const hook = toolGateHook((agentId) => (agentId === "agent-1" ? sub : main) as Sink);
  const base = { session_id: "s", transcript_path: "/t", cwd: "/w" };
  let answered = false;
  const pre = hook({ ...base, hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: "/w/a.ts" }, tool_use_id: "toolu_1" }, "toolu_1", signal).then((r) => ((answered = true), r));
  await Bun.sleep(20);
  // The tool waits while the gate does.
  expect(answered).toBe(false);
  expect(main.befores).toEqual([{ toolId: "toolu_1", name: "Edit", kind: "edit", input: { file_path: "/w/a.ts" } }]);
  release();
  // Never changes or denies the call.
  expect(await pre).toEqual({});
  await hook({ ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls" }, tool_response: {}, tool_use_id: "toolu_2" }, "toolu_2", signal);
  await hook({ ...base, hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "x" }, tool_use_id: "toolu_3", error: "boom", agent_id: "agent-1" }, "toolu_3", signal);
  expect(main.afters).toEqual([{ toolId: "toolu_2", name: "Bash", kind: "shell", input: { command: "ls" }, ok: true }]);
  // A subagent's call: its own sink.
  expect(sub.afters).toEqual([{ toolId: "toolu_3", name: "Bash", kind: "shell", input: { command: "x" }, ok: false }]);
  // Other events: nothing.
  expect(await hook({ ...base, hook_event_name: "Stop", stop_hook_active: false } as never, undefined, signal)).toEqual({});
  expect(main.befores).toHaveLength(1);
});

test("Claude: every tool before and after, none in a read-only side chat", () => {
  const h = toolGateHooks(() => new TestSink());
  expect([h.PreToolUse.length, h.PostToolUse.length, h.PostToolUseFailure.length]).toEqual([1, 1, 1]);
  expect(h.PreToolUse[0]!.matcher).toBeUndefined();
  expect(toolGateHooks(() => new TestSink(), true)).toEqual({ PreToolUse: [], PostToolUse: [], PostToolUseFailure: [] });
});

// ---------- Codex ----------

test("Codex: a point after each call that may change files, with its paths and start; none replayed or declined", async () => {
  const sink = new TestSink();
  const s = new CodexStream(sink, "/w", "T");
  s.handle("turn/started", { threadId: "T", turn: { id: "turn1" } });
  const patch = { type: "fileChange", id: "p1", changes: [{ path: "src/a.ts", kind: { type: "update", move_path: "src/b.ts" }, diff: "@@\n-a\n+b\n" }] };
  s.handle("item/started", { threadId: "T", item: { ...patch, status: "inProgress" } });
  const started = Date.now();
  s.handle("item/completed", { threadId: "T", item: { ...patch, status: "completed" } });
  s.handle("item/started", { threadId: "T", item: { type: "commandExecution", id: "c1", command: "/bin/bash -lc 'make'", status: "inProgress" } });
  s.handle("item/completed", { threadId: "T", item: { type: "commandExecution", id: "c1", command: "/bin/bash -lc 'make'", status: "completed", exitCode: 2 } });
  s.handle("item/completed", { threadId: "T", item: { type: "commandExecution", id: "c2", command: "rm -rf /", status: "declined" } });
  // Reads and searches aren't these items at all; an agent message isn't a call.
  s.handle("item/completed", { threadId: "T", item: { type: "agentMessage", id: "m1", text: "done" } });
  expect(sink.befores).toEqual([]);
  expect(sink.afters.map((a) => [a.toolId, a.name, a.kind, a.paths, a.ok, a.afterOnly, typeof a.startedAt, a.overlap])).toEqual([
    ["p1", "apply_patch", "edit", ["src/a.ts", "src/b.ts"], true, true, "number", undefined],
    ["c1", "bash", "shell", undefined, false, true, "number", undefined],
  ]);
  expect(Math.abs(sink.afters[0]!.startedAt! - started)).toBeLessThan(1000);
  // A running turn found on joining (seedTurn): its past calls get no points now.
  const joined = new TestSink();
  const j = new CodexStream(joined, "/w", "T2");
  j.seedTurn({ id: "turn2", status: "inProgress", items: [{ type: "commandExecution", id: "c9", command: "ls", status: "completed", exitCode: 0 }] });
  expect(joined.afters).toEqual([]);
});

test("Codex: calls that overlap another call or a subagent's turn say so; ones alone don't", () => {
  const sink = new TestSink();
  const s = new CodexStream(sink, "/w", "T");
  const cmd = (id: string, status: string) => ({ type: "commandExecution", id, command: `echo ${id}`, status, ...(status === "completed" ? { exitCode: 0 } : {}) });
  const start = (id: string, thread = "T") => s.handle("item/started", { threadId: thread, item: cmd(id, "inProgress") });
  const done = (id: string, thread = "T") => s.handle("item/completed", { threadId: thread, item: cmd(id, "completed") });
  s.handle("turn/started", { threadId: "T", turn: { id: "turn1" } });
  // Alone.
  start("a");
  done("a");
  // Two in parallel: both overlap, whichever ends first.
  start("b");
  start("c");
  done("c");
  done("b");
  // A read-only call (a web search) running beside a command: still another call.
  start("d");
  s.handle("item/started", { threadId: "T", item: { type: "webSearch", id: "w1", query: "x", status: "inProgress" } });
  s.handle("item/completed", { threadId: "T", item: { type: "webSearch", id: "w1", query: "x", status: "completed" } });
  done("d");
  // Alone again.
  start("e");
  done("e");
  // A subagent's turn runs between two calls: the next one overlaps, and the subagent's own calls do.
  s.handle("item/completed", { threadId: "T", item: { type: "subAgentActivity", id: "sp1", kind: "started", agentThreadId: "K", agentPath: "/root/helper" } });
  s.handle("turn/started", { threadId: "K", turn: { id: "kt1" } });
  start("k1", "K");
  done("k1", "K");
  s.handle("turn/completed", { threadId: "K", turn: { id: "kt1", status: "completed" } });
  start("f");
  done("f");
  start("g");
  done("g");
  // Another subagent's turn, then a declined call (no point, changed nothing): the next call's window still holds the subagent's turn.
  s.handle("turn/started", { threadId: "K", turn: { id: "kt2" } });
  s.handle("turn/completed", { threadId: "K", turn: { id: "kt2", status: "completed" } });
  start("x");
  s.handle("item/completed", { threadId: "T", item: { ...cmd("x", "declined") } });
  start("h");
  done("h");
  // A call whose start wasn't seen: it may have run beside anything.
  done("i");
  start("j");
  done("j");
  const main = sink.afters.map((a) => [a.toolId, !!a.overlap]);
  expect(main).toEqual([["a", false], ["c", true], ["b", true], ["d", true], ["e", false], ["f", true], ["g", false], ["h", true], ["i", true], ["j", false]]);
  expect(sink.children.get("K")!.afters.map((a) => [a.toolId, !!a.overlap])).toEqual([["k1", true]]);
});

// ---------- OpenCode ----------

let gateDir: string;
beforeEach(() => {
  gateDir = temp();
  setGateDirForTests(gateDir);
});
afterEach(() => setGateDirForTests(undefined));

/** Tether's plugin as OpenCode loads it, with the server's environment. */
async function plugin(env: Record<string, string>) {
  const saved = { gate: process.env.TETHER_OC_GATE, token: process.env.TETHER_OC_GATE_TOKEN };
  Object.assign(process.env, env);
  const mod: any = await import(PLUGIN);
  const hooks = await mod.Tether();
  const restore = () => {
    for (const [k, v] of [["TETHER_OC_GATE", saved.gate], ["TETHER_OC_GATE_TOKEN", saved.token]] as const) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  return { hooks, restore };
}

test("OpenCode: the plugin's before waits for the runner, its after doesn't; a wrong token or no runner fails open", async () => {
  const env = gateEnv();
  expect(env.TETHER_OC_GATE).toStartWith(gateDir);
  expect(env.TETHER_OC_GATE_TOKEN).toMatch(/^[0-9a-f]{64}$/);
  const got: GateRequest[] = [];
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const off = registerGate({
    owns: (sid) => sid === "ses_1",
    gate: async (g) => {
      got.push(g);
      if (g.phase === "before") await held;
    },
  });
  const { hooks, restore } = await plugin(env);
  try {
    let done = false;
    const before = hooks["tool.execute.before"]({ tool: "edit", sessionID: "ses_1", callID: "call_1" }, { args: { filePath: "/w/a.ts" } }).then(() => (done = true));
    await Bun.sleep(50);
    expect(done).toBe(false);
    release();
    await before;
    await hooks["tool.execute.after"]({ tool: "bash", sessionID: "ses_1", callID: "call_2", args: { command: "ls" } }, { metadata: {} });
    for (let i = 0; i < 20 && got.length < 2; i++) await Bun.sleep(10);
    expect(got).toEqual([
      { phase: "before", sessionID: "ses_1", callID: "call_1", tool: "edit", args: { filePath: "/w/a.ts" }, at: expect.any(Number) },
      { phase: "after", sessionID: "ses_1", callID: "call_2", tool: "bash", args: { command: "ls" }, at: expect.any(Number) },
    ]);
    expect(Math.abs(got[0]!.at! - Date.now())).toBeLessThan(5000);
    // Only what the runner needs: a write's content isn't sent (its key is), a patch's headers are.
    const big = "x".repeat(10_000);
    await hooks["tool.execute.before"]({ tool: "write", sessionID: "ses_1", callID: "call_3" }, { args: { filePath: "/w/b.ts", content: big } });
    await hooks["tool.execute.before"]({ tool: "patch", sessionID: "ses_1", callID: "call_4" }, { args: { patchText: `*** Begin Patch\n*** Update File: a.ts\n@@\n-${big}\n+y\n*** End Patch` } });
    expect(got.slice(2).map((g) => g.args)).toEqual([{ filePath: "/w/b.ts", content: "" }, { patchText: "*** Begin Patch\n*** Update File: a.ts\n*** End Patch" }]);
    got.splice(2);
    // A short content, an edit's strings and any other value: only its key, never what it says.
    await hooks["tool.execute.before"]({ tool: "edit", sessionID: "ses_1", callID: "call_5" }, { args: { filePath: "/w/c.ts", oldString: "secret old", newString: "secret new", extra: { a: 1 } } });
    expect(got[2]!.args).toEqual({ filePath: "/w/c.ts", oldString: "", newString: "", extra: {} });
    got.splice(2);
    // Tether's own tools keep their session stamp, and get no gate.
    const out = { args: {} as Record<string, unknown> };
    await hooks["tool.execute.before"]({ tool: "tether_tether_send", sessionID: "ses_1", callID: "c" }, out);
    expect(out.args._tetherSession).toBe("ses_1");
    expect(got).toHaveLength(2);
    // Someone else's session: answered at once.
    await hooks["tool.execute.before"]({ tool: "edit", sessionID: "ses_other", callID: "c" }, { args: {} });
    expect(got).toHaveLength(2);
  } finally {
    restore();
    off();
  }
  // A wrong token: refused, and the call goes on.
  const bad = await fetch("http://tether/tool-gate", { unix: env.TETHER_OC_GATE, method: "POST", body: JSON.stringify({ token: "0".repeat(64), phase: "before", sessionID: "ses_1", tool: "edit" }) } as RequestInit);
  expect(bad.status).toBe(403);
  // No runner listening: the plugin goes on at once.
  setGateDirForTests(undefined);
  const gone = await plugin({ TETHER_OC_GATE: join(gateDir, "nothing.sock"), TETHER_OC_GATE_TOKEN: "x" });
  const t0 = performance.now();
  await gone.hooks["tool.execute.before"]({ tool: "edit", sessionID: "ses_1", callID: "c" }, { args: {} });
  expect(performance.now() - t0).toBeLessThan(500);
  gone.restore();
});

test("OpenCode: a call id names the newest tool part with it", () => {
  const s = new OcStream();
  s.message({ id: "msg_1", role: "assistant", sessionID: "ses", time: { created: 1 } } as never);
  s.part({ id: "prt_a", messageID: "msg_1", type: "tool", tool: "edit", callID: "call_1", state: { status: "running", input: {} } } as never);
  s.message({ id: "msg_2", role: "assistant", sessionID: "ses", time: { created: 2 } } as never);
  s.part({ id: "prt_b", messageID: "msg_2", type: "tool", tool: "edit", callID: "call_1", state: { status: "running", input: {} } } as never);
  expect(s.toolByCall("call_1")?.id).toBe("prt_b");
  expect(s.toolByCall("call_9")).toBeUndefined();
});

test("OpenCode: the driver gates its session's calls under the tool part's id (one reported a moment late too)", async () => {
  const fake = new FakeServe();
  setDaemonForTests(fake.endpoint);
  const dir = temp();
  try {
    fake.sessions.set("ses_g", { id: "ses_g", directory: dir, title: "T", agent: "build", model: { id: "fake-model", providerID: "fake", variant: "default" } });
    const sink = new TestSink();
    const d = await OcDriver.open("ses_g", dir, { permissionMode: "default" }, sink);
    const env = gateEnv();
    const post = (body: object) => fetch("http://tether/tool-gate", { unix: env.TETHER_OC_GATE, method: "POST", body: JSON.stringify({ token: env.TETHER_OC_GATE_TOKEN, ...body }) } as RequestInit);
    fake.push({ type: "message.updated", properties: { sessionID: "ses_g", info: { id: "msg_1", sessionID: "ses_g", role: "assistant", time: { created: 1 } } } });
    fake.push({ type: "message.part.updated", properties: { sessionID: "ses_g", part: { id: "prt_1", messageID: "msg_1", sessionID: "ses_g", type: "tool", tool: "edit", callID: "call_1", state: { status: "pending", input: {} } } } });
    for (let i = 0; i < 100 && !sink.t.findTool("prt_1"); i++) await Bun.sleep(10);
    await post({ phase: "before", sessionID: "ses_g", callID: "call_1", tool: "edit", args: { filePath: join(dir, "a.ts") } });
    expect(sink.befores).toEqual([{ toolId: "prt_1", callId: "call_1", name: "edit", kind: "edit", input: { filePath: join(dir, "a.ts") } }]);
    // The part arrives after the plugin asked: waited for.
    const late = post({ phase: "before", sessionID: "ses_g", callID: "call_2", tool: "bash", args: { command: "ls" } });
    await Bun.sleep(60);
    fake.push({ type: "message.part.updated", properties: { sessionID: "ses_g", part: { id: "prt_2", messageID: "msg_1", sessionID: "ses_g", type: "tool", tool: "bash", callID: "call_2", state: { status: "pending", input: {} } } } });
    await late;
    expect(sink.befores[1]).toEqual({ toolId: "prt_2", callId: "call_2", name: "bash", kind: "shell", input: { command: "ls" } });
    await post({ phase: "after", sessionID: "ses_g", callID: "call_2", tool: "bash", args: { command: "ls" }, error: true });
    for (let i = 0; i < 50 && !sink.afters.length; i++) await Bun.sleep(10);
    expect(sink.afters).toEqual([{ toolId: "prt_2", callId: "call_2", name: "bash", kind: "shell", input: { command: "ls" }, ok: false }]);
    // A read changes no files: answered at once (no part waited for), and no gate.
    const t0 = performance.now();
    await post({ phase: "before", sessionID: "ses_g", callID: "call_r", tool: "read", args: { filePath: join(dir, "a.ts") } });
    expect(performance.now() - t0).toBeLessThan(150);
    expect(sink.befores).toHaveLength(2);
    // The time the plugin asked goes with the call (the runner's wait counts from it).
    fake.push({ type: "message.part.updated", properties: { sessionID: "ses_g", part: { id: "prt_5", messageID: "msg_1", sessionID: "ses_g", type: "tool", tool: "edit", callID: "call_5", state: { status: "pending", input: {} } } } });
    for (let i = 0; i < 100 && !sink.t.findTool("prt_5"); i++) await Bun.sleep(10);
    await post({ phase: "before", sessionID: "ses_g", callID: "call_5", tool: "edit", args: { filePath: join(dir, "a.ts") }, at: 1234 });
    expect(sink.befores[2]).toEqual({ toolId: "prt_5", callId: "call_5", name: "edit", kind: "edit", input: { filePath: join(dir, "a.ts") }, startedAt: 1234 });
    sink.befores.splice(2);
    // Closed: its calls aren't its any more.
    await d.close();
    await post({ phase: "before", sessionID: "ses_g", callID: "call_3", tool: "edit", args: {} });
    expect(sink.befores).toHaveLength(2);
  } finally {
    setDaemonForTests(undefined);
    fake.stop();
  }
});

test("OpenCode: a private host passes the runner's gates on to its server, never takes the socket, and stops on SIGTERM", async () => {
  const dir = temp();
  const data = join(dir, "data");
  const home = join(dir, "home");
  const seen = join(dir, "server-env.json");
  // A stand-in for `opencode serve`: says what it was given, answers the health check.
  const bin = join(dir, "opencode");
  writeFileSync(bin, `#!${process.execPath}\nconst a = process.argv;\nrequire("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ ...process.env, PID: String(process.pid) }));\nBun.serve({ hostname: "127.0.0.1", port: Number(a[a.indexOf("--port") + 1]), fetch: () => new Response("ok") });\n`, { mode: 0o755 });
  const host = Bun.spawn([process.execPath, join(import.meta.dir, "opencode", "privateHost.ts"), home, "azure", "h1", "https://example.invalid", bin], {
    // As the runner starts it (sources.ts): its data folder, the gates' socket and token; not under test.
    env: { PATH: process.env.PATH ?? "", HOME: dir, TETHER_DATA_DIR: data, TETHER_GATEWAY_KEY: "not-a-key", TETHER_OC_MODELS: "[]", TETHER_OC_GATE: join(dir, "runner-gate.sock"), TETHER_OC_GATE_TOKEN: "a".repeat(64) },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  try {
    for (let i = 0; i < 150 && !existsSync(join(home, "server.json")); i++) await Bun.sleep(100);
    expect(existsSync(join(home, "server.json"))).toBe(true);
    const env = JSON.parse(readFileSync(seen, "utf8"));
    expect([env.TETHER_OC_GATE, env.TETHER_OC_GATE_TOKEN]).toEqual([join(dir, "runner-gate.sock"), "a".repeat(64)]);
    // The runner's socket stays the runner's: the host made none of its own.
    expect(existsSync(data) ? readdirSync(data).filter((f) => f.startsWith("opencode-gate")) : []).toEqual([]);
    host.kill("SIGTERM");
    const code = await Promise.race([host.exited, Bun.sleep(5000).then(() => "still running")]);
    expect(code).not.toBe("still running");
  } finally {
    host.kill("SIGKILL");
    // The stand-in too, should the host have left it.
    try {
      process.kill(Number(JSON.parse(readFileSync(seen, "utf8")).PID), "SIGKILL");
    } catch {}
    // Its config folder is read-only while it serves.
    Bun.spawnSync(["chmod", "-R", "u+w", dir]);
  }
}, 30_000);
