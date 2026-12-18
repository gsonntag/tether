import { expect, test } from "bun:test";
import type { Msg } from "./transcript";
import { applyToWindow, prependPage, type TranscriptWindow } from "./window";

const msg = (id: string, text = id): Msg => ({ id, role: "assistant", ts: 0, parts: [{ type: "text", text }, { type: "tool", id: `t-${id}`, name: "Bash", kind: "shell", input: {}, status: "running" }] });
const win = (...ids: string[]): TranscriptWindow => ({ messages: ids.map((i) => msg(i)), hasOlder: true });
const ids = (w: TranscriptWindow) => w.messages.map((m) => m.id);

test("a new message is appended; a replacement of a loaded one stays in place", () => {
  let w = applyToWindow(win("m5", "m6"), { type: "msg", msg: msg("m7"), isNew: true });
  expect(ids(w)).toEqual(["m5", "m6", "m7"]);
  w = applyToWindow(w, { type: "msg", msg: msg("m5", "edited") });
  expect(ids(w)).toEqual(["m5", "m6", "m7"]);
  expect(w.messages[0]!.parts[0]).toEqual({ type: "text", text: "edited" });
});

test("a late update to a message outside the window is ignored, not appended", () => {
  const w = win("m5", "m6");
  expect(applyToWindow(w, { type: "msg", msg: msg("m1", "late tool result") })).toBe(w);
  expect(applyToWindow(w, { type: "tool", msgId: "m1", toolId: "t-m1", patch: { status: "done" } })).toBe(w);
  expect(applyToWindow(w, { type: "delta", msgId: "m1", part: 0, text: "x" })).toBe(w);
  // Paging up later brings m1 once, with its current content.
  const paged = prependPage(w, { messages: [msg("m1", "late tool result"), msg("m5", "stale")], hasOlder: false });
  expect(ids(paged)).toEqual(["m1", "m5", "m6"]);
  expect(paged.messages[1]!.parts[0]).toEqual({ type: "text", text: "m5" });
  expect(paged.hasOlder).toBe(false);
});

test("deltas, tool patches and resets", () => {
  let w = applyToWindow(win("m1"), { type: "delta", msgId: "m1", part: 0, text: "!" });
  expect(w.messages[0]!.parts[0]).toEqual({ type: "text", text: "m1!" });
  // On a tool part a delta appends to its output (a `!` command's card streaming).
  expect((applyToWindow(w, { type: "delta", msgId: "m1", part: 1, text: "x" }).messages[0]!.parts[1] as any).output).toBe("x");
  expect(applyToWindow(w, { type: "delta", msgId: "m1", part: 5, text: "x" })).toEqual(w);
  w = applyToWindow(w, { type: "tool", msgId: "m1", toolId: "t-m1", patch: { status: "done", output: "ok" } });
  expect(w.messages[0]!.parts[1]).toMatchObject({ type: "tool", id: "t-m1", status: "done", output: "ok" });
  w = applyToWindow(w, { type: "reset", messages: [msg("c1")], hasOlder: false });
  expect(w).toEqual({ messages: [msg("c1")], hasOlder: false });
});

test("a delta for a part that was cut short is ignored, never appended after the cut", () => {
  const cut: Msg = { id: "m1", role: "assistant", ts: 0, parts: [{ type: "text", text: "abc", truncated: 100_000 }] };
  const w = { messages: [cut], hasOlder: false };
  expect(applyToWindow(w, { type: "delta", msgId: "m1", part: 0, text: "more" })).toEqual(w);
});

test("a delta for a part cut to its end is appended: the end is what it holds", () => {
  const cut: Msg = { id: "m1", role: "assistant", ts: 0, parts: [{ type: "text", text: "abc", truncated: 100_000, cutStart: true }] };
  const out = applyToWindow({ messages: [cut], hasOlder: false }, { type: "delta", msgId: "m1", part: 0, text: "more" });
  expect(out.messages[0]!.parts[0]).toEqual({ type: "text", text: "abcmore", truncated: 100_000, cutStart: true });
});

test("a delta counts parts in the whole message, past the ones left out", () => {
  const m: Msg = { id: "m1", role: "assistant", ts: 0, partsBefore: 5, parts: [{ type: "text", text: "a" }, { type: "text", text: "b" }] };
  const w = { messages: [m], hasOlder: false };
  expect(applyToWindow(w, { type: "delta", msgId: "m1", part: 6, text: "+" }).messages[0]!.parts).toEqual([{ type: "text", text: "a" }, { type: "text", text: "b+" }]);
  // One for a part left out isn't there to change.
  expect(applyToWindow(w, { type: "delta", msgId: "m1", part: 2, text: "+" })).toEqual(w);
});

test("a tool patch that says the output is whole clears cutStart; an old runner's cut clears it too", () => {
  const part = { type: "tool" as const, id: "t", name: "Bash", kind: "shell" as const, input: {}, status: "running" as const, output: "end", truncated: 999_999, cutStart: true };
  const w = { messages: [{ id: "m", role: "assistant" as const, ts: 0, parts: [part] }], hasOlder: false };
  expect(applyToWindow(w, { type: "tool", msgId: "m", toolId: "t", patch: { output: "all", truncated: 0 } }).messages[0]!.parts[0]).not.toHaveProperty("cutStart");
  expect(applyToWindow(w, { type: "tool", msgId: "m", toolId: "t", patch: { output: "start", truncated: 5_000_000 } }).messages[0]!.parts[0]).not.toHaveProperty("cutStart");
  expect(applyToWindow(w, { type: "tool", msgId: "m", toolId: "t", patch: { output: "end2", truncated: 5_000_000, cutStart: true } }).messages[0]!.parts[0]).toMatchObject({ cutStart: true });
});

test("a tool patch clears flags an earlier, bigger value left", () => {
  const part = { type: "tool" as const, id: "t", name: "Bash", kind: "shell" as const, input: { preview: "…" }, inputTruncated: true, status: "running" as const, output: "x", truncated: 999_999 };
  const w = { messages: [{ id: "m", role: "assistant" as const, ts: 0, parts: [part] }], hasOlder: false };
  const out = applyToWindow(w, { type: "tool", msgId: "m", toolId: "t", patch: { output: "short", truncated: 0, input: { command: "ls" }, inputTruncated: false } });
  expect(out.messages[0]!.parts[0]).toEqual({ type: "tool", id: "t", name: "Bash", kind: "shell", status: "running", output: "short", input: { command: "ls" } });
});
