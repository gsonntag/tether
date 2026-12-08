// OpenCode's modules (SPEC §6a, §9a, §16, §16a): live subagents from a recorded stream, fork,
// one-shot ask, Tether's tools, side chats.

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolServer } from "../../core/adapter";
import { callerOf, peerToken } from "../../modules/peers/server";
import { withSession } from "../../modules/peers/callMeta";
import { TestSink } from "../codex/testSink";
import { configContent, MODES_PLUGIN, setDaemonForTests, tetherConfig } from "./daemon";
import { closeStore, rawHistory } from "./db";
import { OcDriver } from "./driver";
import { FakeServe } from "./fakeServe";
import { forkBefore } from "./fork";
import { opencodeAdapter } from ".";
import { PLUGIN, tetherToolNames, toolConfig } from "./tools";
import { reachesReadOnly, readOnlyRules } from "./modes";
import { OcChildren } from "./subagents";

const MAIN = "ses_dad8dd443ffeBQZleG9cAAs0nU";
let fake: FakeServe;
const tmp = mkdtempSync(join(tmpdir(), "tether-oc-mod-"));
const was = process.env.OPENCODE_DB;

beforeAll(() => {
  copyFileSync(join(import.meta.dir, "fixtures", "opencode.db"), join(tmp, "opencode.db"));
  process.env.OPENCODE_DB = join(tmp, "opencode.db");
  closeStore();
});
afterAll(() => {
  closeStore();
  if (was === undefined) delete process.env.OPENCODE_DB;
  else process.env.OPENCODE_DB = was;
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  fake = new FakeServe();
  setDaemonForTests(fake.endpoint);
});
afterEach(() => {
  setDaemonForTests(undefined);
  fake.stop();
});

async function until(f: () => boolean, ms = 3000) {
  for (let t = 0; t < ms && !f(); t += 20) await Bun.sleep(20);
  expect(f()).toBe(true);
}

test("a subagent opens its own session from the parent's task call, and ends with it", async () => {
  const lines = readFileSync(join(import.meta.dir, "fixtures", "events-task.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const parent = lines.find((e) => e.type === "session.created" && !e.properties.info.parentID).properties.info.id;
  const child = lines.find((e) => e.type === "session.created" && e.properties.info.parentID).properties.info.id;
  fake.sessions.set(parent, { id: parent, directory: tmp });
  const sink = new TestSink();
  const d = await OcDriver.open(parent, tmp, {}, sink);
  await d.send("go", [], {});
  // The child's session and its first events come before the parent's call names it.
  for (const e of lines.filter((e) => e.type !== "server.connected" && e.type !== "session.idle")) fake.push(e);
  await until(() => sink.starts.length === 1);
  const start = sink.starts[0]!;
  expect(start).toMatchObject({ nativeId: child, title: "Look around", agentType: "general", prompt: "List files please" });
  expect(sink.cardFirst[0]).toBe(true);
  const kid = sink.children.get(child)!;
  await until(() => kid.t.newest(10).messages.some((m) => m.role === "assistant"));
  expect(kid.t.newest(10).messages[0]).toMatchObject({ role: "user", parts: [{ type: "text", text: "List files please" }] });
  await until(() => kid.endedCount === 1);
  expect(d.busy()).toBe(false);
  // Stop and steer go to the child's own session.
  await expect(d.stopSubagent("ses_other")).rejects.toThrow();
  await d.stopSubagent(child);
  expect(fake.posted(`/session/${child}/abort`)).toHaveLength(1);
  await expect(d.steerSubagent(child, "more")).rejects.toThrow(/finished/);
  await d.close();
});

test("fork: up to a message is the server's fork before the next one, titled, read back", async () => {
  const all = rawHistory(MAIN);
  fake.messages.set(MAIN, all);
  const ids = all.map((m) => m.info.id);
  expect(forkBefore(ids, ids[1])).toBe(ids[2]);
  expect(forkBefore(ids, ids.at(-1))).toBeUndefined();
  expect(forkBefore(ids, undefined)).toBeUndefined();
  expect(() => forkBefore(ids, "msg_nope")).toThrow();
  const id = await opencodeAdapter.fork!.fork({ nativeId: MAIN, projectPath: "/tmp/ocp/proj", upTo: ids[1], title: "My fork" });
  expect(fake.posted(`/session/${MAIN}/fork`)[0]!.body).toEqual({ messageID: ids[2] });
  expect(fake.sessions.get(id).title).toBe("My fork");
  expect(fake.sessions.get(id).permission).toBeUndefined();
  // A side chat's fork is read-only before anything runs in it.
  const side = await opencodeAdapter.fork!.fork({ nativeId: MAIN, projectPath: "/tmp/ocp/proj", title: "Side", readOnly: true });
  expect(fake.posted(`/session/${MAIN}/fork`)[1]!.body).toEqual({});
  expect(fake.sessions.get(side).permission.some((r: any) => r.permission === "*" && r.action === "deny")).toBe(true);
  // One that doesn't read back is deleted.
  fake.messages.set(MAIN, []);
  await expect(opencodeAdapter.fork!.fork({ nativeId: MAIN, projectPath: "/tmp/ocp/proj", title: "Bad" })).rejects.toThrow(/read back/);
  expect([...fake.sessions.keys()].some((k) => fake.sessions.get(k).title === "fork")).toBe(false);
});

test("ask: a throwaway session with no tools, its answer, then deleted", async () => {
  fake.answer = "feat: a commit message";
  const answer = await opencodeAdapter.ask!("/tmp/x", "Write a commit message", { system: "Be brief", timeoutMs: 5000 });
  expect(answer).toBe("feat: a commit message");
  const made = fake.posted("/session")[0]!;
  expect(made.body.permission).toEqual([{ permission: "*", pattern: "*", action: "deny" }]);
  const prompt = fake.calls.find((c) => c.method === "POST" && /\/session\/[^/]+\/message$/.test(c.path))!;
  expect(prompt.body).toMatchObject({ system: "Be brief", parts: [{ type: "text", text: "Write a commit message" }] });
  expect(fake.calls.some((c) => c.method === "DELETE")).toBe(true);
  expect(fake.sessions.size).toBe(0);
  await expect(opencodeAdapter.ask!("/tmp/x", "x", { system: "", timeoutMs: 1000, credential: { source: "gemini" } as any })).rejects.toThrow(/can.t use that source/);
});

test("Tether's tools: the MCP server and plugin go into the server's config; calls name their session", async () => {
  const server: ToolServer = { name: "tether", command: "bun", args: ["mcp.ts"], env: (id) => ({ TETHER_PEERS_ID: id }), timeoutMs: 60_000, instructions: () => "Use tether_send to talk to peers." };
  const cfg = toolConfig(server) as any;
  expect(cfg.mcp.tether).toMatchObject({ type: "local", command: ["bun", "mcp.ts"], environment: { TETHER_PEERS_ID: "opencode:*" } });
  const remove = opencodeAdapter.toolServer!(server);
  expect(tetherConfig()).toMatchObject({ autoupdate: false, plugin: [(await import("node:url")).pathToFileURL(PLUGIN).href, (await import("node:url")).pathToFileURL(MODES_PLUGIN).href], mcp: { tether: { type: "local" } } });
  const content = JSON.parse(configContent({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "a/b", mcp: { mine: { type: "local" } } }) }));
  expect(content).toMatchObject({ model: "a/b", autoupdate: false, mcp: { mine: { type: "local" }, tether: { type: "local" } } });
  // The plugin puts the session in the arguments; the MCP server moves it to the metadata.
  const mod = await import(PLUGIN);
  const hooks = await (Object.values(mod)[0] as () => Promise<any>)();
  const output = { args: { to: "x", _tetherSession: "forged" } };
  await hooks["tool.execute.before"]({ tool: "tether_tether_send", sessionID: "ses_real" }, output);
  expect(output.args._tetherSession).toBe("ses_real");
  const other = { args: { a: 1 } as any };
  await hooks["tool.execute.before"]({ tool: "bash", sessionID: "ses_real" }, other);
  expect(other.args._tetherSession).toBeUndefined();
  // Shells the agent runs don't get the server's password, Tether's config or TETHER_* in their environment.
  process.env.TETHER_TEST_SECRET = "x";
  const shell = { env: {} as Record<string, string> };
  await hooks["shell.env"]({ cwd: "/" }, shell);
  delete process.env.TETHER_TEST_SECRET;
  expect(shell.env.TETHER_TEST_SECRET).toBe("");
  const { args, meta } = withSession({ arguments: output.args, _meta: { progressToken: 1 } });
  expect(args).toEqual({ to: "x" });
  expect(meta).toEqual({ progressToken: 1, tetherSession: "ses_real" });
  const secret = "s".repeat(64);
  expect(callerOf(secret, { id: "opencode:*", token: peerToken(secret, "opencode:*"), meta })).toBe("opencode:ses_real");
  // A session: its prompts carry the instructions, and Tether's tools are approved without asking.
  fake.sessions.set("ses_tools", { id: "ses_tools", directory: tmp });
  const sink = new TestSink();
  const d = await OcDriver.open("ses_tools", tmp, { permissionMode: "default" }, sink);
  await d.send("hi", [], {});
  expect(fake.posted("/prompt_async")[0]!.body.system).toBe("Use tether_send to talk to peers.");
  fake.push({ type: "permission.asked", properties: { id: "per_t", sessionID: "ses_tools", permission: "tether_tether_send", patterns: ["*"], metadata: {}, tool: {} } });
  await until(() => fake.posted("/reply").length === 1);
  expect(fake.posted("/reply")[0]!.body).toEqual({ reply: "once" });
  expect(sink.asks).toHaveLength(0);
  // Reading a move's history outside the project is approved; anything else outside asks.
  const { movedDir } = await import("../../core/moved");
  fake.push({ type: "permission.asked", properties: { id: "per_m", sessionID: "ses_tools", permission: "external_directory", patterns: [`${movedDir("opencode:ses_tools")}/*`], metadata: {}, tool: {} } });
  await until(() => fake.posted("/reply").length === 2);
  fake.push({ type: "permission.asked", properties: { id: "per_x", sessionID: "ses_tools", permission: "external_directory", patterns: ["/etc/*"], metadata: {}, tool: {} } });
  await until(() => sink.asks.length === 1);
  await d.close();
  // A side chat gets no instructions (and its rules deny the tools).
  fake.sessions.set("ses_side", { id: "ses_side", directory: tmp });
  const side = await OcDriver.open("ses_side", tmp, { readOnly: true }, new TestSink());
  await side.send("hi", [], {});
  expect(fake.posted("/prompt_async")[1]!.body.system).toBeUndefined();
  await side.close();
  remove();
  expect(JSON.parse(configContent({})).mcp).toBeUndefined();
});

test("ask: its cost goes to the ledger before the delete; one that runs out of time is aborted, then deleted", async () => {
  fake.answerInfo = { cost: 0.02, tokens: { input: 100, output: 5 }, modelID: "m", providerID: "p" };
  const costs: any[] = [];
  await opencodeAdapter.ask!("/tmp/x", "q", { system: "", timeoutMs: 5000, onCost: (c) => costs.push(c) });
  expect(costs).toEqual([{ usd: 0.02, estimated: true, complete: true }]);
  // A model OpenCode has no price for: unpriced, not free.
  fake.answerInfo = { cost: 0, tokens: { input: 100, output: 5 }, modelID: "m", providerID: "p" };
  await opencodeAdapter.ask!("/tmp/x", "q", { system: "", timeoutMs: 5000, onCost: (c) => costs.push(c) });
  expect(costs[1]).toEqual({ estimated: true, complete: false, reasons: ["model:m"] });
  fake.answerDelayMs = 1500;
  fake.answerInfo = { cost: 0.01, tokens: { input: 50 }, modelID: "m" };
  const before = fake.calls.length;
  await expect(opencodeAdapter.ask!("/tmp/x", "q", { system: "", timeoutMs: 300, onCost: (c) => costs.push(c) })).rejects.toThrow();
  const after = fake.calls.slice(before).filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path.replace(/ses_\w+/, "S")}`);
  expect(after.slice(-2)).toEqual(["POST /session/S/abort", "DELETE /session/S"]);
  // What it spent before it was stopped is still reported.
  expect(costs.at(-1)).toEqual({ usd: 0.01, estimated: true, complete: true });
  fake.answerDelayMs = 0;
});

test("Tether's tools by exact name; commands don't inherit the server's secrets; a caller is believed only its harness's way", async () => {
  const mod = await import(PLUGIN);
  const hooks = await (Object.values(mod)[0] as () => Promise<any>)();
  // The plugin's list is Tether's tools, as the driver knows them.
  const listed = /const TETHER_TOOLS = (\[[^\]]*\])/.exec(readFileSync(PLUGIN, "utf8"))![1]!;
  expect(JSON.parse(listed).sort()).toEqual(tetherToolNames().sort());
  for (const name of ["tether_x_run", "tether_tether_sessionsX"]) {
    const out = { args: {} as any };
    await hooks["tool.execute.before"]({ tool: name, sessionID: "s" }, out);
    expect(out.args._tetherSession).toBeUndefined();
  }
  // What Tether gave the server is blanked; the person's own OpenCode config stays; a host's shells get the real HOME.
  const set = { OPENCODE_SERVER_PASSWORD: "pw", OPENCODE_CONFIG_CONTENT: '{"plugin":["file:///x/plugin/tether.js"]}', OPENCODE_CONFIG: "/home/u/mine.json", TETHER_PEERS_TOKEN: "t", TETHER_OC_HOME: "/home/real" };
  const saved = Object.fromEntries(Object.keys(set).map((k) => [k, process.env[k]]));
  Object.assign(process.env, set);
  const env = { env: { KEEP: "1" } as Record<string, string> };
  try {
    await hooks["shell.env"]({ cwd: "/" }, env);
  } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
  expect(env.env).toMatchObject({ KEEP: "1", OPENCODE_CONFIG_CONTENT: "", OPENCODE_SERVER_PASSWORD: "", TETHER_PEERS_TOKEN: "", HOME: "/home/real" });
  expect(env.env.OPENCODE_CONFIG).toBeUndefined();
  // The person's own inline config isn't Tether's.
  process.env.OPENCODE_CONFIG_CONTENT = '{"model":"a/b"}';
  const own = { env: {} as Record<string, string> };
  await hooks["shell.env"]({ cwd: "/" }, own);
  if (saved.OPENCODE_CONFIG_CONTENT === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
  else process.env.OPENCODE_CONFIG_CONTENT = saved.OPENCODE_CONFIG_CONTENT;
  expect(own.env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
  const secret = "s".repeat(64);
  // A model's `_tetherSession` in Codex's call names nothing.
  expect(callerOf(secret, { id: "codex:*", token: peerToken(secret, "codex:*"), meta: { tetherSession: "ses_x" } })).toBeUndefined();
  expect(callerOf(secret, { id: "opencode:*", token: peerToken(secret, "opencode:*"), meta: { threadId: "t" } })).toBeUndefined();
  // OpenCode's calls name their session only through the wildcard (checked); a plain id is refused.
  expect(callerOf(secret, { id: "opencode:ses_x", token: peerToken(secret, "opencode:ses_x") })).toBeUndefined();
  expect(callerOf(secret, { id: "claude:x", token: peerToken(secret, "claude:x") })).toBe("claude:x");
});

test("a caller's session is believed while OpenCode has its call of that tool running", async () => {
  const server: ToolServer = { name: "tether", command: "bun", args: ["mcp.ts"], env: (id) => ({ TETHER_PEERS_ID: id }), timeoutMs: 60_000 };
  const remove = opencodeAdapter.toolServer!(server);
  fake.sessions.set("ses_v", { id: "ses_v", directory: tmp });
  fake.messages.set("ses_v", [{ info: { id: "msg_1", role: "assistant" }, parts: [{ id: "prt_1", type: "tool", tool: "tether_tether_send", state: { status: "running" } }] }]);
  expect(await opencodeAdapter.verifyToolCall!("ses_v", "tether_send")).toBe(true);
  expect(await opencodeAdapter.verifyToolCall!("ses_v", "tether_ask")).toBe(false);
  fake.messages.set("ses_v", [{ info: { id: "msg_1", role: "assistant" }, parts: [{ id: "prt_1", type: "tool", tool: "tether_tether_send", state: { status: "completed" } }] }]);
  expect(await opencodeAdapter.verifyToolCall!("ses_v", "tether_send")).toBe(false);
  remove();
});

test("side chats: read is allowed for files only; only a saved approval that could open MCP resources refuses one", () => {
  const rules = readOnlyRules();
  expect(rules.at(-1)).toEqual({ permission: "read", pattern: "mcp:*", action: "deny" });
  expect(rules.some((r) => r.permission === "task" && r.action === "allow")).toBe(false);
  expect(reachesReadOnly("bash echo *")).toBe(false);
  expect(reachesReadOnly("edit *")).toBe(false);
  expect(reachesReadOnly("read /home/me/*")).toBe(false);
  expect(reachesReadOnly("read mcp:probe:*")).toBe(true);
  expect(reachesReadOnly("read *")).toBe(true);
  expect(reachesReadOnly("* *")).toBe(true);
});

test("a background subagent outlives its parent's turn and ends with its own idle", async () => {
  const sink = new TestSink();
  const kids = new OcChildren("ses_p", () => sink, () => {});
  kids.created("ses_bg");
  kids.taskPart({ id: "prt_t", type: "tool", tool: "task", state: { status: "completed", input: { description: "bg" }, metadata: { sessionId: "ses_bg", background: true } } });
  expect(kids.running()).toEqual(["ses_bg"]);
  kids.endAll();
  expect(kids.running()).toEqual(["ses_bg"]);
  kids.event("ses_bg", { type: "session.idle", properties: { sessionID: "ses_bg" } });
  expect(kids.running()).toEqual([]);
});

test("a background subagent whose idle fell in a stream gap ends when the status after it says so", async () => {
  const sink = new TestSink();
  const kids = new OcChildren("ses_p", () => sink, () => {});
  for (const id of ["ses_gone", "ses_busy", "ses_late"]) {
    kids.created(id);
    kids.taskPart({ id: `prt_${id}`, type: "tool", tool: "task", state: { status: "completed", input: {}, metadata: { sessionId: id, background: true } } });
  }
  kids.watch();
  // While the status was fetched, ses_late said it's busy again: that's newer than the snapshot.
  kids.event("ses_late", { type: "session.status", properties: { sessionID: "ses_late", status: { type: "busy" } } });
  kids.reconcile(new Set(["ses_busy"]));
  expect(kids.running().sort()).toEqual(["ses_busy", "ses_late"]);
  // Through the driver: a gap, then the server lists nothing busy.
  fake.sessions.set("ses_g", { id: "ses_g", directory: tmp });
  const dsink = new TestSink();
  const d = await OcDriver.open("ses_g", tmp, { permissionMode: "default" }, dsink);
  fake.push({ type: "session.created", properties: { info: { id: "ses_gk", parentID: "ses_g" } } }, tmp);
  fake.push({ type: "message.part.updated", properties: { part: { id: "prt_bg", messageID: "msg_x", sessionID: "ses_g", type: "tool", tool: "task", state: { status: "completed", input: { description: "bg" }, metadata: { sessionId: "ses_gk", background: true } } } } }, tmp);
  await until(() => d.busy());
  fake.status = {};
  fake.drop();
  await until(() => !d.busy());
  await d.close();
});
