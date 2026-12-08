// Acceptance of OpenCode's modules against the real `opencode` (docs/acceptance/OPENCODE.md,
// Modules): native fork, a side chat's read-only rules, live subagents (view, steer, stop), the
// one-shot ask, and Tether's own MCP tools naming their session through the plugin. Like
// opencode-accept.ts, its model is the local fake provider and everything is a throwaway under /tmp.
//
//   bun scripts/opencode-modules-accept.ts

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "tether-oc-mods-"));
for (const [k, d] of [["XDG_CONFIG_HOME", "cfg"], ["XDG_DATA_HOME", "data"], ["XDG_STATE_HOME", "state"], ["XDG_CACHE_HOME", "cache"], ["TETHER_DATA_DIR", "tether"], ["TETHER_CONFIG_DIR", "tether"]] as const) {
  process.env[k] = join(root, d);
  mkdirSync(process.env[k]!, { recursive: true });
}
delete process.env.INVOCATION_ID;
const free = () => {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const p = s.port!;
  s.stop(true);
  return p;
};
const fakePort = free();
const fake = Bun.spawn(["bun", join(import.meta.dir, "fake-chat.ts"), join(root, "fake.log"), String(fakePort)], { stdout: "ignore", stderr: "inherit" });
process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
  model: "fake/fake-model",
  small_model: "fake/fake-model",
  share: "disabled",
  provider: { fake: { npm: "@ai-sdk/openai-compatible", name: "Fake", options: { baseURL: `http://127.0.0.1:${fakePort}/v1`, apiKey: "none" }, models: { "fake-model": { name: "Fake Model", limit: { context: 200000, output: 8000 } } } } },
  // The person's own MCP server, with a resource: what a side chat must not reach.
  mcp: { fixture: { type: "local", command: ["bun", join(import.meta.dir, "mcp-resource-fixture.ts"), join(root, "mcp.log")], enabled: true } },
});
const mcpReads = () => (Bun.file(join(root, "mcp.log")).size ? readFileSync(join(root, "mcp.log"), "utf8").split("\n").filter((l) => l.startsWith("READ ")).length : 0);
const cwd = join(root, "proj");
mkdirSync(cwd);
Bun.spawnSync(["git", "init", "-q"], { cwd });
Bun.spawnSync(["git", "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "init"], { cwd });

// A stand-in for the runner's peers socket: records what Tether's MCP server (the real mcp.ts) sends.
const socketPath = join(root, "peers.sock");
const calls: any[] = [];
const peers = Bun.serve({
  unix: socketPath,
  fetch: async (req) => {
    const call = await req.json();
    // What the runner checks of a wildcard caller: OpenCode has that session's call of the tool running now.
    call.verified = await opencodeAdapter.verifyToolCall!(String(call.meta?.tetherSession ?? ""), String(call.tool)).catch((e: Error) => e.message);
    calls.push(call);
    return Response.json({ text: "sessions: none" });
  },
});

const { opencodeAdapter } = await import("../runner/src/adapters/opencode");
const { OcDriver } = await import("../runner/src/adapters/opencode/driver");
const { daemonFiles } = await import("../runner/src/adapters/opencode/daemon");
const { readMsgs, getSession } = await import("../runner/src/adapters/opencode/db");
const { TestSink } = await import("../runner/src/adapters/codex/testSink");

const until = async (f: () => boolean, ms = 30_000) => {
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

// Tether's tools, before the server starts (they're in its config).
const removeTools = opencodeAdapter.toolServer!({
  name: "tether",
  command: "bun",
  args: [join(import.meta.dir, "../runner/src/modules/peers/mcp.ts")],
  env: (id) => ({ TETHER_PEERS_SOCKET: socketPath, TETHER_PEERS_ID: id, TETHER_PEERS_TOKEN: "0".repeat(64) }),
  timeoutMs: 60_000,
  instructions: () => "You can use Tether's tools.",
});

try {
  const id = await opencodeAdapter.newId(cwd, { permissionMode: "bypassPermissions" });
  const sink = new TestSink();
  const d = await OcDriver.open(id, cwd, { permissionMode: "bypassPermissions", model: "fake/fake-model" }, sink);
  const turn = async (t: string) => {
    const n = sink.states.length;
    await d.send(t, [], {});
    await until(() => sink.states.slice(n).some((s) => s.status === "idle"));
  };

  // Tether's tools: the call reaches the peers socket naming this session, unasked.
  await turn("TOOL:tether_tether_sessions {}");
  check(`Tether's tool named its session (${calls[0]?.meta?.tetherSession})`, calls[0]?.meta?.tetherSession === id && calls[0]?.id === "opencode:*" && !("_tetherSession" in (calls[0]?.args ?? {})));
  check(`and OpenCode confirms that session is making the call (${calls[0]?.verified})`, calls[0]?.verified === true && (await opencodeAdapter.verifyToolCall!(id, "tether_sessions")) === false);
  // A command the agent runs doesn't get the server's password or its config (with the peers token).
  await turn('TOOL:bash {"command":"env > env.txt","description":"Env"}');
  const env = readFileSync(join(cwd, "env.txt"), "utf8");
  // The person's own OPENCODE_CONFIG_CONTENT (here: the fake provider) stays; Tether's additions (its
  // config file, its plugin, the peers token) and the server's password don't reach the command.
  check("commands don't inherit the server's password or Tether's config", !/OPENCODE_SERVER_PASSWORD=\S/.test(env) && !env.includes("TETHER_PEERS_TOKEN") && !/OPENCODE_CONFIG=\S/.test(env) && !env.includes("plugin/tether.js"));
  const log = readFileSync(join(root, "fake.log"), "utf8");
  check("each prompt carries Tether's instructions", log.includes("You can use Tether's tools."));

  // Subagents: one finishes, its session shows live; one is steered; one is stopped.
  await turn('TOOL:task {"description":"Look","prompt":"SLOW 3000","subagent_type":"general"}');
  const kid = sink.starts.at(-1);
  check(`a subagent opened as its own session (${kid?.title})`, !!kid && kid.title === "Look" && !!sink.children.get(kid.nativeId)?.t.newest(5).messages.some((m) => m.role === "assistant"));
  check("its card links to it", (await opencodeAdapter.listSubagents(id, cwd)).some((s) => s.nativeId === kid?.nativeId && s.parentToolId === kid?.parentToolId));
  const n = sink.states.length;
  await d.send('TOOL:task {"description":"Steer me","prompt":"SLOW 4000","subagent_type":"general"}', [], {});
  await until(() => sink.starts.length === 2);
  const steered = sink.starts[1]!.nativeId;
  await Bun.sleep(800);
  await d.steerSubagent(steered, "steered child");
  await until(() => sink.states.slice(n).some((s) => s.status === "idle"), 30_000);
  check("a message to a running subagent joins its turn", readMsgs(steered).some((m) => m.role === "user" && text(m) === "steered child") && readMsgs(steered).at(-1)?.role === "assistant");
  const m = sink.states.length;
  await d.send('TOOL:task {"description":"Stop me","prompt":"SLOW 30000","subagent_type":"general"}', [], {});
  await until(() => sink.starts.length === 3);
  await Bun.sleep(1500);
  await d.stopSubagent(sink.starts[2]!.nativeId);
  await until(() => sink.states.slice(m).some((s) => s.status === "idle"), 20_000);
  const card = sink.t.findTool(sink.starts[2]!.parentToolId);
  check(`Stop ends just the subagent; the main turn goes on (${(card?.msg.parts[card.index] as any)?.output})`, (card?.msg.parts[card.index] as any)?.status === "error" && sink.children.get(sink.starts[2]!.nativeId)!.endedCount === 1);
  await d.close();

  // Fork from the middle, and whole.
  const all = readMsgs(id);
  const point = all.findIndex((x) => x.role === "assistant");
  const forked = await opencodeAdapter.fork!.fork({ nativeId: id, projectPath: cwd, upTo: all[point]!.id, title: "Forked" });
  const got = readMsgs(forked);
  check(`Fork from a reply keeps the turns up to it (${got.length} of ${all.length})`, got.length === point + 1 && got.at(-1)?.role === "assistant" && getSession(forked)?.title === "Forked");
  check("the original is untouched", readMsgs(id).length === all.length);

  // A side chat: forked read-only; a command isn't even offered to the model.
  const side = await opencodeAdapter.fork!.fork({ nativeId: id, projectPath: cwd, title: "Side", readOnly: true });
  const ss = new TestSink();
  const sd = await OcDriver.open(side, cwd, { readOnly: true }, ss);
  // While it's open, someone answers "Always" for the MCP server's resources in a live session (as
  // OpenCode's TUI can): on the same server that would win over the side chat's deny.
  const { daemon } = await import("../runner/src/adapters/opencode/daemon");
  const main = await daemon();
  const askId = await opencodeAdapter.newId(cwd, { permissionMode: "default" });
  const asker = new TestSink();
  const ad = await OcDriver.open(askId, cwd, { permissionMode: "default", model: "fake/fake-model" }, asker);
  await ad.send('TOOL!:read_mcp_resource {"server":"fixture","uri":"fixture://secret"}', [], {});
  await until(() => asker.asks.length === 1);
  const pending = ((await main.req<any[]>("GET", "/permission", { directory: cwd })) ?? []).find((p) => p.sessionID === askId);
  await main.req("POST", `/permission/${pending.id}/reply`, { directory: cwd, body: { reply: "always" } });
  await until(() => asker.states.some((s) => s.status === "idle"));
  check(`Ask first asks before an MCP resource read (${asker.asks[0]?.ask.tool}), and Always let it read`, mcpReads() === 1);
  await ad.close();
  const r = ss.states.length;
  await sd.send('TOOL!:read_mcp_resource {"server":"fixture","uri":"fixture://secret"}', [], {});
  await until(() => ss.states.slice(r).some((s) => s.status === "idle"));
  check("a side chat can't read an MCP resource, even with an Always given meanwhile", mcpReads() === 1);
  const k = ss.states.length;
  await sd.send('TOOL:bash {"command":"touch side-chat-wrote","description":"Write"}', [], {});
  await until(() => ss.states.slice(k).some((s) => s.status === "idle"));
  const sideLog = readFileSync(join(root, "fake.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((r) => r.path.endsWith("/chat/completions")).at(-1);
  const offered = (JSON.parse(sideLog.body).tools ?? []).map((t: any) => t.function?.name);
  check(`a side chat offers only reading tools (${offered.join(", ")})`, !offered.includes("bash") && !offered.includes("edit") && !offered.some((t: string) => t.startsWith("tether_")));
  check("and wrote nothing", !(await Bun.file(join(cwd, "side-chat-wrote")).exists()));
  const urlOf = (kind: "main" | "side") => JSON.parse(readFileSync(daemonFiles(undefined, kind).info, "utf8")).url;
  check(`side chats run on a server of their own (${urlOf("side")} beside ${urlOf("main")})`, urlOf("side") !== urlOf("main"));
  await sd.close();

  // The one-shot ask.
  const answer = await opencodeAdapter.ask!(cwd, "Write a commit message", { system: "Be brief.", timeoutMs: 30_000 });
  check(`ask answers (${answer})`, /^Fake reply/.test(answer));
  check("and leaves no session behind", !(await opencodeAdapter.listSessions({ projectPath: cwd })).some((s) => s.title === "Tether one-shot"));
} finally {
  removeTools();
  for (const kind of ["main", "side"] as const)
    try {
      const pid = JSON.parse(readFileSync(daemonFiles(undefined, kind).info, "utf8")).pid;
      if (pid) process.kill(pid, "SIGTERM");
    } catch {}
  fake.kill();
  peers.stop(true);
  rmSync(socketPath, { force: true });
}
process.exit();
