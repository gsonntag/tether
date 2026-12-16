import { expect, test } from "bun:test";
import { entryText, snippet } from "./search";

test("Claude entries: the person's and the agent's text, not tool output or meta", () => {
  expect(entryText(JSON.stringify({ type: "user", message: { role: "user", content: "fix the login bug" } }))).toEqual({ role: "user", text: "fix the login bug" });
  expect(entryText(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "thinking", thinking: "login" }, { type: "text", text: "Found the login bug" }, { type: "tool_use", input: { q: "login" } }] } }))).toEqual({ role: "assistant", text: "Found the login bug" });
  expect(entryText(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "login output" }] } }))).toBeUndefined();
  expect(entryText(JSON.stringify({ type: "user", isMeta: true, message: { role: "user", content: "login" } }))).toBeUndefined();
  expect(entryText("not json")).toBeUndefined();
});

test("Codex entries: response_item messages", () => {
  expect(entryText(JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done with login" }] } }))).toEqual({ role: "assistant", text: "Done with login" });
  expect(entryText(JSON.stringify({ type: "response_item", payload: { type: "function_call", arguments: "login" } }))).toBeUndefined();
});

test("snippet: the words around the match on one line", () => {
  expect(snippet("short text about login here", "login")).toBe("short text about login here");
  const long = `${"a ".repeat(200)}the login bug${" b".repeat(200)}`;
  const s = snippet(long, "login", 60)!;
  expect(s.startsWith("…") && s.endsWith("…") && s.includes("login")).toBe(true);
  expect(snippet("nothing", "login")).toBeUndefined();
});
