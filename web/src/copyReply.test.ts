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

test("Copy on a reply with its earlier parts left out: indexes count the whole message", async () => {
  const { copyReplyText } = await import("./copyReply");
  const isCut = (p: Part) => !!(p as { truncated?: number }).truncated;
  const tool: Part = { type: "tool", id: "t", name: "Bash", kind: "shell", status: "done", input: {} };
  const fetched: number[] = [];
  const whole: Record<number, Part> = { 3: tool, 4: { type: "text", text: "Here is" }, 5: { type: "text", text: "the answer" } };
  const get = async (i: number) => (fetched.push(i), whole[i]!);
  // The answer begins among the parts left out: fetched back to the last call, no further.
  expect(await copyReplyText([{ type: "text", text: "the answer" }], [5], {}, isCut, get)).toBe("Here is\n\nthe answer");
  expect(fetched).toEqual([4, 3]);
  // A call among the parts shown: nothing earlier is fetched; a part cut short is, by its whole index.
  fetched.length = 0;
  expect(await copyReplyText([tool, { type: "text", text: "the ans", truncated: 99, cutStart: true }], [3, 5], {}, isCut, get)).toBe("the answer");
  expect(fetched).toEqual([5]);
});

test("Copy on an older runner's reply with its end left out fetches the end: the answer is there", async () => {
  const { copyReplyText } = await import("./copyReply");
  const tool: Part = { type: "tool", id: "t", name: "Bash", kind: "shell", status: "done", input: {} };
  const got: number[] = [];
  const out = await copyReplyText([{ type: "text", text: "Looking" }, tool], [0, 1], {}, () => false, async (i) => (got.push(i), { type: "text", text: `end ${i}` }), [2, 3]);
  expect(out).toBe("end 2\n\nend 3");
  expect(got).toEqual([2, 3]);
});
