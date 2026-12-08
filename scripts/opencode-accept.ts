// Acceptance against the real OpenCode (docs/acceptance/OPENCODE.md): drives `opencode serve`
// through Tether's own session core and terminal control, its model on a local fake provider
// (scripts/fake-chat.ts): no key, no spend, nothing of the person's own OpenCode config or data.
// Everything (XDG dirs, Tether's data dir, the project, the tmux socket) is a throwaway under /tmp,
// and the OpenCode server it starts is stopped at the end.
//
//   bun scripts/opencode-accept.ts

import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "tether-oc-accept-"));
for (const [k, d] of [["XDG_CONFIG_HOME", "cfg"], ["XDG_DATA_HOME", "data"], ["XDG_STATE_HOME", "state"], ["XDG_CACHE_HOME", "cache"], ["TETHER_DATA_DIR", "tether"], ["TETHER_CONFIG_DIR", "tether"]] as const) {
  process.env[k] = join(root, d);
  mkdirSync(process.env[k]!, { recursive: true });
}
// Not under systemd's scope: this run's server goes when it's stopped below.
delete process.env.INVOCATION_ID;

const free = () => {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const p = s.port!;
  s.stop(true);
  return p;
};
const fakePort = free();
const fakeLog = join(root, "fake.log");
const fake = Bun.spawn(["bun", join(import.meta.dir, "fake-chat.ts"), fakeLog, String(fakePort)], { stdout: "ignore", stderr: "inherit" });
process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
  model: "fake/fake-model",
  small_model: "fake/fake-model",
  share: "disabled",
  provider: { fake: { npm: "@ai-sdk/openai-compatible", name: "Fake", options: { baseURL: `http://127.0.0.1:${fakePort}/v1`, apiKey: "none" }, models: { "fake-model": { name: "Fake Model", limit: { context: 200000, output: 8000 } }, "fake-two": { name: "Fake Two", limit: { context: 100000, output: 4000 } } } } },
});
const cwd = join(root, "proj");
mkdirSync(cwd);
Bun.spawnSync(["git", "init", "-q"], { cwd });
Bun.spawnSync(["git", "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "init"], { cwd });

// Imported after the environment is set: paths are read from it.
const { opencodeAdapter } = await import("../runner/src/adapters/opencode");
const { OcDriver } = await import("../runner/src/adapters/opencode/driver");
const { daemonFiles } = await import("../runner/src/adapters/opencode/daemon");
const { saveConfig } = await import("../runner/src/config");
const { RequestBroker } = await import("../runner/src/core/broker");
const { EventBus } = await import("../runner/src/core/bus");
const { LiveControl } = await import("../runner/src/core/live");
const { Prefs } = await import("../runner/src/core/prefs");
const { SessionCore } = await import("../runner/src/core/sessions");
const { TerminalControl } = await import("../runner/src/terminal/control");
const { Tmux } = await import("../runner/src/terminal/tmux");
const { TestSink } = await import("../runner/src/adapters/codex/testSink");

const until = async (f: () => boolean, ms = 60_000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(100);
  }
};
const check = (what: string, ok: boolean) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) process.exitCode = 1;
};
const text = (m: any) => m?.parts.filter((p: any) => p.type === "text").map((p: any) => p.text).join("") ?? "";
const asked = () => readFileSync(fakeLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((r) => r.path.endsWith("/chat/completions") && !r.truncated).map((r) => JSON.parse(r.body));
const show = (ms: { id: string; role: string; parts: any[] }[]) => ms.map((m) => `${m.id.slice(0, 16)}:${m.role}[${m.parts.map((p) => (p.type === "tool" ? `${p.kind}/${p.status}` : p.type)).join(",")}]`).join(" ");

const prefsFile = join(process.env.TETHER_CONFIG_DIR!, "runner.json");
saveConfig({ runnerId: "oc-accept" }, prefsFile);
const makeCore = () => {
  const core = new SessionCore({ adapters: [opencodeAdapter], bus: new EventBus<any>(), send: () => true, epoch: `e${Date.now()}`, prefs: new Prefs(prefsFile, 0), evictMs: 60_000, log: () => {} });
  return { core, live: new LiveControl(core, new RequestBroker(), { idleMs: 60_000 }) };
};
let { core, live } = makeCore();
const tmux = new Tmux({ socket: `tether-oc-accept-${process.pid}`, log: () => {} });
let term = new TerminalControl({ core, live, tmux, send: () => true, buffered: () => 0, hookSocket: null, pollMs: 500, log: () => {} });
await term.start();

try {
  const models = await live.listModels("opencode");
  check(`models from OpenCode's providers (${models.models.filter((m) => m.id.startsWith("fake/")).map((m) => m.id).join(", ")})`, models.models.some((m) => m.id === "fake/fake-two") && models.models[0]?.id === "default");

  const { sessionId } = await live.newSession({ harness: "opencode", projectPath: cwd, model: "fake/fake-model", permissionMode: "default" });
  await core.subscribe(sessionId);
  const s = core.sessions.get(sessionId)!;
  const answered: string[] = [];
  let approve = true;
  const approver = setInterval(() => {
    if (!approve) return;
    for (const r of s.state.requests) if (!answered.includes(r.id)) {
      answered.push(r.id);
      void live.answerRequest(sessionId, r.id, { allow: true });
    }
  }, 200);

  await live.send(sessionId, 'TOOL:bash {"command":"echo from-bash > out.txt","description":"Write"}');
  await until(() => s.state.status === "idle" && text(s.transcript!.messages.at(-1)).startsWith("Done"));
  check("Ask first: the command waited for an approval, then ran", answered.length === 1 && readFileSync(join(cwd, "out.txt"), "utf8").includes("from-bash"));
  const tool = s.transcript!.messages.flatMap((m) => m.parts).find((p: any) => p.type === "tool") as any;
  check(`the tool card (${tool?.kind}/${tool?.status}: ${tool?.command})`, tool?.kind === "shell" && tool?.status === "done");
  check(`billing and context (${s.state.billing?.label}, ${JSON.stringify(s.state.context)})`, s.state.billing?.label === "OpenCode config" && s.state.context?.total === 200000);

  await live.setPermissionMode(sessionId, "bypassPermissions");
  await live.setModel(sessionId, "fake/fake-two");
  const before = answered.length;
  await live.send(sessionId, 'TOOL:bash {"command":"echo bypassed","description":"Echo"}');
  await until(() => s.state.status === "idle" && text(s.transcript!.messages.at(-1)).includes("bypassed"));
  check("Bypass permissions: no approval asked", answered.length === before);
  check("the model switch went with the turn", asked().at(-1)?.model === "fake-two");

  // A denial with no reason stops the turn.
  await live.setPermissionMode(sessionId, "default");
  approve = false;
  await live.send(sessionId, 'TOOL:bash {"command":"echo never","description":"Echo"}');
  await until(() => s.state.requests.length === 1);
  await live.answerRequest(sessionId, s.state.requests[0]!.id, { allow: false });
  await until(() => s.state.status === "idle");
  const denied = s.transcript!.messages.flatMap((m) => m.parts).filter((p: any) => p.type === "tool").at(-1) as any;
  check("Deny refuses the command and ends the turn", denied?.command === "echo never" && denied.status === "error" && !text(s.transcript!.messages.at(-1)).startsWith("Done"));
  approve = true;

  // Steering: a message while it works joins the turn.
  await live.send(sessionId, "SLOW 3000");
  await Bun.sleep(800);
  await live.steer(sessionId, "steered in");
  await until(() => s.state.status === "idle" && s.transcript!.messages.some((m) => m.role === "user" && text(m) === "steered in"), 30_000);
  const last = s.transcript!.messages.at(-1);
  check(`a steer while working runs in the same turn (${text(last).slice(0, 30)})`, last?.role === "assistant" && asked().some((b) => JSON.stringify(b.messages).includes("steered in")));

  await live.send(sessionId, "SLOW 20000");
  await Bun.sleep(1500);
  await live.interrupt(sessionId);
  await until(() => s.state.status === "idle", 15_000);
  check("Stop ends the turn, with no error", s.state.status === "idle" && !s.transcript!.messages.at(-1)?.error);

  // The shared terminal: OpenCode's TUI joins the session on the same server.
  await term.open({ sessionId, attachId: "a1", cols: 140, rows: 40 });
  await until(() => !!s.state.terminal, 30_000);
  check(`the Terminal joins the live session (${s.state.terminal?.kind})`, s.state.terminal?.kind === "shared");
  const name = (await tmux.list()).find((t) => t.kind !== "shell")!.name;
  await Bun.sleep(5000);
  const count = s.transcript!.messages.length;
  await tmux.type(name, "typed in the tui");
  await Bun.sleep(300);
  await tmux.keys(name, "Enter");
  await until(() => s.transcript!.messages.length >= count + 2 && s.state.status === "idle" && text(s.transcript!.messages.at(-1)).startsWith("Fake reply"), 30_000);
  check("a turn typed in the TUI shows in Tether's transcript", s.transcript!.messages.some((m) => m.role === "user" && text(m) === "typed in the tui"));
  await live.send(sessionId, "from tether while attached");
  await until(() => s.state.status === "idle" && s.transcript!.messages.some((m) => text(m) === "from tether while attached"), 30_000);
  check("Tether drives it while the TUI is attached", true);
  await term.end(sessionId);
  await until(() => !s.state.terminal, 30_000);
  check("Back to Tether quits the TUI, the server goes on", (await tmux.list()).filter((t) => t.kind !== "shell").length === 0 && (await opencodeAdapter.listModels()).models.length > 1);

  const shown = s.transcript!.messages.filter((m) => m.role !== "notice");
  const nativeId = s.summary.nativeId;
  clearInterval(approver);
  await live.closeAll();
  term.stop();
  core.stop();
  const stored = await opencodeAdapter.readHistory(nativeId, cwd);
  console.log(`live:   ${show(shown)}\nstored: ${show(stored)}`);
  check("the stored transcript has the live one's ids", JSON.stringify(stored.map((m) => m.id)) === JSON.stringify(shown.map((m) => m.id)));
  check("the session is listed in its folder", (await opencodeAdapter.listSessions({ projectPath: cwd })).some((x) => x.nativeId === nativeId));

  // A runner restart: the server keeps running and its turn goes on; a new runner joins it.
  const url = JSON.parse(readFileSync(daemonFiles().info, "utf8")).url;
  const first = await OcDriver.open(nativeId, cwd, {}, new TestSink());
  await first.send("SLOW 6000", [], {});
  await first.close();
  ({ core, live } = makeCore());
  const { setDaemonForTests } = await import("../runner/src/adapters/opencode/daemon");
  setDaemonForTests(undefined); // forget the client, as a new runner process would
  const sink = new TestSink();
  const again = await OcDriver.open(nativeId, cwd, { observe: true }, sink);
  check("after a restart, the running turn is found and watched", again.turnRunning() && sink.status === "running");
  check("the same server was joined", JSON.parse(readFileSync(daemonFiles().info, "utf8")).url === url);
  await until(() => sink.status === "idle", 30_000);
  check("the watched turn's end is seen", true);
  await again.close();

  // A subagent in each mode: OpenCode gives a child only its parent's denies, so Tether's plugin
  // makes the child with the parent's mode before `task` runs. Its command asks as the parent's
  // would; Plan's edits are denied; Bypass runs it.
  const sub = async (mode: string, inner: string) => {
    const { sessionId: sid } = await live.newSession({ harness: "opencode", projectPath: cwd, model: "fake/fake-model", permissionMode: mode });
    await core.subscribe(sid);
    const ss = core.sessions.get(sid)!;
    const tools: string[] = [];
    const seen = new Set<string>();
    const approving = setInterval(() => {
      for (const r of ss.state.requests) if (!seen.has(r.id)) {
        seen.add(r.id);
        tools.push(String((r as any).tool));
        void live.answerRequest(sid, r.id, { allow: true });
      }
    }, 100);
    await live.send(sid, `TOOL:task ${JSON.stringify({ description: "Sub", subagent_type: "general", prompt: inner })}`);
    await until(() => ss.state.status === "idle" && text(ss.transcript!.messages.at(-1)).startsWith("Done"), 60_000);
    clearInterval(approving);
    return tools;
  };
  for (const mode of ["default", "acceptEdits", "plan", "bypassPermissions"]) {
    const file = `sub-${mode}.txt`;
    const tools = await sub(mode, `TOOL:bash ${JSON.stringify({ command: `touch ${file}`, description: "Touch" })}`);
    const made = existsSync(join(cwd, file));
    if (mode === "bypassPermissions") check(`a subagent in Bypass runs its command unasked (${tools.join(", ") || "nothing asked"})`, made && tools.length === 0);
    else check(`a subagent in ${mode} asks before its command, as the session would (asked: ${tools.join(", ")})`, made && tools.length === 1 && tools[0] === "bash");
  }
  // A mode switch reaches a subagent that's running.
  {
    const { sessionId: sid } = await live.newSession({ harness: "opencode", projectPath: cwd, model: "fake/fake-model", permissionMode: "bypassPermissions" });
    await core.subscribe(sid);
    const ss = core.sessions.get(sid)!;
    await live.send(sid, `TOOL:task ${JSON.stringify({ description: "Slow", subagent_type: "general", prompt: "SLOW 8000" })}`);
    const { getSession, childrenOf } = await import("../runner/src/adapters/opencode/db");
    let kid: string | undefined;
    await until(() => !!(kid = childrenOf(ss.summary.nativeId)[0]?.id), 30_000);
    await live.setPermissionMode(sid, "default");
    const { modeOf } = await import("../runner/src/adapters/opencode/modes");
    check(`switching Bypass to Ask first switches the running subagent too (${modeOf(getSession(kid!)?.permission)})`, modeOf(getSession(kid!)?.permission) === "default");
    await until(() => ss.state.status === "idle", 60_000);
  }
  const planWrite = await sub("plan", `TOOL!:write ${JSON.stringify({ filePath: join(cwd, "sub-plan-wrote.txt"), content: "x" })}`);
  check(`a subagent in Plan can't edit (asked: ${planWrite.join(", ") || "nothing"})`, !existsSync(join(cwd, "sub-plan-wrote.txt")) && planWrite.length === 0);
} finally {
  await live.closeAll().catch(() => {});
  term.stop();
  core.stop();
  for (const t of await tmux.list().catch(() => [])) await tmux.kill(t.name).catch(() => {});
  Bun.spawnSync(["tmux", "-L", `tether-oc-accept-${process.pid}`, "kill-server"]);
  try {
    const pid = JSON.parse(readFileSync(daemonFiles().info, "utf8")).pid;
    if (pid) process.kill(pid, "SIGTERM");
  } catch {}
  fake.kill();
}
process.exit();
