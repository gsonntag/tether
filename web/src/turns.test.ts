import { expect, test } from "bun:test";
import type { Msg, Part } from "../../shared/transcript";
import { toolName, turnHeads, turnStatus } from "./turns";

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
