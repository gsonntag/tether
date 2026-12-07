import { expect, test } from "bun:test";
import { ResponsesStream, toResponsesMessage, toResponsesRequest } from "./toResponses";

const deployment = "azure-gpt";
const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } };
const tools = [
  { name: "lookup", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } },
  { name: "web_search", type: "web_search_20250305" },
];

test("Responses request pins model and translates signed history, tools, and mixed tool results", () => {
  const request = toResponsesRequest({
    model: "claude", system: [{ type: "text", text: "Follow instructions", cache_control: {} }],
    max_tokens: 100, stream: true, thinking: { type: "enabled", budget_tokens: 5000 },
    tools, tool_choice: { type: "tool", name: "lookup", disable_parallel_tool_use: true },
    messages: [
      { role: "user", content: "Look up two items" },
      { role: "assistant", content: [
        { type: "thinking", thinking: "previous", signature: "private" },
        { type: "redacted_thinking", data: "private" },
        { type: "text", text: "Checking", citations: [{}] },
        { type: "tool_use", id: "call_a", name: "lookup", input: { n: 1 } },
        { type: "tool_use", id: "call_b", name: "lookup", input: { n: 2 } },
      ] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "call_a", content: [{ type: "text", text: "Found" }, image] },
        { type: "tool_result", tool_use_id: "call_b", content: "Missing" },
        image,
      ] },
    ],
  }, { deployment });
  const inputImage = { type: "input_image", detail: "auto", image_url: "data:image/png;base64,AAAA" };
  expect(request).toEqual({
    model: deployment, store: false, instructions: "Follow instructions", max_output_tokens: 100, stream: true,
    reasoning: { effort: "medium", summary: "auto" }, parallel_tool_calls: false,
    tools: [{ type: "function", name: "lookup", parameters: { type: "object" }, description: undefined }],
    tool_choice: { type: "function", name: "lookup" },
    input: [
      { role: "user", content: [{ type: "input_text", text: "Look up two items" }] },
      { role: "assistant", content: [{ type: "output_text", text: "Checking" }] },
      { type: "function_call", call_id: "call_a", name: "lookup", arguments: '{"n":1}' },
      { type: "function_call", call_id: "call_b", name: "lookup", arguments: '{"n":2}' },
      { type: "function_call_output", call_id: "call_a", output: [{ type: "input_text", text: "Found" }, inputImage] },
      { type: "function_call_output", call_id: "call_b", output: "Missing" },
      { role: "user", content: [inputImage] },
    ],
  });
  for (const [type, expected] of [["any", "required"], ["none", "none"], ["auto", "auto"]]) {
    expect(toResponsesRequest({ tools, tool_choice: { type } }, { deployment }).tool_choice).toBe(expected);
  }
  expect(toResponsesRequest({ tools, tool_choice: { type: "tool", name: "web_search" } }, { deployment }).tool_choice).toBeUndefined();
});

const usage = { input_tokens: 80, output_tokens: 6, input_tokens_details: { cached_tokens: 20 } };
const response = { id: "resp_1", model: deployment };
const call = (id: string) => ({ type: "function_call", call_id: id, name: "lookup" });
const sse = (type: string, fields: object = {}) => `event: ${type}\r\ndata: ${JSON.stringify({ type, ...fields })}\r\n\r\n`;
const payload = (frame: string) => JSON.parse(frame.split("\ndata: ")[1]);

test("Responses SSE preserves UTF-8 and indexed tool arguments with the model checked first", () => {
  const checked: string[] = [];
  const stream = new ResponsesStream({ onModel: model => { checked.push(model); } });
  const source = [
    sse("response.created", { response }),
    sse("response.reasoning_summary_text.delta", { output_index: 0, delta: "考える" }),
    sse("response.reasoning_summary_text.done", { output_index: 0 }),
    sse("response.output_text.delta", { output_index: 1, delta: "Checking 🔎" }),
    sse("response.output_text.done", { output_index: 1 }),
    sse("response.output_item.added", { output_index: 2, item: call("a") }),
    sse("response.output_item.added", { output_index: 3, item: call("b") }),
    sse("response.function_call_arguments.delta", { output_index: 2, delta: '{"n":' }),
    sse("response.function_call_arguments.delta", { output_index: 3, delta: '{"n":2}' }),
    sse("response.function_call_arguments.delta", { output_index: 2, delta: "1}" }),
    sse("response.completed", { response: { ...response, usage } }),
  ].join("");
  const frames: any[] = [];
  for (const byte of new TextEncoder().encode(source)) {
    for (const frame of stream.push(Uint8Array.of(byte))) {
      expect(checked).toEqual([deployment]);
      frames.push(payload(frame));
    }
  }
  expect(stream.finish()).toEqual([]);
  expect(frames.filter(frame => frame.type === "content_block_delta").map(({ index, delta }) => [index, delta])).toEqual([
    [0, { type: "thinking_delta", thinking: "考える" }],
    [0, { type: "signature_delta", signature: "tether-azure-reasoning-v1" }],
    [1, { type: "text_delta", text: "Checking 🔎" }],
    [2, { type: "input_json_delta", partial_json: '{"n":' }],
    [3, { type: "input_json_delta", partial_json: '{"n":2}' }],
    [2, { type: "input_json_delta", partial_json: "1}" }],
  ]);
  expect(frames.filter(frame => frame.type === "content_block_stop").map(frame => frame.index)).toEqual([0, 1, 2, 3]);
  expect(frames[0].type).toBe("message_start");
  expect(frames.at(-2)).toEqual({
    type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null },
    usage: { input_tokens: 60, output_tokens: 6, cache_read_input_tokens: 20 },
  });
  expect(frames.at(-1)).toEqual({ type: "message_stop" });
  expect(stream.usage).toEqual(usage);
});

test("Responses JSON converts reasoning, refusal, tools, and incomplete output", () => {
  const message = toResponsesMessage({ ...response, usage, incomplete_details: { reason: "max_output_tokens" }, output: [
    { type: "reasoning", summary: [{ type: "summary_text", text: "Check" }] },
    { type: "message", content: [{ type: "output_text", text: "Done" }, { type: "refusal", refusal: "Declined" }] },
    { ...call("a"), arguments: '{"n":1}' },
  ] });
  expect(message.content).toEqual([
    { type: "thinking", thinking: "Check", signature: "tether-azure-reasoning-v1" }, { type: "text", text: "Done" },
    { type: "text", text: "Declined" }, { type: "tool_use", id: "a", name: "lookup", input: { n: 1 } },
  ]);
  expect(message.stop_reason).toBe("max_tokens");
  expect(message.usage.input_tokens).toBe(60);
  expect(() => toResponsesMessage({ error: { message: "secret" } })).toThrow("Azure returned a response error.");
});

test("Responses failures, rejection, and truncation emit terminal error frames", () => {
  const denied = new ResponsesStream({ onModel: () => false });
  expect(denied.push(sse("response.created", { response }) + sse("response.output_text.delta", { delta: "hidden" })).map(payload)
    .map(frame => frame.type)).toEqual(["error"]);
  const failed = new ResponsesStream();
  expect(failed.push(sse("response.failed", { response: { ...response, error: { message: "secret" }, usage } })).join("")).not.toContain("secret");
  expect(failed.usage).toEqual(usage);
  const truncated = new ResponsesStream();
  truncated.push(sse("response.created", { response }));
  expect(truncated.finish().map(payload).map(frame => frame.type)).toEqual(["error"]);
});
