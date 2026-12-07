import { expect, test } from "bun:test";
import { AZURE_ANTHROPIC_ANSWER } from "../../../shared/azurePolicy";
import { answerModel, anthropicGuardStream } from "./guard";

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

test("a stream naming no model passes whole at its end", async () => {
  const body = sse({ type: "ping" }) + "event: x\ndata: not json\n\n";
  expect(await run([body])).toEqual({ text: body, blocked: [] });
});
