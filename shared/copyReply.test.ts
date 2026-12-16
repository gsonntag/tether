import { expect, test } from "bun:test";
import { replyBack, withoutCommands } from "./copyReply";
import type { Msg, Part } from "./transcript";

const text = (t: string): Part => ({ type: "text", text: t });
const user = (id: string): Msg => ({ id, role: "user", parts: [text("hi")], ts: 1 });
const reply = (id: string, parts: Part[]): Msg => ({ id, role: "assistant", parts, ts: 1 });
const tool = { type: "tool", id: "t", name: "Bash", kind: "shell", status: "done", input: {} } as Part;

test("/copy [n]: the reply that ends the nth finished turn back, and the parts Copy takes", () => {
  const msgs = [user("u1"), reply("a1", [text("first")]), user("u2"), reply("a2", [text("look"), tool, text("second")])];
  expect(replyBack(msgs, 1, false)).toEqual({ msgId: "a2", parts: [2] });
  expect(replyBack(msgs, 2, false)).toEqual({ msgId: "a1", parts: [0] });
  expect(replyBack(msgs, 3, false)).toBeUndefined();
  // A turn still running hasn't finished: the one before it.
  expect(replyBack(msgs, 1, true)).toEqual({ msgId: "a1", parts: [0] });
  expect(replyBack([], 1, false)).toBeUndefined();
});

test("/copy mid-turn: a command Tether answered (and its notice) doesn't end the running turn, so its reply so far isn't a finished one", () => {
  const cmd: Msg = { id: "c1", role: "user", ts: 1, localCommand: true, tetherCommand: true, parts: [text("/copy")] };
  const answer: Msg = { id: "n1", role: "notice", level: "info", ts: 1, answers: "c1", parts: [text("Copying the last reply.")] };
  const msgs = [user("u1"), reply("a1", [text("first")]), user("u2"), reply("a2", [text("half way")]), cmd, answer];
  expect(replyBack(msgs, 1, true)).toEqual({ msgId: "a1", parts: [0] });
  expect(withoutCommands(msgs).map((m) => m.id)).toEqual(["u1", "a1", "u2", "a2"]);
});

test("withoutCommands takes a command's own answer only: the turn's other notices after it stay (a Stop, an error)", () => {
  const cmd: Msg = { id: "c1", role: "user", ts: 1, localCommand: true, tetherCommand: true, parts: [text("/diff")] };
  const answer: Msg = { id: "n1", role: "notice", level: "info", ts: 1, answers: "c1", parts: [text("Opening Diff.")] };
  const stopped: Msg = { id: "n2", role: "notice", level: "info", ts: 1, parts: [text("Interrupted")] };
  const failed: Msg = { id: "n3", role: "notice", level: "error", ts: 1, parts: [text("API error")] };
  const msgs = [user("u1"), reply("a1", [text("half way")]), cmd, answer, stopped, failed];
  expect(withoutCommands(msgs).map((m) => m.id)).toEqual(["u1", "a1", "n2", "n3"]);
  // Another command's answer (that command not here: an older page) stays too.
  expect(withoutCommands([user("u1"), cmd, { ...answer, id: "n4", answers: "c9" }]).map((m) => m.id)).toEqual(["u1", "n4"]);
});
