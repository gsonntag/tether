import { expect, test } from "bun:test";
import { replyBack } from "./copyReply";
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
