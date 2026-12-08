import { expect, test } from "bun:test";
import { ChatStream, toChatMessage, toChatRequest } from "./toChat";

const deployment = "foundry-kimi";
const image = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } };
const imagePart = { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } };
const tools = [{ name: "lookup", input_schema: { type: "object" }, cache_control: {} }, { name: "web", type: "web_search_20250305" }];
const functionCall = (id: string, args: string) => ({ id, type: "function", function: { name: "lookup", arguments: args } });

test("Chat request translates turn history, parallel calls, images and tool results", () => {
  const request = toChatRequest({
    model: "claude", system: [{ type: "text", text: "Instructions", cache_control: {} }], tools,
    tool_choice: { type: "any", disable_parallel_tool_use: true }, max_tokens: 120, stream: true,
    messages: [
      { role: "user", content: [{ type: "text", text: "Compare" }, image] },
      { role: "assistant", content: [
        { type: "thinking", thinking: "earlier", signature: "private" },
        { type: "redacted_thinking", data: "private" },
        { type: "text", text: "Checking", citations: [{}] },
        { type: "tool_use", id: "a", name: "lookup", input: { n: 1 } },
        { type: "tool_use", id: "b", name: "lookup", input: { n: 2 } },
      ] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "Found" }, image] },
        { type: "tool_result", tool_use_id: "b", content: "Missing" },
        { type: "text", text: "Continue" },
      ] },
    ],
  }, { deployment });
  expect(request).toEqual({
    model: deployment, max_tokens: 120, stream: true, stream_options: { include_usage: true },
    tool_choice: "required", parallel_tool_calls: false,
    tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" }, description: undefined } }],
    messages: [
      { role: "system", content: "Instructions" },
      { role: "user", content: [{ type: "text", text: "Compare" }, imagePart] },
      { role: "assistant", content: "Checking", tool_calls: [functionCall("a", '{"n":1}'), functionCall("b", '{"n":2}')] },
      { role: "tool", tool_call_id: "a", content: "Found\n[Image from tool result a follows]" },
      { role: "tool", tool_call_id: "b", content: "Missing" },
      { role: "user", content: [imagePart, { type: "text", text: "Continue" }] },
    ],
  });
  expect(toChatRequest({ tools, tool_choice: { type: "tool", name: "lookup" } }, { deployment })).toMatchObject({
    tool_choice: { type: "function", function: { name: "lookup" } },
  });
  expect(toChatRequest({ tool_choice: { type: "none" }, stream: false }, { deployment })).toMatchObject({ tool_choice: "none" });
  expect(toChatRequest({ stream: false }, { deployment })).not.toHaveProperty("stream_options");
});

const usage = { prompt_tokens: 90, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 30 } };
const header = { id: "chat_1", model: deployment };
const sse = (body: object) => `data: ${JSON.stringify(body)}\n\n`;
const choice = (delta: object, finish_reason?: string) => sse({ ...header, choices: [{ index: 0, delta, finish_reason }] });
const payload = (frame: string) => JSON.parse(frame.split("\ndata: ")[1]);

test("Chat stream assembles split UTF-8, reasoning aliases, and indexed parallel calls before final usage", () => {
  const checked: string[] = [];
  const stream = new ChatStream({ onModel: model => { checked.push(model); } });
  expect(stream.push(sse({ id: "", model: "", choices: [], prompt_filter_results: [] }))).toEqual([]);
  const source = [
    choice({ reasoning_content: "計" }), choice({ reasoning: "算" }), choice({ content: "🔎" }),
    choice({ tool_calls: [{ index: 0, ...functionCall("a", '{"n":') }, { index: 1, ...functionCall("b", "") }] }),
    choice({ tool_calls: [{ index: 1, function: { arguments: '{"n":2}' } }, { index: 0, function: { arguments: "1}" } }] }),
    choice({}, "tool_calls"),
  ].join("");
  const frames: any[] = [];
  for (const byte of new TextEncoder().encode(source)) {
    for (const frame of stream.push(Uint8Array.of(byte))) {
      expect(checked).toEqual([deployment]);
      frames.push(payload(frame));
    }
  }
  expect(stream.usage).toBeUndefined();
  expect(frames.some(frame => frame.type === "message_stop")).toBeFalse();
  frames.push(...stream.push(sse({ ...header, choices: [], usage }) + "data: [DONE]\n\n").map(payload));
  expect(stream.finish()).toEqual([]);
  expect(stream.usage).toEqual(usage);
  expect(frames[0]).toMatchObject({ type: "message_start", message: { model: deployment, stop_reason: null } });
  expect(frames.filter(frame => frame.type === "content_block_start").map(frame => frame.content_block)).toEqual([
    { type: "thinking", thinking: "" }, { type: "text", text: "" },
    { type: "tool_use", id: "a", name: "lookup", input: {} }, { type: "tool_use", id: "b", name: "lookup", input: {} },
  ]);
  expect(frames.filter(frame => frame.type === "content_block_delta").map(({ index, delta }) => [index, delta])).toEqual([
    [0, { type: "thinking_delta", thinking: "計" }], [0, { type: "thinking_delta", thinking: "算" }],
    [0, { type: "signature_delta", signature: "tether-azure-reasoning-v1" }],
    [1, { type: "text_delta", text: "🔎" }],
    [2, { type: "input_json_delta", partial_json: '{"n":' }],
    [3, { type: "input_json_delta", partial_json: '{"n":2}' }],
    [2, { type: "input_json_delta", partial_json: "1}" }],
  ]);
  expect(frames.at(-2)).toEqual({
    type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null },
    usage: { input_tokens: 60, output_tokens: 7, cache_read_input_tokens: 30 },
  });
  expect(frames.at(-1)).toEqual({ type: "message_stop" });
});

test("Chat JSON and streams map finish reasons, including filter and length", () => {
  for (const [reason, expected] of [["stop", "end_turn"], ["tool_calls", "tool_use"], ["length", "max_tokens"], ["content_filter", "end_turn"]] as const) {
    const message = toChatMessage({ ...header, usage, choices: [{
      finish_reason: reason, message: { reasoning: "think", content: "text", tool_calls: [functionCall("a", '{"n":1}')] },
    }] });
    expect(message.stop_reason).toBe(expected);
    expect(message.content).toEqual([
      { type: "thinking", thinking: "think", signature: "tether-azure-reasoning-v1" }, { type: "text", text: "text" },
      { type: "tool_use", id: "a", name: "lookup", input: { n: 1 } },
    ]);
    expect(message.usage.cache_read_input_tokens).toBe(30);
    const stream = new ChatStream();
    stream.push(choice({ content: "text" }, reason));
    expect(stream.push("data: [DONE]\n\n").map(payload).at(-2).delta.stop_reason).toBe(expected);
  }
});

test("Chat rejects disallowed models and emits sanitized upstream errors", () => {
  const rejected = new ChatStream({ onModel: () => false });
  expect(rejected.push(choice({ content: "hidden" })).map(payload).map(frame => frame.type)).toEqual(["error"]);
  const failed = new ChatStream();
  expect(failed.push(sse({ error: { message: "secret" } })).map(payload)).toEqual([
    { type: "error", error: { type: "api_error", message: "Azure returned a streaming error." } },
  ]);
  expect(() => toChatMessage({ error: { message: "secret" } })).toThrow("Azure returned a chat completion error.");
});
