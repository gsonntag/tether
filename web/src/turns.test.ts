import { expect, test } from "bun:test";
import type { Msg, Part } from "../../shared/transcript";
import { runningStatus, toolName, turnHeads, turnStatus } from "./turns";

const user = (id: string): Msg => ({ id, role: "user", ts: 0, parts: [{ type: "text", text: id }] });
const reply = (id: string, parts: Part[] = [{ type: "text", text: id }], extra: Partial<Msg> = {}): Msg => ({ id, role: "assistant", ts: 0, model: "claude-haiku-5-5", parts, ...extra });
const notice = (id: string, text: string): Msg => ({ id, role: "notice", level: "info", ts: 0, parts: [{ type: "text", text }] });

test("a run of replies is one turn, headed by its first reply", () => {
  const { heads, replyModel } = turnHeads([user("u1"), reply("a1"), reply("a2"), user("u2"), reply("a3")], false);
  expect([...heads.keys()]).toEqual(["a1", "a3"]);
  expect(heads.get("a1")).toEqual({ state: "done", model: "claude-haiku-5-5" });
  expect(replyModel.get("u1")).toBe("claude-haiku-5-5");
  expect(replyModel.get("u2")).toBe("claude-haiku-5-5");
});

test("the last turn works while the session runs, naming a running tool", () => {
  const running: Part = { type: "tool", id: "t", name: "Bash", kind: "shell", input: {}, status: "running" };
  const { heads } = turnHeads([user("u1"), reply("a1"), user("u2"), reply("a2", [running])], true);
  expect(heads.get("a1")?.state).toBe("done");
  expect(heads.get("a2")).toMatchObject({ state: "working", tool: "Bash" });
  // a message of yours after it: that turn is over, the next hasn't answered yet
  expect(turnHeads([user("u1"), reply("a1"), user("u2")], true).heads.get("a1")?.state).toBe("done");
});

test("an error fails the turn; Interrupted after it stops it", () => {
  expect(turnHeads([user("u"), reply("a", undefined, { error: "boom" })], false).heads.get("a")?.state).toBe("failed");
  expect(turnHeads([user("u"), reply("a"), notice("n", "Interrupted")], false).heads.get("a")?.state).toBe("stopped");
  expect(turnHeads([user("u"), reply("a"), notice("n", "Context compacted")], false).heads.get("a")?.state).toBe("done");
});

test("the status line", () => {
  expect(turnStatus({ state: "working", tool: "mcp__github__create_issue" })).toBe("Using create_issue");
  expect(turnStatus({ state: "working" })).toBe("Working…");
  expect(turnStatus({ state: "done" })).toBe("Completed");
  expect(turnStatus({ state: "stopped" })).toBe("Stopped");
  expect(toolName("Read")).toBe("Read");
});

test("with older messages not loaded, a reply at the start of the window gets no head (it may be mid-turn)", () => {
  const msgs = [reply("a0"), reply("a1"), user("u1"), reply("a2")];
  expect([...turnHeads(msgs, false, true).heads.keys()]).toEqual(["a2"]);
  // all loaded: it starts a turn
  expect([...turnHeads(msgs, false, false).heads.keys()]).toEqual(["a0", "a2"]);
});

test("notices after the last reply don't stop it being the working turn", () => {
  const { heads } = turnHeads([user("u"), reply("a"), notice("n", "Context compacted")], true);
  expect(heads.get("a")?.state).toBe("working");
});

test("a long transcript is read in one pass", () => {
  const msgs: Msg[] = [];
  for (let i = 0; i < 20000; i++) msgs.push(i % 2 ? reply(`a${i}`) : user(`u${i}`));
  const t0 = performance.now();
  expect(turnHeads(msgs, true).heads.size).toBe(10000);
  expect(performance.now() - t0).toBeLessThan(500);
});

test("the working line says which tool the newest turn runs, and nothing once none runs", () => {
  const running = { type: "tool", id: "t", name: "Bash", kind: "shell", status: "running", input: {} } as any;
  const done = { ...running, status: "done" };
  expect(runningStatus([user("u1"), reply("a1", [running])])).toBe("Using Bash");
  expect(runningStatus([user("u1"), reply("a1", [running]), reply("a2")])).toBe("Using Bash");
  expect(runningStatus([user("u1"), reply("a1", [done])])).toBeUndefined();
  expect(runningStatus([user("u1"), reply("a1", [running]), user("u2")])).toBeUndefined();
});

test("a command Tether answers mid-turn (/diff and its notice) is no turn boundary: the running turn keeps its head", () => {
  const running: Part = { type: "tool", id: "t", name: "Bash", kind: "shell", input: {}, status: "running" };
  const cmd: Msg = { id: "c1", role: "user", ts: 0, localCommand: true, tetherCommand: true, parts: [{ type: "text", text: "/diff" }] };
  const msgs = [user("u1"), reply("a1", [{ type: "text", text: "looking" }]), cmd, { ...notice("n1", "Opening Diff."), answers: "c1" }, reply("a2", [running], { streaming: true })];
  const { heads } = turnHeads(msgs, true);
  expect([...heads.keys()]).toEqual(["a1"]);
  expect(heads.get("a1")).toMatchObject({ state: "working", tool: "Bash" });
  expect(runningStatus(msgs)).toBe("Using Bash");
  // A harness's own stored command (localCommand only) still starts its turn as before.
  const own: Msg = { ...cmd, id: "c2", tetherCommand: undefined, parts: [{ type: "text", text: "/review" }] };
  expect([...turnHeads([user("u1"), reply("a1"), own, reply("a2")], false).heads.keys()]).toEqual(["a1", "a2"]);
});

test("Stopped or failed right after a mid-turn /diff: the turn reads stopped or failed, not done", () => {
  const cmd: Msg = { id: "c1", role: "user", ts: 0, localCommand: true, tetherCommand: true, parts: [{ type: "text", text: "/diff" }] };
  const answer = { ...notice("n1", "Opening Diff."), answers: "c1" };
  const stopped = turnHeads([user("u1"), reply("a1", [{ type: "text", text: "looking" }]), cmd, answer, notice("n2", "Interrupted")], false).heads.get("a1");
  expect(stopped?.state).toBe("stopped");
  const failed = turnHeads([user("u1"), reply("a1", [{ type: "text", text: "looking" }], { error: "API error" }), cmd, answer], false).heads.get("a1");
  expect(failed?.state).toBe("failed");
});
