// The live driver against a fake `opencode serve` replaying event streams recorded from the real
// one (fixtures/events-*.jsonl, opencode 1.19.6).

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolPart } from "../../../../shared/transcript";
import { storeFile } from "../../core/attachments";
import { TestSink } from "../codex/testSink";
import { setDaemonForTests } from "./daemon";
import { OcDriver, parseCommand } from "./driver";
import { FakeServe } from "./fakeServe";
import { CHILD_DENIES, childRules, modeOf, modeRules } from "./modes";
import { opencodeAdapter } from ".";

let fake: FakeServe;
const dir = mkdtempSync(join(tmpdir(), "tether-oc-proj-"));

beforeEach(() => {
  fake = new FakeServe();
  setDaemonForTests(fake.endpoint);
});
afterEach(() => {
  setDaemonForTests(undefined);
  fake.stop();
});

/** A recorded stream, its session and user message renamed to the test's. */
function recorded(name: string, sid: string, userMsg?: string) {
  const lines = readFileSync(join(import.meta.dir, "fixtures", name), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const origSid = lines.find((e) => e.properties?.sessionID)?.properties.sessionID as string;
  const origUser = lines.find((e) => e.type === "message.updated" && e.properties.info.role === "user")?.properties.info.id as string | undefined;
  let text = JSON.stringify(lines).replaceAll(origSid, sid);
  if (userMsg && origUser) text = text.replaceAll(origUser, userMsg);
  return (JSON.parse(text) as any[]).filter((e) => e.type !== "server.connected");
}

async function until(f: () => boolean, ms = 3000) {
  for (let t = 0; t < ms && !f(); t += 20) await Bun.sleep(20);
  expect(f()).toBe(true);
}

async function open(sid: string, opts = {}) {
  fake.sessions.set(sid, { id: sid, directory: dir, title: "T", agent: "build", model: { id: "fake-model", providerID: "fake", variant: "default" } });
  const sink = new TestSink();
  const d = await OcDriver.open(sid, dir, { permissionMode: "default", ...opts }, sink);
  return { d, sink };
}

test("a turn with an approval: prompt pinned, request asked, reply sent, transcript built", async () => {
  const { d, sink } = await open("ses_t1");
  // Tether's mode went on the session as rules.
  expect(modeOf(fake.sessions.get("ses_t1").permission)).toBe("default");
  await d.send("TOOL:bash", [], { model: "fake/fake-two", effort: "high", permissionMode: "default" });
  const prompt = fake.posted("/prompt_async")[0]!;
  expect(prompt.directory).toBe(dir);
  expect(prompt.body).toMatchObject({ agent: "build", model: { providerID: "fake", modelID: "fake-two" }, variant: "high", parts: [{ type: "text", text: "TOOL:bash" }] });
  expect(prompt.body.messageID).toMatch(/^msg_[0-9a-f]{12}/);
  expect(sink.status).toBe("running");
  // The user message shows at once, under the id OpenCode will store it with.
  expect(sink.t.get(prompt.body.messageID)).toMatchObject({ role: "user", parts: [{ type: "text", text: "TOOL:bash" }] });
  const events = recorded("events-perm.jsonl", "ses_t1", prompt.body.messageID);
  const asked = events.findIndex((e) => e.type === "permission.asked");
  for (const e of events.slice(0, asked + 1)) fake.push(e);
  await until(() => sink.asks.length === 1);
  const ask = sink.asks[0]!.ask;
  expect(ask).toMatchObject({ kind: "approval", tool: "bash", toolKind: "shell", command: "echo approved", title: "echo approved" });
  expect(sink.t.findTool(ask.toolId!)).toBeDefined();
  sink.asks[0]!.resolve({ allow: true });
  await until(() => fake.posted("/reply").length === 1);
  expect(fake.posted("/reply")[0]!.body).toEqual({ reply: "once" });
  for (const e of events.slice(asked + 1)) fake.push(e);
  await until(() => sink.status === "idle");
  const msgs = sink.t.newest(50).messages;
  const tool = msgs.flatMap((m) => m.parts).find((p) => p.type === "tool") as ToolPart;
  expect(tool).toMatchObject({ name: "bash", status: "done", output: "approved\n" });
  expect(msgs.at(-1)).toMatchObject({ role: "assistant", parts: [{ type: "text", text: "Done: approved\n." }] });
  expect(msgs.filter((m) => m.role === "user")).toHaveLength(1);
  await d.close();
});

test("a plain Deny rejects without a message (OpenCode ends the turn); a reason goes to the model", async () => {
  const { d, sink } = await open("ses_t2");
  await d.send("x", [], {});
  const events = recorded("events-reject.jsonl", "ses_t2").filter((e) => e.type !== "permission.replied");
  const at = events.findIndex((e) => e.type === "permission.asked");
  for (const e of events.slice(0, at + 1)) fake.push(e);
  await until(() => sink.asks.length === 1);
  sink.asks[0]!.resolve({ allow: false, reason: "", interrupt: true });
  await until(() => fake.posted("/reply").length === 1);
  expect(fake.posted("/reply")[0]!.body).toEqual({ reply: "reject" });
  for (const e of events.slice(at + 1)) fake.push(e);
  await until(() => sink.status === "idle");
  // A second ask, answered with a reason.
  fake.push({ type: "permission.asked", properties: { id: "per_2", sessionID: "ses_t2", permission: "edit", patterns: ["a.txt"], metadata: {}, tool: {} } });
  await until(() => sink.asks.length === 2);
  sink.asks[1]!.resolve({ allow: false, reason: "Use b.txt" });
  await until(() => fake.posted("/reply").length === 2);
  expect(fake.posted("/reply")[1]!.body).toEqual({ reply: "reject", message: "Use b.txt" });
  await d.close();
});

test("a question: options asked, the answer sent as labels; answered elsewhere closes it", async () => {
  const { d, sink } = await open("ses_t3");
  await d.send("q", [], {});
  const events = recorded("events-question.jsonl", "ses_t3").filter((e) => e.type !== "question.replied");
  for (const e of events.slice(0, events.findIndex((e) => e.type === "question.asked") + 1)) fake.push(e);
  await until(() => sink.asks.length === 1);
  expect(sink.asks[0]!.ask).toMatchObject({ kind: "question", question: "Pick one?", options: ["Alpha", "Beta"], questions: [{ header: "Choice", options: [{ label: "Alpha", description: "first" }, { label: "Beta", description: "second" }] }] });
  sink.asks[0]!.resolve({ allow: true, answers: ["Beta"] });
  await until(() => fake.posted("/reply").length === 1);
  expect(fake.posted("/reply")[0]).toMatchObject({ path: expect.stringMatching(/^\/question\/que_/), body: { answers: [["Beta"]] } });
  // Another one, answered in the TUI.
  fake.push({ type: "question.asked", properties: { id: "que_2", sessionID: "ses_t3", questions: [{ question: "Again?", options: [] }] } });
  await until(() => sink.asks.length === 2);
  fake.push({ type: "question.replied", properties: { id: "x", sessionID: "ses_t3", requestID: "que_2", answers: [["y"]] } });
  await until(() => !!sink.asks[1]!.signal?.aborted);
  expect(sink.asks[1]!.signal!.reason).toBe("resolved-elsewhere");
  await d.close();
});

test("streaming: deltas append to the reply, a stop isn't an error, a provider error is", async () => {
  const { d, sink } = await open("ses_t4");
  await d.send("SLOW", [], {});
  const events = recorded("events-abort.jsonl", "ses_t4");
  for (const e of events) fake.push(e);
  await until(() => sink.status === "idle");
  const last = sink.t.newest(50).messages.at(-1)!;
  expect(last.role).toBe("assistant");
  expect(last.error).toBeUndefined();
  expect(sink.states.some((s) => s.error)).toBe(false);
  // Interrupt goes to abort.
  await d.interrupt();
  expect(fake.posted("/abort")).toHaveLength(1);
  // A failure says why.
  await d.send("again", [], {});
  fake.push({ type: "session.status", properties: { sessionID: "ses_t4", status: { type: "busy" } } });
  fake.push({ type: "session.error", properties: { sessionID: "ses_t4", error: { name: "APIError", data: { message: "Too many requests", statusCode: 429 } } } });
  fake.push({ type: "session.idle", properties: { sessionID: "ses_t4" } });
  await until(() => sink.states.some((s) => s.error === "OpenCode: Too many requests"));
  expect(sink.rateLimits).toHaveLength(1);
  await d.close();
});

test("settings: model and mode changes, a steer while busy, commands", async () => {
  const { d, sink } = await open("ses_t5");
  await d.setPermissionMode("bypassPermissions");
  expect(modeOf(fake.sessions.get("ses_t5").permission)).toBe("bypassPermissions");
  expect(sink.lastWith("permissionMode")?.permissionMode).toBe("bypassPermissions");
  await expect(d.setPermissionMode("config")).rejects.toThrow();
  await expect(d.setModel("nope")).rejects.toThrow();
  await d.setModel("default");
  await d.send("hi", [], {});
  expect(fake.posted("/prompt_async")[0]!.body.model).toBeUndefined();
  await d.steer("also this");
  expect(fake.posted("/prompt_async")).toHaveLength(2);
  expect(sink.t.newest(50).messages.filter((m) => m.role === "user").map((m) => (m.parts[0] as any).text)).toEqual(["hi", "also this"]);
  fake.commands = [{ name: "review", description: "review changes", source: "command" }, { name: "status", description: "deploy status", source: "command" }, { name: "find", description: "a skill", source: "skill" }, { name: "docs", description: "an MCP prompt", source: "mcp" }];
  // Its own (/review), the config's commands and MCP prompts (custom), skills: as the core tells them apart (theirs).
  expect((await d.commands()).map((c) => [c.name, !!c.custom, !!c.skill])).toEqual([["review", false, false], ["status", true, false], ["find", false, true], ["docs", true, false]]);
  expect(d.lists("status")).toMatchObject({ custom: true });
  expect(d.lists("nope")).toBeUndefined();
  expect(await d.isCommand("/review HEAD")).toBe(true);
  expect(await d.isCommand("/nope")).toBe(false);
  // A TUI command waits for a running turn, but isn't the server's: never prompt text.
  expect(await d.isCommand("/undo")).toBe(true);
  expect(await d.serverCommand("/undo")).toBe(false);
  expect(parseCommand("/review  HEAD~1 ")).toEqual({ name: "review", args: "HEAD~1" });
  fake.push({ type: "session.idle", properties: { sessionID: "ses_t5" } });
  await until(() => sink.status === "idle");
  await d.send("/review HEAD", [], {});
  await until(() => fake.posted("/command").length === 1);
  expect(fake.posted("/command")[0]!.body).toMatchObject({ command: "review", arguments: "HEAD" });
  fake.push({ type: "session.idle", properties: { sessionID: "ses_t5" } });
  await until(() => sink.status === "idle");
  // One of the TUI's own that reaches the driver anyway (the core answers these): refused, never sent.
  await expect(d.send("/undo", [], {})).rejects.toThrow("/undo needs the terminal.");
  expect(fake.posted("/prompt_async")).toHaveLength(2);
  expect(fake.posted("/command")).toHaveLength(1);
  await d.close();
});

test("an uploaded image reaches prompts and slash commands as an OpenCode file part", async () => {
  const data = "iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAIElEQVR4nGP8z0AdwEQlc0YNGjVo1KBRg0YNGjWIAgAAe6oBL3tV+KMAAAAASUVORK5CYII=";
  const attachment = storeFile(dir, "opencode:ses_image", { name: "red.png", mimeType: "image/png", data: Buffer.from(data, "base64") });
  const file = { type: "file", mime: "image/png", filename: "red.png", url: `data:image/png;base64,${data}` };
  const { d, sink } = await open("ses_image");
  await d.send("Describe this", [attachment]);
  expect(fake.posted("/prompt_async")[0]!.body.parts).toEqual([{ type: "text", text: "Describe this" }, file]);
  expect(sink.t.newest(5).messages[0]!.parts).toContainEqual({ type: "image", mimeType: "image/png", data });
  fake.push({ type: "session.idle", properties: { sessionID: "ses_image" } });
  await until(() => sink.status === "idle");
  fake.commands = [{ name: "review" }];
  await d.send("/review HEAD", [attachment]);
  await until(() => fake.posted("/command").length === 1);
  expect(fake.posted("/command")[0]!.body.parts).toEqual([file]);
  await d.close();
});

test("joining a turn another client runs: watched, not driven", async () => {
  fake.status = { ses_t6: { type: "busy" } };
  const { d, sink } = await open("ses_t6", { observe: true, permissionMode: "bypassPermissions" });
  expect(d.turnRunning()).toBe(true);
  expect(sink.status).toBe("running");
  // Observing changes nothing on the session.
  expect(fake.calls.some((c) => c.method === "PATCH")).toBe(false);
  await expect(d.send("x", [], {})).rejects.toThrow(/elsewhere/);
  fake.push({ type: "session.idle", properties: { sessionID: "ses_t6" } });
  await until(() => sink.status === "idle");
  expect(d.turnRunning()).toBe(false);
  await d.close();
});

test("a side chat: read-only rules, its requests refused without asking", async () => {
  const { d, sink } = await open("ses_t7", { readOnly: true });
  expect(modeOf(fake.sessions.get("ses_t7").permission)).toBe("default");
  expect(fake.sessions.get("ses_t7").permission.some((r: any) => r.permission === "*" && r.action === "deny")).toBe(true);
  fake.push({ type: "permission.asked", properties: { id: "per_ro", sessionID: "ses_t7", permission: "bash", patterns: ["rm -rf x"], metadata: {}, tool: {} } });
  await until(() => fake.posted("/reply").length === 1);
  expect(fake.posted("/reply")[0]!.body.reply).toBe("reject");
  expect(sink.asks).toHaveLength(0);
  await expect(d.setPermissionMode("bypassPermissions")).rejects.toThrow();
  await d.close();
});

test("a subagent's request asks in the main session", async () => {
  const { d, sink } = await open("ses_t8");
  fake.push({ type: "session.created", properties: { sessionID: "ses_kid", info: { id: "ses_kid", parentID: "ses_t8" } } });
  fake.push({ type: "permission.asked", properties: { id: "per_kid", sessionID: "ses_kid", permission: "bash", patterns: ["ls"], metadata: { command: "ls" }, tool: {} } });
  await until(() => sink.asks.length === 1);
  expect(sink.asks[0]!.ask.command).toBe("ls");
  // Another session's requests aren't this one's.
  fake.push({ type: "permission.asked", properties: { id: "per_other", sessionID: "ses_other", permission: "bash", patterns: ["ls"], metadata: {}, tool: {} } });
  await Bun.sleep(100);
  expect(sink.asks).toHaveLength(1);
  await d.close();
});

test("the stream comes back after a drop and the session catches up", async () => {
  const { d, sink } = await open("ses_t9");
  fake.messages.set("ses_t9", [{ info: { id: "msg_a", role: "assistant", time: { created: 1, completed: 2 } }, parts: [{ id: "prt_a", type: "text", text: "missed while away" }] }]);
  fake.drop();
  await until(() => fake.connected > 0, 5000);
  await until(() => !!sink.t.get("msg_a"));
  expect(sink.t.get("msg_a")!.parts).toEqual([{ type: "text", text: "missed while away" }]);
  await d.close();
});

test("adapter: new sessions in the server with their mode, models from its providers, the terminal joins it", async () => {
  const id = await opencodeAdapter.newId(dir, { permissionMode: "acceptEdits" });
  expect(modeOf(fake.sessions.get(id).permission)).toBe("acceptEdits");
  fake.config = { model: "anthropic/claude-x" };
  fake.providers = { providers: [{ id: "anthropic", name: "Anthropic", models: { "claude-x": { name: "Claude X", limit: { context: 300000 }, variants: { high: {}, low: {} } } } }], default: {} };
  const { forgetModels } = await import("./models");
  forgetModels();
  const list = await opencodeAdapter.listModels();
  expect(list.models[0]).toMatchObject({ id: "default", resolved: "anthropic/claude-x", efforts: ["low", "high"] });
  expect(list.models[1]).toMatchObject({ id: "anthropic/claude-x", label: "Claude X", description: "Anthropic", efforts: ["low", "high"] });
  expect(list.efforts.map((e) => e.id)).toEqual(["low", "high"]);
  expect(list.permissionModes.map((m) => m.id)).toContain("plan");
  const launch = opencodeAdapter.terminalCommand(id, dir, {});
  expect(launch.argv).toEqual(expect.arrayContaining(["attach", fake.endpoint.url, "--session", id, "--dir", dir]));
  // The password never goes on the command line.
  expect(launch.argv.join(" ")).not.toContain(fake.password);
});

test("requests pending while Tether wasn't listening are asked on joining; one answered meanwhile closes on resync", async () => {
  fake.sessions.set("ses_r1c", { id: "ses_r1c", parentID: "ses_r1", directory: dir });
  fake.permissions = [
    { id: "per_main", sessionID: "ses_r1", permission: "bash", patterns: ["ls"], metadata: { command: "ls" }, tool: {} },
    { id: "per_child", sessionID: "ses_r1c", permission: "edit", patterns: ["a.txt"], metadata: {}, tool: {} },
    { id: "per_other", sessionID: "ses_elsewhere", permission: "bash", patterns: ["rm"], metadata: {}, tool: {} },
  ];
  fake.questions = [{ id: "que_1", sessionID: "ses_r1", questions: [{ question: "Which?", options: [{ label: "A" }] }], tool: {} }];
  const { d, sink } = await open("ses_r1");
  await until(() => sink.asks.length === 3);
  expect(sink.asks.map((a) => a.ask.kind).sort()).toEqual(["approval", "approval", "question"]);
  // Answered in the TUI during a gap: gone from the server's list, so closed here.
  fake.permissions = fake.permissions.filter((p) => p.id === "per_main");
  fake.questions = [];
  fake.drop();
  await until(() => sink.asks.filter((a) => a.signal?.aborted).length === 2);
  expect(sink.asks.find((a) => a.ask.tool === "bash")!.signal?.aborted).toBe(false);
  // An unknown list closes nothing.
  fake.failing.add("/permission");
  fake.drop();
  await Bun.sleep(400);
  expect(sink.asks.find((a) => a.ask.tool === "bash")!.signal?.aborted).toBe(false);
  await d.close();
});

test("after a gap: a turn that started is shown running, one that ended idle", async () => {
  const { d, sink } = await open("ses_r2");
  expect(sink.status).not.toBe("running");
  fake.status = { ses_r2: { type: "busy" } };
  fake.drop();
  await until(() => sink.status === "running");
  expect(d.turnRunning()).toBe(true);
  fake.status = {};
  fake.drop();
  await until(() => sink.status === "idle");
  await d.close();
});

test("modes: Plan shown for OpenCode's plan agent is installed; config never shown over Tether's rules; same mode not appended again", async () => {
  fake.sessions.set("ses_m1", { id: "ses_m1", directory: dir, agent: "plan" });
  const sink = new TestSink();
  const d = await OcDriver.open("ses_m1", dir, {}, sink);
  expect(modeOf(fake.sessions.get("ses_m1").permission)).toBe("plan");
  const n = fake.sessions.get("ses_m1").permission.length;
  await d.setPermissionMode("plan");
  await d.send("hi", [], { permissionMode: "plan" });
  expect(fake.sessions.get("ses_m1").permission.length).toBe(n);
  await d.close();
  // Resumed asking for "config" over Tether's rules: the stored mode shows, nothing appended.
  const sink2 = new TestSink();
  const d2 = await OcDriver.open("ses_m1", dir, { permissionMode: "config" }, sink2);
  expect(sink2.lastWith("permissionMode")?.permissionMode).toBe("plan");
  expect(fake.sessions.get("ses_m1").permission.length).toBe(n);
  await d2.close();
  // A side chat opened twice: its rules go on once.
  fake.sessions.set("ses_m2", { id: "ses_m2", directory: dir });
  await (await OcDriver.open("ses_m2", dir, { readOnly: true }, new TestSink())).close();
  const once = fake.sessions.get("ses_m2").permission.length;
  await (await OcDriver.open("ses_m2", dir, { readOnly: true }, new TestSink())).close();
  expect(fake.sessions.get("ses_m2").permission.length).toBe(once);
});

test("a subagent's session is made with its parent's mode before `task` runs (the plugin), and fails closed", async () => {
  const { MODES_PLUGIN } = await import("./daemon");
  const mod = await import(MODES_PLUGIN);
  const made: any[] = [];
  const sessions: Record<string, any> = { ses_p: { id: "ses_p", permission: modeRules("default") }, ses_cfg: { id: "ses_cfg" } };
  const client = {
    session: {
      get: async ({ path }: any) => (sessions[path.id] ? { data: sessions[path.id] } : { error: { name: "NotFound" } }),
      create: async ({ body }: any) => (made.push(body), { data: { id: "ses_kid", ...body } }),
      update: async ({ path, body }: any) => ((sessions[path.id].permission = [...(sessions[path.id].permission ?? []), ...body.permission]), { data: sessions[path.id] }),
    },
    app: { agents: async () => ({ data: [{ name: "build", mode: "primary" }, { name: "general", mode: "subagent" }, { name: "explore", mode: "subagent" }] }) },
  };
  const hooks = await (Object.values(mod)[0] as any)({ client, directory: "/p" });
  const out = { args: { description: "Look", subagent_type: "explore", prompt: "x" } as any };
  await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_p" }, out);
  expect(out.args.task_id).toBe("ses_kid");
  expect(made[0]).toMatchObject({ parentID: "ses_p", title: "Look (@explore subagent)", agent: "explore" });
  expect(modeOf(made[0].permission)).toBe("default");
  const last = (rules: any[], perm: string) => [...rules].reverse().find((r) => r.permission === perm || r.permission === "*")?.action;
  expect(last(made[0].permission, "bash")).toBe("ask");
  expect(last(made[0].permission, "task")).toBe("deny");
  // A session Tether never set a mode on is OpenCode's own business.
  const cfg = { args: { description: "x" } as any };
  await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_cfg" }, cfg);
  expect(cfg.args.task_id).toBeUndefined();
  // A child the model names gets the mode; one that isn't the caller's is refused.
  sessions.ses_old = { id: "ses_old", parentID: "ses_p" };
  await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_p" }, { args: { task_id: "ses_old" } });
  expect(modeOf(sessions.ses_old.permission)).toBe("default");
  // Resumed again in the same mode: nothing appended.
  const n = sessions.ses_old.permission.length;
  await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_p" }, { args: { task_id: "ses_old" } });
  expect(sessions.ses_old.permission.length).toBe(n);
  // An agent that isn't a subagent: refused before any session is made.
  const count = made.length;
  await expect(hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_p" }, { args: { subagent_type: "build" } })).rejects.toThrow(/Unknown agent/);
  await expect(hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_p" }, { args: { subagent_type: "nope" } })).rejects.toThrow(/Unknown agent/);
  expect(made.length).toBe(count);
  sessions.ses_alien = { id: "ses_alien", parentID: "ses_other" };
  await expect(hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_p" }, { args: { task_id: "ses_alien" } })).rejects.toThrow();
  // Can't read the parent: the call fails rather than run a child without its mode.
  await expect(hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_gone" }, { args: {} })).rejects.toThrow();
  // `task` itself needs no ask any more; the plugin is in every server's config.
  for (const m of ["default", "acceptEdits", "plan", "bypassPermissions"]) expect(last(modeRules(m), "task")).toBe("allow");
  for (const m of ["default", "acceptEdits", "plan"]) expect(modeRules(m).filter((r) => r.permission === "read").at(-1)).toEqual({ permission: "read", pattern: "mcp:*", action: "ask" });
  const { configContent } = await import("./daemon");
  // As a file URL (a path with `#` or spaces still loads).
  const { pathToFileURL } = await import("node:url");
  expect(JSON.parse(configContent({})).plugin).toContain(pathToFileURL(MODES_PLUGIN).href);
  expect(pathToFileURL("/a#b/c d.js").href).toBe("file:///a%23b/c%20d.js");
});

test("a steer counts as Tether's: the turn it starts isn't another client's", async () => {
  const { d } = await open("ses_st");
  await d.steer("more");
  fake.push({ type: "session.status", properties: { sessionID: "ses_st", status: { type: "busy" } } });
  await Bun.sleep(100);
  expect(d.turnRunning()).toBe(false);
  await d.close();
});

test("a mode switch reaches running subagents (with a child's denies); a child without the mode is stopped", async () => {
  const { d, sink } = await open("ses_ms");
  // A child the plugin made: it carries the mode.
  fake.sessions.set("ses_msk", { id: "ses_msk", parentID: "ses_ms", directory: dir, permission: childRules(modeRules("default")) });
  fake.push({ type: "session.created", properties: { info: fake.sessions.get("ses_msk") } });
  await Bun.sleep(150);
  expect(fake.posted("/session/ses_msk/abort")).toHaveLength(0);
  await d.setPermissionMode("bypassPermissions");
  const kid = fake.sessions.get("ses_msk").permission;
  expect(modeOf(kid)).toBe("bypassPermissions");
  // The child's own denies stay last.
  expect(kid.slice(-2)).toEqual(CHILD_DENIES);
  // A child with no mode of Tether's (no plugin): given the mode, stopped, and the session says why.
  fake.sessions.set("ses_bad", { id: "ses_bad", parentID: "ses_ms", directory: dir, permission: [{ permission: "todowrite", pattern: "*", action: "deny" }] });
  fake.push({ type: "session.created", properties: { info: fake.sessions.get("ses_bad") } });
  await until(() => fake.posted("/session/ses_bad/abort").length === 1);
  expect(modeOf(fake.sessions.get("ses_bad").permission)).toBe("bypassPermissions");
  expect(String(sink.lastWith("error")?.error)).toMatch(/plugin/);
  await d.close();
});

test("a subagent that appeared during a gap gets the same check; the check follows the session's own rules", async () => {
  const { d, sink } = await open("ses_gap");
  fake.sessions.set("ses_gapk", { id: "ses_gapk", parentID: "ses_gap", directory: dir, permission: [] });
  fake.drop();
  // The abort and the session's error come apart: wait for both.
  await until(() => fake.posted("/session/ses_gapk/abort").length === 1 && !!sink.lastWith("error")?.error);
  expect(modeOf(fake.sessions.get("ses_gapk").permission)).toBe("default");
  expect(String(sink.lastWith("error")?.error)).toMatch(/plugin/);
  await d.close();
});

test("/compact is OpenCode's summarize with the session's model, shown as your command; never prompt text", async () => {
  const { d, sink } = await open("ses_c1");
  await d.send("/compact", [], {});
  await until(() => fake.posted("/summarize").length === 1);
  expect(fake.posted("/summarize")[0]!.body).toEqual({ providerID: "fake", modelID: "fake-model" });
  expect(fake.posted("/prompt_async")).toHaveLength(0);
  expect(sink.t.newest(10).messages.at(-1)).toMatchObject({ role: "user", localCommand: true, parts: [{ type: "text", text: "/compact" }] });
  expect(sink.status).toBe("running");
  fake.push({ type: "session.idle", properties: { sessionID: "ses_c1" } });
  await until(() => sink.status === "idle");
  // A pinned model is the one it compacts with; /summarize is the same.
  await d.send("/summarize", [], { model: "fake/fake-two" });
  await until(() => fake.posted("/summarize").length === 2);
  expect(fake.posted("/summarize")[1]!.body).toEqual({ providerID: "fake", modelID: "fake-two" });
  await d.close();
});

test("/undo and /redo walk OpenCode's revert point a prompt at a time, as its TUI does", async () => {
  const { d } = await open("ses_u1");
  const user = (id: string, text: string) => ({ info: { id, role: "user" }, parts: [{ id: `prt_${id}`, type: "text", text }] });
  const reply = (id: string) => ({ info: { id, role: "assistant" }, parts: [] });
  fake.messages.set("ses_u1", [user("msg_01", "first ask"), reply("msg_02"), user("msg_03", "second ask"), reply("msg_04")]);
  expect(await d.command("redo")).toBe("Nothing to redo.");
  expect(await d.command("undo")).toContain("before “second ask”");
  expect(fake.sessions.get("ses_u1").revert).toEqual({ messageID: "msg_03" });
  expect(await d.command("undo")).toContain("before “first ask”");
  expect(fake.sessions.get("ses_u1").revert).toEqual({ messageID: "msg_01" });
  expect(await d.command("undo")).toBe("Nothing to undo.");
  expect(await d.command("redo")).toBe("Redid up to before “second ask”. /redo again for the rest.");
  expect(fake.sessions.get("ses_u1").revert).toEqual({ messageID: "msg_03" });
  expect(await d.command("redo")).toBe("Redid everything that was undone.");
  expect(fake.sessions.get("ses_u1").revert).toBeUndefined();
  expect(fake.posted("/unrevert")).toHaveLength(1);
  expect(fake.posted("/prompt_async")).toHaveLength(0);
  await d.close();
});

test("the menu's sections from the server's list: its own init and review, skills, and custom commands (config, MCP prompts)", async () => {
  const { d } = await open("ses_menu");
  fake.commands = [
    { name: "init", description: "guided AGENTS.md setup", source: "command" },
    { name: "review", description: "review changes", source: "command" },
    { name: "ship-it", description: "Mine", source: "command" },
    { name: "gh:issue", description: "An MCP prompt", source: "mcp" },
    { name: "grill-me", description: "A skill", source: "skill" },
    { name: "older", description: "No source (an older server)" },
  ];
  expect(await d.commands()).toEqual([
    { name: "init", description: "guided AGENTS.md setup" },
    { name: "review", description: "review changes" },
    { name: "ship-it", description: "Mine", custom: true },
    { name: "gh:issue", description: "An MCP prompt", custom: true },
    { name: "grill-me", description: "A skill", skill: true },
    { name: "older", description: "No source (an older server)" },
  ]);
  await d.close();
});
