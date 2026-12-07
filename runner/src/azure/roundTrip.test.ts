// What Claude Code sends back on its next request, from what the gateway gave it: the provider's own
// reasoning on a tool-calling turn (DeepSeek/Kimi thinking modes require it), and Claude Code
// 2.1.332's mid-conversation system message kept in place (a recorded request body).
import { expect, test } from "bun:test";
import fixture from "./fixtures/claude-2.1.332-messages.json";
import { TETHER_REASONING_SIGNATURE } from "./anthropicSse";
import { ChatStream, toChatRequest } from "./toChat";
import { toResponsesRequest } from "./toResponses";

const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: "c", model: "DeepSeek-V4", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/** The assistant message Claude Code rebuilds from the stream's events. */
function assistantFrom(frames: string[]) {
  const content: any[] = [];
  for (const frame of frames) {
    const e = JSON.parse(frame.split("\n").find((l) => l.startsWith("data:"))!.slice(5));
    if (e.type === "content_block_start") content[e.index] = { ...e.content_block };
    if (e.type === "content_block_delta") {
      const b = content[e.index];
      if (e.delta.type === "thinking_delta") b.thinking += e.delta.thinking;
      if (e.delta.type === "signature_delta") b.signature = e.delta.signature;
      if (e.delta.type === "text_delta") b.text += e.delta.text;
      if (e.delta.type === "input_json_delta") b.json = (b.json ?? "") + e.delta.partial_json;
    }
    if (e.type === "content_block_stop" && content[e.index].type === "tool_use") { content[e.index].input = JSON.parse(content[e.index].json); delete content[e.index].json; }
  }
  return { role: "assistant", content };
}

test("a tool-calling turn's reasoning goes back as reasoning_content; Anthropic's thinking and a plain answer's reasoning don't", () => {
  const stream = new ChatStream();
  const frames = [...stream.push(chunk({ role: "assistant", reasoning_content: "I should run ls." }) + chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "Bash", arguments: '{"command":"ls"}' } }] }) + chunk({}, "tool_calls") + "data: [DONE]\n\n"), ...stream.finish()];
  const assistant = assistantFrom(frames);
  expect(assistant.content[0]).toEqual({ type: "thinking", thinking: "I should run ls.", signature: TETHER_REASONING_SIGNATURE });
  const next = toChatRequest({ max_tokens: 100, messages: [
    { role: "user", content: "earlier" },
    { role: "assistant", content: [{ type: "thinking", thinking: "Claude's own", signature: "EqQBCkYIBxgCKkB" }, { type: "thinking", thinking: "plain answer's", signature: TETHER_REASONING_SIGNATURE }, { type: "text", text: "Hello" }] },
    { role: "user", content: "list files" },
    assistant,
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "a.txt" }] },
  ] }, { deployment: "ds" }) as any;
  const turns = next.messages.filter((m: any) => m.role === "assistant");
  expect(turns[0]).toEqual({ role: "assistant", content: "Hello" });
  expect(turns[1]).toEqual({ role: "assistant", content: null, reasoning_content: "I should run ls.", tool_calls: [{ id: "call_1", type: "function", function: { name: "Bash", arguments: '{"command":"ls"}' } }] });
  expect(next.messages.at(-1)).toEqual({ role: "tool", tool_call_id: "call_1", content: "a.txt" });
  expect(JSON.stringify(next)).not.toContain("Claude's own");
});

test("Claude Code 2.1.332's mid-conversation system message stays a system message, in place, on both APIs", () => {
  expect(fixture.messages.map((m) => m.role)).toEqual(["user", "system"]);
  const chat = toChatRequest(fixture, { deployment: "ds" }) as any;
  expect(chat.messages.map((m: any) => m.role)).toEqual(["system", "user", "system"]);
  expect(chat.messages[2].content).toStartWith("# Environment");
  const responses = toResponsesRequest(fixture, { deployment: "luna" }) as any;
  expect(responses.input.map((i: any) => i.role)).toEqual(["user", "system"]);
  expect(responses.input[1].content[0]).toMatchObject({ type: "input_text" });
  expect(responses.instructions).toContain("Claude Agent SDK");
});
