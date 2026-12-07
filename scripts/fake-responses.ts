// A local stand-in for a Responses endpoint, HTTPS with a throwaway certificate, for e2e-move's
// sourceCarry: it logs what each request carried and answers with a fixed text. The runner beside it
// needs NODE_TLS_REJECT_UNAUTHORIZED=0. A request's `fake` field replaces fields of the final response
// (e2e-cost's fixtures); the default usage is the reference's, with the model it was asked for. A model
// starting "missing-" is a deployment Azure doesn't have: 404 DeploymentNotFound. A model (Azure: a
// deployment name) with "-in<n>", "-ca<n>", "-wr<n>", "-out<n>" or "-tier<name>" in it reports those input,
// cached, cache-write and output tokens and that service tier (e2e-keys' Azure prices). A model with
// "spoofed" in it answers as `claude-sonnet-4-5-20250929` (the Anthropic block's last layer).
// A Responses request with a content part its role can't hold is refused as Azure does (400
// invalid_value). `/chat/completions` answers too (Azure's Chat Completions deployments), streamed or not, and a model
// with "-think" in it reasons first (`reasoning_content`) and, as DeepSeek's thinking mode, refuses a
// tool-calling assistant turn of the current tool loop sent back without it. On either API, a user message containing
// FAKE_TOOL is answered with a call to the request's Bash tool (`echo fake-tool-ran`), and a tool's
// result with "Tool said: <its output>".
//   bun scripts/fake-responses.ts <log file> <port> <cert.pem> <key.pem>
import { appendFileSync, readFileSync } from "node:fs";

const [log, port, cert, key] = process.argv.slice(2);
let n = 0;
Bun.serve({
  hostname: "127.0.0.1",
  port: Number(port),
  tls: { cert: readFileSync(cert!, "utf8"), key: readFileSync(key!, "utf8") },
  async fetch(req) {
    const url = new URL(req.url);
    const body = await req.text();
    appendFileSync(log!, `${JSON.stringify({ path: url.pathname, body })}\n`);
    if (url.pathname.endsWith("/chat/completions")) return chat(body);
    if (!url.pathname.endsWith("/responses")) return Response.json({ data: [], models: [] });
    const id = `resp_${++n}`;
    const item = { type: "message", id: `msg_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: `Fake reply ${n}.`, annotations: [] }] };
    let asked: any = {};
    try { asked = JSON.parse(body); } catch {}
    // An Azure deployment that isn't there (e2e-keys' Test).
    if (typeof asked.model === "string" && asked.model.startsWith("missing-")) return Response.json({ error: { code: "DeploymentNotFound", message: "The API deployment for this resource does not exist." } }, { status: 404 });
    const event = (o: { type: string }) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
    const name = typeof asked.model === "string" ? asked.model : "";
    const part = (tag: string) => { const m = name.match(new RegExp(`(?:^|-)${tag}(\\d+)(?=-|$)`)); return m ? Number(m[1]) : undefined; };
    const tokens = { input: part("in") ?? 10, cached: part("ca") ?? 0, writes: part("wr") ?? 0, output: part("out") ?? 2 };
    const tier = name.match(/(?:^|-)tier([a-z]+)(?=-|$)/)?.[1];
    const usage = { input_tokens: tokens.input, output_tokens: tokens.output, total_tokens: tokens.input + tokens.output, input_tokens_details: { cached_tokens: tokens.cached, cache_write_tokens: tokens.writes }, output_tokens_details: { reasoning_tokens: 0 } };
    if (tier) asked.fake = { service_tier: tier, ...asked.fake };
    // As the Responses API: an assistant message holds only output text and refusals; user,
    // system and developer messages only input parts.
    for (const [n, item] of (Array.isArray(asked.input) ? asked.input : []).entries()) {
      if (!item?.role || !Array.isArray(item.content)) continue;
      const allowed = item.role === "assistant" ? ["output_text", "refusal"] : ["input_text", "input_image", "input_file"];
      const bad = item.content.findIndex((part: any) => !allowed.includes(part?.type));
      if (bad >= 0) return Response.json({ error: { message: `Invalid value: '${item.content[bad]?.type}'. Supported values are: ${allowed.map((a) => `'${a}'`).join(", ")}.`, type: "invalid_request_error", param: `input[${n}].content[${bad}]`, code: "invalid_value" } }, { status: 400 });
    }
    const model = answeredAs(name);
    const input = Array.isArray(asked.input) ? asked.input : [];
    const last = input.at(-1);
    const bash = (asked.tools ?? []).find((t: any) => t?.name === "Bash");
    const call = bash && asksForTool(input, (i) => ["user", "system", "developer"].includes(i?.role))
      ? { type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: "Bash", arguments: JSON.stringify({ command: "echo fake-tool-ran", description: "Echo" }), status: "completed" } : undefined;
    if (last?.type === "function_call_output") item.content[0]!.text = `Tool said: ${String(last.output).trim()}`;
    const out: any = call ?? item;
    // Not streamed (Settings' Test): the final response as JSON.
    if (asked.stream === false) return Response.json({ id, status: "completed", model, output: [out], usage, ...asked.fake });
    const text = item.content[0]!.text;
    const deltas = call
      ? [event({ type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "", status: "in_progress" } } as any),
        ...[call.arguments.slice(0, 9), call.arguments.slice(9)].map((delta) => event({ type: "response.function_call_arguments.delta", output_index: 0, item_id: call.id, delta } as any)),
        event({ type: "response.function_call_arguments.done", output_index: 0, item_id: call.id, arguments: call.arguments } as any)]
      : [event({ type: "response.output_item.added", output_index: 0, item: { ...item, content: [], status: "in_progress" } } as any),
        event({ type: "response.content_part.added", output_index: 0, item_id: item.id, content_index: 0, part: { type: "output_text", text: "" } } as any),
        ...[text.slice(0, 5), text.slice(5)].map((delta) => event({ type: "response.output_text.delta", output_index: 0, item_id: item.id, content_index: 0, delta } as any)),
        event({ type: "response.output_text.done", output_index: 0, item_id: item.id, content_index: 0, text } as any)];
    return new Response(event({ type: "response.created", response: { id, model, status: "in_progress" } } as any) + deltas.join("") + event({ type: "response.output_item.done", output_index: 0, item: out } as any) + event({ type: "response.completed", response: { id, status: "completed", model, output: [out], usage, ...asked.fake } } as any), { headers: { "content-type": "text/event-stream" } });
  },
});

/** Whether the user's latest messages (Claude Code adds its own after the prompt) ask for the tool. */
function asksForTool(items: any[], isUser: (item: any) => boolean) {
  let at = items.length;
  while (at > 0 && isUser(items[at - 1])) at--;
  return at < items.length && items.slice(at).some((item) => JSON.stringify(item.content ?? "").includes("FAKE_TOOL"));
}

/** The model the answer names: the one asked for, unless it's spoofed to be Anthropic's. */
function answeredAs(name: string) { return name.includes("spoofed") ? "claude-sonnet-4-5-20250929" : name; }

function chat(body: string) {
  const id = `chatcmpl_${++n}`;
  let asked: any = {};
  try { asked = JSON.parse(body); } catch {}
  const name = typeof asked.model === "string" ? asked.model : "";
  if (name.startsWith("missing-")) return Response.json({ error: { code: "DeploymentNotFound", message: "The API deployment for this resource does not exist." } }, { status: 404 });
  const model = answeredAs(name);
  const messages = Array.isArray(asked.messages) ? asked.messages : [];
  // As DeepSeek's thinking mode: a tool-calling assistant turn must carry its reasoning back.
  const turnStart = messages.findLastIndex((m: any) => m?.role === "user");
  if (name.includes("-think") && messages.slice(turnStart + 1).some((m: any) => m?.role === "assistant" && m.tool_calls?.length && !m.reasoning_content)) {
    return Response.json({ error: { code: "invalid_request_error", message: "Missing `reasoning_content` field in the assistant message." } }, { status: 400 });
  }
  const last = messages.at(-1);
  const bash = (asked.tools ?? []).find((t: any) => t?.function?.name === "Bash");
  const call = bash && asksForTool(messages, (m) => ["user", "system", "developer"].includes(m?.role))
    ? { id: `call_${n}`, type: "function", function: { name: "Bash", arguments: JSON.stringify({ command: "echo fake-tool-ran", description: "Echo" }) } } : undefined;
  const text = last?.role === "tool" ? `Tool said: ${String(typeof last.content === "string" ? last.content : JSON.stringify(last.content)).trim()}` : `Fake reply ${n}.`;
  const reasoning = name.includes("-think") ? "Thinking about it." : undefined;
  const usage = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: { cached_tokens: 0 } };
  const finish = call ? "tool_calls" : "stop";
  if (!asked.stream) {
    return Response.json({ id, object: "chat.completion", created: 1, model, usage,
      choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", content: call ? null : text, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(call ? { tool_calls: [call] } : {}) } }] });
  }
  const chunk = (delta: object, finish_reason: string | null = null, extra: object = {}) => `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason }], ...extra })}\n\n`;
  // As Azure opens a Chat stream: an empty model, no choices, its prompt filter results.
  const opening = `data: ${JSON.stringify({ id: "", object: "", created: 0, model: "", choices: [], prompt_filter_results: [{ prompt_index: 0, content_filter_results: {} }] })}\n\n`;
  const parts = [opening, chunk({ role: "assistant", content: "" })];
  if (reasoning) parts.push(chunk({ reasoning_content: reasoning.slice(0, 8) }), chunk({ reasoning_content: reasoning.slice(8) }));
  if (call) {
    const args = call.function.arguments;
    parts.push(chunk({ tool_calls: [{ index: 0, id: call.id, type: "function", function: { name: "Bash", arguments: "" } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(0, 9) } }] }), chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(9) } }] }));
  } else parts.push(chunk({ content: text.slice(0, 5) }), chunk({ content: text.slice(5) }));
  parts.push(chunk({}, finish));
  if (asked.stream_options?.include_usage) parts.push(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model, choices: [], usage })}\n\n`);
  parts.push("data: [DONE]\n\n");
  return new Response(parts.join(""), { headers: { "content-type": "text/event-stream" } });
}
console.log("listening", port);
