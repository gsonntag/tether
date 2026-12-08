import { expect, test } from "bun:test";
import { AZURE_ANTHROPIC_ANSWER } from "../../../shared/azurePolicy";
import { AZURE_MODEL_UNKNOWN, answerModel, anthropicGuardStream } from "./guard";

const sse = (o: object) => `data: ${JSON.stringify(o)}\n\n`;
async function run(chunks: string[]) {
  const blocked: string[] = [];
  const stream = new ReadableStream<Uint8Array>({ start(c) { for (const x of chunks) c.enqueue(new TextEncoder().encode(x)); c.close(); } })
    .pipeThrough(anthropicGuardStream((reason) => new TextEncoder().encode(`REFUSED ${reason}\n`), (r) => blocked.push(r)));
  return { text: await new Response(stream).text(), blocked };
}

test("the model is read from Responses events, Chat chunks and whole answers", () => {
  expect(answerModel({ type: "response.created", response: { model: "gpt-6" } })).toBe("gpt-6");
  expect(answerModel({ object: "chat.completion.chunk", model: "DeepSeek-V4" })).toBe("DeepSeek-V4");
  expect(answerModel({ type: "message_start", message: { model: "m" } })).toBe("m");
  expect(answerModel({})).toBeUndefined();
  expect(answerModel({ model: 7 })).toBeNull();
});

test("an answer naming a non-Anthropic model passes unchanged, split anywhere", async () => {
  const body = sse({ type: "response.created", response: { model: "gpt-6-luna" } }) + sse({ type: "response.output_text.delta", delta: "hi" }) + "data: [DONE]\n\n";
  for (const at of [1, 7, 40, body.length - 3]) {
    const r = await run([body.slice(0, at), body.slice(at)]);
    expect(r).toEqual({ text: body, blocked: [] });
  }
});

test("an Anthropic model ends the stream before any of its text, wherever it shows up", async () => {
  const first = await run([sse({ type: "response.created", response: { model: "claude-sonnet-4-5" } }), sse({ type: "response.output_text.delta", delta: "secret answer" })]);
  expect(first.text).toBe(`REFUSED ${AZURE_ANTHROPIC_ANSWER}\n`);
  expect(first.blocked).toEqual([AZURE_ANTHROPIC_ANSWER]);
  // Held until a record names the model: text before it never escapes.
  const late = await run([sse({ choices: [{ delta: { content: "early" } }] }), sse({ model: "anthropic.claude-opus", choices: [] })]);
  expect(late.text).not.toContain("early");
  expect(late.blocked).toHaveLength(1);
  // A later record switching models is caught too.
  const later = await run([sse({ model: "DeepSeek-V4", choices: [{ delta: { content: "ok" } }] }), sse({ model: "claude-3-haiku", choices: [{ delta: { content: "leak" } }] })]);
  expect(later.text).toContain("ok");
  expect(later.text).not.toContain("leak");
  expect(later.text).toEndWith(`REFUSED ${AZURE_ANTHROPIC_ANSWER}\n`);
});

test("fail closed: no model by the end, a malformed model, or no model within 4 MiB is refused, nothing released", async () => {
  const body = sse({ type: "response.output_text.delta", delta: "unverified" }) + "event: x\ndata: not json\n\n";
  const none = await run([body]);
  expect(none.text).toBe(`REFUSED ${AZURE_MODEL_UNKNOWN}\n`);
  const malformed = await run([sse({ type: "response.created", response: { model: 42 } }), sse({ delta: "x" })]);
  expect(malformed.text).toBe(`REFUSED ${AZURE_MODEL_UNKNOWN}\n`);
  // Azure's opening chunk (empty model, no choices) is no model yet: with nothing after it, still refused.
  const empty = await run([sse({ id: "", model: "", choices: [], prompt_filter_results: [{ prompt_index: 0 }] })]);
  expect(empty.text).toBe(`REFUSED ${AZURE_MODEL_UNKNOWN}\n`);
  // An empty model on a chunk with content is malformed.
  expect((await run([sse({ model: "", choices: [{ delta: { content: "x" } }] })])).text).toBe(`REFUSED ${AZURE_MODEL_UNKNOWN}\n`);
  const big = await run([sse({ delta: "y".repeat(4.5 * 1024 * 1024) })]);
  expect(big.text).toBe(`REFUSED ${AZURE_MODEL_UNKNOWN}\n`);
});

test("a record split across chunks is never passed on in part: a later Claude record leaks nothing", async () => {
  const first = sse({ type: "response.created", response: { model: "gpt-6" } });
  const later = sse({ type: "response.output_text.delta", response: { model: "claude-opus-4-5" }, delta: "LEAKED" });
  const cut = later.indexOf("LEAKED") + 3;
  const r = await run([first + later.slice(0, cut), later.slice(cut)]);
  expect(r.text).toBe(first + `REFUSED ${AZURE_ANTHROPIC_ANSWER}\n`);
});

test("Azure's Chat opening chunk (empty model, prompt filter results) waits for the real model; a big record after it passes", async () => {
  const opening = sse({ id: "", object: "", created: 0, model: "", choices: [], prompt_filter_results: [{ prompt_index: 0, content_filter_results: {} }] });
  const body = opening + sse({ model: "DeepSeek-V4", choices: [{ delta: { content: "hi" } }] }) + sse({ model: "DeepSeek-V4", choices: [{ delta: { content: "z".repeat(5 * 1024 * 1024) } }] }) + "data: [DONE]\n\n";
  const r = await run([body.slice(0, 100), body.slice(100)]);
  expect(r.blocked).toEqual([]);
  expect(r.text).toBe(body);
});

test("Azure's asynchronous filter records (model empty, only filter results) pass mid-stream; an empty-model record with content doesn't", async () => {
  const { anthropicGuardStream, contentFree } = await import("./guard");
  const filter = { choices: [{ index: 0, finish_reason: null, content_filter_results: {}, content_filter_offsets: { check_offset: 0 } }], id: "", model: "" };
  expect(contentFree(filter)).toBe(true);
  expect(contentFree({ choices: [{ delta: { role: "assistant" } }], model: "" })).toBe(true);
  expect(contentFree({ choices: [{ delta: { content: "x" } }], model: "" })).toBe(false);
  expect(contentFree({ choices: [], usage: { prompt_tokens: 1 }, model: "" })).toBe(false);
  const enc = new TextEncoder();
  const run = async (records: object[]) => {
    const body = new ReadableStream({ start(c) { for (const r of records) c.enqueue(enc.encode(`data: ${JSON.stringify(r)}\n\n`)); c.close(); } });
    return new Response(body.pipeThrough(anthropicGuardStream((r) => enc.encode(`REFUSED ${r}\n`)))).text();
  };
  const ok = await run([{ choices: [], model: "", prompt_filter_results: [] }, { model: "gpt-x", choices: [{ delta: { content: "a" } }] }, filter, { model: "gpt-x", choices: [{ delta: { content: "b" } }] }]);
  expect(ok).not.toContain("REFUSED");
  expect(ok).toContain('"b"');
  const bad = await run([{ model: "gpt-x", choices: [{ delta: { content: "a" } }] }, { model: "", choices: [{ delta: { content: "hidden" } }] }]);
  expect(bad).toContain("REFUSED");
  expect(bad).not.toContain("hidden");
});
