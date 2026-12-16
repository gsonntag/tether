import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TestSink } from "../codex/testSink";
import { forgetVersionsForTests, HARNESS_BINS } from "../detect";
import { AgyDriver } from "./driver";
import { gateHookDir, hooksIn } from "./hooks";
import { agyPaths, agyToolKind, GATE_MATCHER, gateArgs, gateCommand, gateOf, gatesFit, gatesJson, setAgyGateDirForTests } from "./toolGate";

const root = mkdtempSync(join(tmpdir(), "tether-agy-gates-"));
process.env.AGY_HOME = join(root, "home");
hooksIn(join(root, "data"));
const was = HARNESS_BINS.antigravity;
beforeAll(() => {
  // `agy` is the fake, given its arguments (the hook folders, `--version`).
  const bin = join(root, "agy");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fakeAgy.ts")}" "$@"\n`);
  chmodSync(bin, 0o755);
  HARNESS_BINS.antigravity = bin;
});
afterAll(() => {
  HARNESS_BINS.antigravity = was;
  for (const d of [gateHookDir(), join(gateHookDir(), ".agents"), join(root, "data", "antigravity-hooks"), join(root, "data", "antigravity-hooks", ".agents")]) if (existsSync(d)) chmodSync(d, 0o700);
  rmSync(root, { recursive: true, force: true });
});

let n = 0;
let sockDir: string;
beforeEach(() => {
  sockDir = mkdtempSync(join(root, `s${n++}-`));
  setAgyGateDirForTests(sockDir);
  forgetVersionsForTests();
  delete process.env.FAKE_AGY_VERSION;
});
afterEach(() => setAgyGateDirForTests(undefined));

const until = async (f: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(10);
  }
};

/** A throwaway project with a.txt saying hello. */
function project() {
  const dir = mkdtempSync(join(root, "p-"));
  writeFileSync(join(dir, "a.txt"), "hello\n");
  return dir;
}

test("the matcher takes the calls that may change files, and MCP tools; not reads, searches, the browser or subagents", () => {
  const m = new RegExp(GATE_MATCHER);
  for (const t of ["run_command", "send_command_input", "edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "sed_file", "delete_file", "call_mcp_tool", "mcp_github_create_file"]) expect([t, m.test(t)]).toEqual([t, true]);
  for (const t of ["view_file", "read_file", "grep_search", "find_by_name", "list_dir", "browser_click_element", "invoke_subagent", "send_message", "x_run_command", "run_command_x"]) expect([t, m.test(t)]).toEqual([t, false]);
  expect([agyToolKind("edit_file"), agyToolKind("write_to_file"), agyToolKind("run_command"), agyToolKind("mcp_x_y")]).toEqual(["edit", "write", "shell", "other"]);
  expect(agyPaths({ TargetFile: "/w/a", Path: "/w/a", CodeContent: "x" })).toEqual(["/w/a"]);
  expect(agyPaths({ CommandLine: "ls" })).toBeUndefined();
});

test("a hook's input as a gate: phase, conversation, ACP's id, slim arguments; an after's error and result", () => {
  const big = "x".repeat(10_000);
  expect(gateOf({ hookEventName: "PreToolUse", conversationId: "c1", rootConversationId: "c0", toolCall: { id: "call_1", name: "write_to_file", args: { TargetFile: "/w/a", CodeContent: "short", Instruction: "x", Overwrite: true, Nested: { a: 1 } } }, lastUserInput: "hi" })).toEqual({
    phase: "before",
    conversationId: "c1",
    rootConversationId: "c0",
    toolId: "call_1",
    tool: "write_to_file",
    args: { TargetFile: "/w/a", CodeContent: "", Instruction: "", Overwrite: true },
  });
  expect(gateOf({ hookEventName: "PreToolUse", conversationId: "c1", toolCall: { name: "run_command", args: { CommandLine: "ls", Cwd: "/w" } } })?.args).toEqual({ CommandLine: "ls", Cwd: "/w" });
  expect(gateOf({ hookEventName: "PreToolUse", conversationId: "c1", toolCall: { name: "run_command", args: { CommandLine: big } } })?.args).toEqual({ CommandLine: "" });
  expect(gateOf({ hookEventName: "PostToolUse", conversationId: "c1", toolCall: { id: "call_2", name: "run_command", args: {} }, error: "exit status 1", result: "Background command ID: 7" })).toMatchObject({ phase: "after", error: true, result: "Background command ID: 7" });
  expect(gateOf({ hookEventName: "PostToolUse", conversationId: "c1", toolCall: { id: "call_2", name: "run_command", args: {} }, error: "" })).not.toHaveProperty("error");
  expect(gateOf({ hookEventName: "Stop", conversationId: "c1", toolCall: { name: "x" } })).toBeUndefined();
  expect(gateOf({ hookEventName: "PreToolUse", toolCall: { name: "x" } })).toBeUndefined();
});

test("only Antigravity 1.5.30 or later gets the gates (before it, a hook's {} denied the call)", async () => {
  expect([gatesFit("1.5.29"), gatesFit("1.5.30"), gatesFit("1.5.32"), gatesFit("1.6.0"), gatesFit(null), gatesFit("x")]).toEqual([false, true, true, true, false, false]);
  expect(await gateArgs("1.5.29")).toEqual([]);
  expect(await gateArgs(null)).toEqual([]);
  // The installed one is asked when the runner hasn't seen it yet.
  process.env.FAKE_AGY_VERSION = "1.5.25";
  expect(await gateArgs()).toEqual([]);
  forgetVersionsForTests();
  process.env.FAKE_AGY_VERSION = "1.5.31";
  const args = await gateArgs();
  expect(args).toEqual(["--add-dir", gateHookDir()]);
  // Sealed as the subagent hook's folder is: hooks.json alone, nothing writable.
  expect(readdirSync(gateHookDir())).toEqual([".agents"]);
  expect(readdirSync(join(gateHookDir(), ".agents"))).toEqual(["hooks.json"]);
  for (const p of [gateHookDir(), join(gateHookDir(), ".agents"), join(gateHookDir(), ".agents", "hooks.json")]) expect(lstatSync(p).mode & 0o222).toBe(0);
  const spec = JSON.parse(readFileSync(join(gateHookDir(), ".agents", "hooks.json"), "utf8"));
  expect(Object.keys(spec)).toEqual(["tether-steps"]);
  expect(spec["tether-steps"].PreToolUse[0]).toMatchObject({ matcher: GATE_MATCHER, hooks: [{ type: "command", timeout: 15 }] });
  expect(spec["tether-steps"].PreToolUse[0].hooks[0].command).toContain("-m 5 --unix-socket");
  expect(spec["tether-steps"].PostToolUse[0].hooks[0].command).toContain("-m 2 --unix-socket");
  // No socket (no runner): no gates either.
  setAgyGateDirForTests(undefined);
  expect(await gateArgs("1.5.32")).toEqual([]);
});

test("the hook prints {} and exits at once when the runner is gone, with curl and without", async () => {
  const gone = { path: join(sockDir, "nothing.sock"), token: "0".repeat(64) };
  for (const curl of [undefined, null] as const) {
    const t0 = performance.now();
    const p = Bun.spawn(["sh", "-c", gateCommand(gone, 5, curl === undefined ? Bun.which("curl") : null)], { stdin: new Blob([JSON.stringify({ hookEventName: "PreToolUse" })]), stdout: "pipe" });
    expect(await new Response(p.stdout).text()).toBe("{}\n");
    expect(await p.exited).toBe(0);
    expect(performance.now() - t0).toBeLessThan(3000);
  }
  expect(gatesJson(gone, null)).toContain(process.execPath);
});

test("a turn's edit and command each wait for their point before they run, under the tool cards' ids; reads get none; nothing shows in the transcript", async () => {
  const dir = project();
  const sink = new TestSink();
  let release!: () => void;
  sink.gateWait = new Promise<void>((r) => (release = r));
  const d = await AgyDriver.open("s-gates", dir, { permissionMode: "accept-edits" }, sink);
  try {
    await d.send("edit and run");
    await until(() => sink.befores.length === 1);
    // Held: the edit hasn't happened.
    await Bun.sleep(200);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("hello\n");
    expect(sink.befores[0]).toEqual({ toolId: "call_e1", callId: "call_e1", name: "edit_file", kind: "edit", input: { Path: join(dir, "a.txt"), Target: "", Replacement: "" }, paths: [join(dir, "a.txt")] });
    release();
    await until(() => sink.status === "idle");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("hi\n");
    expect(readFileSync(join(dir, "made.txt"), "utf8")).toBe("made\n");
    expect(sink.befores.map((b) => [b.toolId, b.name, b.kind])).toEqual([
      ["call_e1", "edit_file", "edit"],
      ["call_r1", "run_command", "shell"],
    ]);
    expect(sink.befores[1]!.input).toEqual({ CommandLine: "echo made > made.txt", WaitMsBeforeAsync: 5000, command: "echo made > made.txt" });
    await until(() => sink.afters.length === 2);
    expect(sink.afters.map((a) => [a.toolId, a.kind, a.ok])).toEqual([
      ["call_e1", "edit", true],
      ["call_r1", "shell", true],
    ]);
    // The gates' ids are the transcript's tool part ids.
    const tools = sink.t.messages.flatMap((m) => m.parts.filter((p) => p.type === "tool").map((p) => (p as { id: string }).id));
    expect(tools).toEqual(["call_e1", "call_r1", "call_v1"]);
    expect(sink.t.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    // Every hook said "nothing to change".
    await d.send("hooks?");
    await until(() => sink.status === "idle" && sink.t.messages.length === 4);
    const said = JSON.parse((sink.t.messages[3]!.parts[0] as { text: string }).text) as string[];
    expect(said.length).toBe(4);
    expect(new Set(said)).toEqual(new Set(["{}\n"]));
  } finally {
    await d.close();
  }
});

test("fails open: a runner that stopped listening, or a conversation no session owns, lets the call run at once", async () => {
  const dir = project();
  const sink = new TestSink();
  // Never released: a gate that came would hold the call.
  sink.gateWait = new Promise<void>(() => {});
  const d = await AgyDriver.open("s-gone", dir, {}, sink);
  try {
    setAgyGateDirForTests(undefined);
    const t0 = performance.now();
    await d.send("edit and run");
    await until(() => sink.status === "idle");
    expect(performance.now() - t0).toBeLessThan(3000);
    expect(readFileSync(join(dir, "made.txt"), "utf8")).toBe("made\n");
    expect(sink.befores).toEqual([]);
  } finally {
    await d.close();
  }
});

test("the socket: a wrong token is refused; a subagent's call goes to its session's sink, one not known yet to the session's; an unknown conversation is answered at once; a command left running is told", async () => {
  const dir = project();
  const sink = new TestSink();
  const d = await AgyDriver.open("s-route", dir, {}, sink);
  const sock = join(sockDir, "agy-gate.sock");
  const token = readFileSync(join(sockDir, "agy-gate.key"), "utf8").trim();
  const post = (body: object, t = token) => fetch("http://localhost/agy-gate", { unix: sock, method: "POST", headers: { "x-tether-gate": t }, body: JSON.stringify(body) } as RequestInit);
  try {
    expect((await post({}, "1".repeat(64))).status).toBe(403);
    const call = (conv: string, rootConv?: string) => ({ hookEventName: "PreToolUse", conversationId: conv, ...(rootConv ? { rootConversationId: rootConv } : {}), toolCall: { id: `id-${conv}`, name: "write_to_file", args: { TargetFile: join(dir, "b.txt"), CodeContent: "b" } } });
    expect(await (await post(call("someone-else"))).json()).toEqual({});
    expect(sink.befores).toEqual([]);
    await post(call("child-not-yet-known", "s-route"));
    expect(sink.befores.map((b) => [b.toolId, b.kind, b.paths])).toEqual([["id-child-not-yet-known", "write", [join(dir, "b.txt")]]]);
    await post({ hookEventName: "PostToolUse", conversationId: "s-route", toolCall: { id: "call_bg", name: "run_command", args: { CommandLine: "npm run dev" } }, error: "", result: "Background command ID: 42\nOutput snapshot:\nready" });
    await until(() => sink.afters.length === 1);
    expect(sink.afters[0]).toMatchObject({ toolId: "call_bg", kind: "shell", ok: true, input: { command: "npm run dev", run_in_background: true } });
    // Reads never come (the matcher), and are ignored if they do.
    await post({ hookEventName: "PreToolUse", conversationId: "s-route", toolCall: { id: "call_r", name: "view_file", args: {} } });
    expect(sink.befores).toHaveLength(1);
  } finally {
    await d.close();
  }
  // Closed: its conversation is no one's.
  await post({ hookEventName: "PreToolUse", conversationId: "s-route", toolCall: { id: "late", name: "run_command", args: {} } });
  expect(sink.befores).toHaveLength(1);
});

test("the binary is asked again when it changed: a downgrade after the last check gets no gates", async () => {
  process.env.FAKE_AGY_VERSION = "1.5.31";
  expect(await gateArgs()).toEqual(["--add-dir", gateHookDir()]);
  // The same binary: its answer is kept (no process each time).
  process.env.FAKE_AGY_VERSION = "1.5.25";
  expect(await gateArgs()).toEqual(["--add-dir", gateHookDir()]);
  // Replaced in place (an update or a downgrade): asked again.
  const bin = HARNESS_BINS.antigravity;
  writeFileSync(bin, readFileSync(bin, "utf8") + "# replaced\n");
  expect(await gateArgs()).toEqual([]);
  // And the folder conversations kept from before holds no hooks any more (agy re-reads it on a resume).
  expect(JSON.parse(readFileSync(join(gateHookDir(), ".agents", "hooks.json"), "utf8"))).toEqual({});
});

test("an Antigravity before 1.5.30 gets no gate hooks: its calls run as before", async () => {
  process.env.FAKE_AGY_VERSION = "1.5.29";
  const dir = project();
  const sink = new TestSink();
  sink.gateWait = new Promise<void>(() => {});
  const d = await AgyDriver.open("s-old", dir, {}, sink);
  try {
    await d.send("edit and run");
    await until(() => sink.status === "idle");
    expect(sink.befores).toEqual([]);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("hi\n");
  } finally {
    await d.close();
  }
});

test("a side chat gets no gates", async () => {
  const dir = project();
  const sink = new TestSink();
  sink.gateWait = new Promise<void>(() => {});
  const d = await AgyDriver.open("s-side", dir, { readOnly: true }, sink);
  try {
    await d.send("edit and run");
    await until(() => sink.status === "idle");
    expect(sink.befores).toEqual([]);
  } finally {
    await d.close();
  }
});
