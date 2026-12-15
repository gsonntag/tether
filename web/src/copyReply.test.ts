import { describe, expect, test } from "bun:test";
import type { Msg, Part } from "../../shared/transcript";
import { replyText, replyTextParts, turnEnds } from "./copyReply";

const text = (t: string): Part => ({ type: "text", text: t });
const tool: Part = { type: "tool", id: "t1", name: "Bash", kind: "shell", status: "done", input: { command: "ls" } } as Part;
const user = (id: string): Msg => ({ id, role: "user", parts: [text("hi")], ts: 1 });
const reply = (id: string, parts: Part[], extra: Partial<Msg> = {}): Msg => ({ id, role: "assistant", parts, ts: 1, ...extra });
const notice = (id: string): Msg => ({ id, role: "notice", parts: [text("note")], ts: 1 });

describe("turnEnds", () => {
  test("the reply before your next message, and the last one when nothing runs", () => {
    const msgs = [user("u1"), reply("a1", [tool]), reply("a2", [text("done")]), user("u2"), reply("a3", [text("ok")])];
    expect([...turnEnds(msgs, false)]).toEqual(["a3", "a2"]);
  });
  test("not the last reply while a turn runs, nor one still streaming", () => {
    const msgs = [user("u1"), reply("a1", [text("one")]), user("u2"), reply("a2", [text("two")])];
    expect([...turnEnds(msgs, true)]).toEqual(["a1"]);
    expect([...turnEnds([user("u1"), reply("a1", [text("x")], { streaming: true })], false)]).toEqual([]);
  });
  test("notices in between don't count; a reply with no text gets none", () => {
    expect([...turnEnds([user("u1"), reply("a1", [text("x")]), notice("n1")], false)]).toEqual(["a1"]);
    expect([...turnEnds([user("u1"), reply("a1", [tool])], false)]).toEqual([]);
  });
});

describe("replyText", () => {
  test("the text after the last tool call", () => {
    const parts = [text("Let me look."), tool, text("Here it is."), text("And more.")];
    const idx = replyTextParts(parts);
    expect(idx).toEqual([2, 3]);
    expect(replyText(parts, idx)).toBe("Here it is.\n\nAnd more.");
  });
  test("every text part when the reply ends on a tool call; thinking is left out", () => {
    const parts: Part[] = [{ type: "thinking", text: "hmm" }, text(" Answer "), tool];
    expect(replyText(parts, replyTextParts(parts))).toBe("Answer");
  });
});
