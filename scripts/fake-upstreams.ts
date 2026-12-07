// Local stand-ins for the providers Tether's OpenCode gateways talk to (plain HTTP), for
// opencode-keys-accept.ts: OpenAI and Azure Responses (`…/responses`), Azure Chat Completions
// (`…/chat/completions`), Anthropic Messages (`…/v1/messages`). No key is checked; each request is
// logged with the auth it carried, so a test can see the real key reached the upstream and only it.
// The answer follows the last user text, as scripts/fake-chat.ts:
//   "TOOL:<name> <json>"  → one call of that tool, then "Done: <result>." once its result comes back
//   anything else        → "Fake <api> reply <n>."
// A model whose name has "spoof" in it answers as "claude-sonnet-4-6" (an Azure deployment
// running an Anthropic model, for the block).
// With a certificate and key it serves HTTPS (Azure endpoints must be https; the runner beside it
// needs NODE_TLS_REJECT_UNAUTHORIZED=0).
//   bun scripts/fake-upstreams.ts <log file> <port> [<cert.pem> <key.pem>]
import { appendFileSync, readFileSync } from "node:fs";

const [log, port, cert, key] = process.argv.slice(2);
let n = 0;
const enc = new TextEncoder();
const sse = (events: string[]) => new Response(new ReadableStream({ start(c) { for (const e of events) c.enqueue(enc.encode(e)); c.close(); } }), { headers: { "content-type": "text/event-stream" } });
const textOf = (c: any): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p: any) => (typeof p?.text === "string" ? p.text : typeof p?.content === "string" ? p.content : "")).join("") : "");

function decide(lastUser: string, toolResult: string | undefined, tools: string[]) {
  if (toolResult !== undefined) return { text: `Done: ${toolResult.slice(0, 60)}.` };
  const m = lastUser.match(/TOOL:(\w+)\s+(\{[\s\S]*\})/);
  if (m && tools.includes(m[1]!)) return { tool: { name: m[1]!, args: m[2]! } };
  return undefined;
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(port ?? 0),
  idleTimeout: 0,
  ...(cert && key ? { tls: { cert: readFileSync(cert, "utf8"), key: readFileSync(key, "utf8") } } : {}),
  async fetch(req) {
    const url = new URL(req.url);
    const body = await req.text();
    const auth = req.headers.get("api-key") ?? req.headers.get("x-api-key") ?? req.headers.get("authorization") ?? "";
    let asked: any = {};
    try {
      asked = JSON.parse(body);
    } catch {}
    if (log) appendFileSync(log, `${JSON.stringify({ path: url.pathname, auth, model: asked.model, body })}\n`);
    const id = ++n;
    const answeredModel = String(asked.model ?? "").includes("spoof") ? "claude-sonnet-4-6" : asked.model;
    if (url.pathname.endsWith("/responses")) {
      const input: any[] = Array.isArray(asked.input) ? asked.input : [];
      const lastUser = textOf([...input].reverse().find((i) => i.role === "user")?.content);
      const last = input.at(-1);
      const tools = (asked.tools ?? []).map((t: any) => t.name);
      const d = decide(lastUser, last?.type === "function_call_output" ? String(last.output) : undefined, tools) ?? { text: `Fake responses reply ${id}.` };
      const usage = { input_tokens: 100, output_tokens: 5, total_tokens: 105, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
      const ev = (o: any) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
      const rid = `resp_${id}`;
      const item = d.tool
        ? { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name: d.tool.name, arguments: d.tool.args, status: "completed" }
        : { type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: d.text, annotations: [] }] };
      const done = { id: rid, object: "response", status: "completed", model: answeredModel, output: [item], usage };
      if (asked.stream === false) return Response.json(done);
      const events = [ev({ type: "response.created", response: { id: rid, object: "response", status: "in_progress", model: answeredModel, output: [] } })];
      if (d.tool) {
        events.push(ev({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } }));
        events.push(ev({ type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: d.tool.args }));
        events.push(ev({ type: "response.function_call_arguments.done", output_index: 0, item_id: item.id, arguments: d.tool.args }));
      } else {
        events.push(ev({ type: "response.output_item.added", output_index: 0, item: { ...item, content: [], status: "in_progress" } }));
        events.push(ev({ type: "response.content_part.added", output_index: 0, item_id: item.id, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }));
        events.push(ev({ type: "response.output_text.delta", output_index: 0, item_id: item.id, content_index: 0, delta: d.text }));
        events.push(ev({ type: "response.output_text.done", output_index: 0, item_id: item.id, content_index: 0, text: d.text }));
      }
      events.push(ev({ type: "response.output_item.done", output_index: 0, item }));
      events.push(ev({ type: "response.completed", response: done }));
      return sse(events);
    }
    if (url.pathname.endsWith("/chat/completions")) {
      const msgs: any[] = asked.messages ?? [];
      const last = msgs.at(-1);
      const lastUser = textOf([...msgs].reverse().find((m) => m.role === "user")?.content);
      const tools = (asked.tools ?? []).map((t: any) => t.function?.name);
      const d = decide(lastUser, last?.role === "tool" ? textOf(last.content) : undefined, tools) ?? { text: `Fake chat reply ${id}.` };
      const chunk = (delta: object, finish: string | null = null, usage?: object) => `data: ${JSON.stringify({ id: `chat_${id}`, object: "chat.completion.chunk", model: answeredModel, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
      const usage = { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 };
      if (asked.stream === false) return Response.json({ id: `chat_${id}`, object: "chat.completion", model: answeredModel, choices: [{ index: 0, message: { role: "assistant", content: d.text ?? "" }, finish_reason: "stop" }], usage });
      const parts = d.tool
        ? [chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${id}`, type: "function", function: { name: d.tool.name, arguments: d.tool.args } }] }), chunk({}, "tool_calls")]
        : [chunk({ role: "assistant", content: d.text }), chunk({}, "stop")];
      // As Azure's do: an opening record with no model and its prompt filter results, and (its
      // asynchronous filter) a record with only filter results mid-stream, model empty again.
      const opening = `data: ${JSON.stringify({ choices: [], created: 0, id: "", model: "", object: "", prompt_filter_results: [{ prompt_index: 0, content_filter_results: { hate: { filtered: false, severity: "safe" } } }] })}\n\n`;
      const filter = `data: ${JSON.stringify({ choices: [{ index: 0, finish_reason: null, content_filter_results: { hate: { filtered: false, severity: "safe" } }, content_filter_offsets: { check_offset: 0, start_offset: 0, end_offset: 10 } }], created: 0, id: "", model: "", object: "" })}\n\n`;
      return sse([opening, parts[0]!, filter, ...parts.slice(1), `data: ${JSON.stringify({ id: `chat_${id}`, object: "chat.completion.chunk", model: answeredModel, choices: [], usage })}\n\n`, "data: [DONE]\n\n"]);
    }
    if (url.pathname.endsWith("/messages")) {
      const msgs: any[] = asked.messages ?? [];
      const last = msgs.at(-1);
      const result = Array.isArray(last?.content) ? last.content.find((c: any) => c.type === "tool_result") : undefined;
      const lastUser = textOf([...msgs].reverse().find((m) => m.role === "user" && !(Array.isArray(m.content) && m.content.some((c: any) => c.type === "tool_result")))?.content);
      const tools = (asked.tools ?? []).map((t: any) => t.name);
      const d = decide(lastUser, result ? textOf(result.content) : undefined, tools) ?? { text: `Fake messages reply ${id}.` };
      const ev = (o: any) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
      const events = [ev({ type: "message_start", message: { id: `msg_${id}`, type: "message", role: "assistant", model: asked.model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })];
      if (d.tool) {
        events.push(ev({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${id}`, name: d.tool.name, input: {} } }));
        events.push(ev({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: d.tool.args } }));
      } else {
        events.push(ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
        events.push(ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: d.text } }));
      }
      events.push(ev({ type: "content_block_stop", index: 0 }));
      events.push(ev({ type: "message_delta", delta: { stop_reason: d.tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }));
      events.push(ev({ type: "message_stop" }));
      if (asked.stream === false) return Response.json({ id: `msg_${id}`, type: "message", role: "assistant", model: asked.model, content: [{ type: "text", text: d.text ?? "" }], stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 5 } });
      return sse(events);
    }
    if (url.pathname.endsWith("/models")) return Response.json({ object: "list", data: [] });
    return new Response("not found", { status: 404 });
  },
});
console.log("listening", server.port);
