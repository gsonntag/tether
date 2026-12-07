// A local stand-in for an OpenAI-compatible Chat Completions endpoint (plain HTTP), for OpenCode's
// probes and acceptance runs: no key, no spend. It logs each request and answers from the last
// user message:
//   "TOOL:<name> <json args>"  → one call of that tool (e.g. TOOL:bash {"command":"echo hi","description":"x"}),
//                                then, once the tool's result comes back, "Done: <first 80 chars of it>."
//   "TOOL!:<name> <json args>" → the same call even when the request doesn't offer that tool (a model going astray)
//   "SLOW <ms>"                → the text streams slowly over that many ms (for cancel/steer probes)
//   "THINK"                    → a reasoning delta comes before the text
//   anything else              → "Fake reply <n>."
// Usage is reported (prompt 100, completion 5) so cost/context paths have numbers.
//   bun scripts/fake-chat.ts <log file> <port>
import { appendFileSync } from "node:fs";

const [log, port] = process.argv.slice(2);
let n = 0;

const textOf = (c: unknown): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("") : "");

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(port ?? 0),
  idleTimeout: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const body = await req.text();
    if (log) appendFileSync(log, `${JSON.stringify({ path: url.pathname, auth: req.headers.get("authorization") ? "set" : "none", ...(body.length > 200_000 ? { body: body.slice(0, 200_000), truncated: true } : { body }) })}\n`);
    if (url.pathname.endsWith("/models")) return Response.json({ object: "list", data: [{ id: "fake-model", object: "model" }] });
    if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
    let asked: any = {};
    try {
      asked = JSON.parse(body);
    } catch {}
    const msgs: any[] = asked.messages ?? [];
    const last = msgs.at(-1);
    const lastUser = [...msgs].reverse().find((m) => m.role === "user");
    const said = textOf(lastUser?.content);
    const id = `chatcmpl_${++n}`;
    const model = asked.model ?? "fake-model";
    const chunk = (delta: object, finish: string | null = null, usage?: object) => `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
    const usage = { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 };
    // Title generation (a small side request): a fixed title.
    const system = textOf(msgs.find((m) => m.role === "system")?.content);
    const parts: string[] = [];
    let delayMs = 0;
    if (/title generator|generate a title|short title/i.test(system)) {
      parts.push(chunk({ role: "assistant", content: "Fake title" }), chunk({}, "stop"), chunk({}, null, usage));
    } else if (last?.role === "tool") {
      parts.push(chunk({ role: "assistant", content: `Done: ${textOf(last.content).slice(0, 80)}.` }), chunk({}, "stop"), chunk({}, null, usage));
    } else {
      const tool = said.match(/TOOL(!?):(\w+)\s+(\{[\s\S]*\})/);
      const slow = said.match(/SLOW (\d+)/);
      if (tool && (tool[1] === "!" || asked.tools?.some((t: any) => t.function?.name === tool[2]))) {
        parts.push(chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${n}`, type: "function", function: { name: tool[2], arguments: "" } }] }));
        parts.push(chunk({ tool_calls: [{ index: 0, function: { arguments: tool[3] } }] }));
        parts.push(chunk({}, "tool_calls"), chunk({}, null, usage));
      } else {
        if (slow) delayMs = Number(slow[1]) / 10;
        parts.push(chunk({ role: "assistant", content: "" }));
        if (/THINK/.test(said)) parts.push(chunk({ reasoning_content: "Thinking it over." }));
        const words = `Fake reply ${n}.`.split(" ");
        for (let i = 0; i < (slow ? 10 : 1); i++) parts.push(chunk({ content: slow ? `${words.join(" ")} ` : words.join(" ") }));
        parts.push(chunk({}, "stop"), chunk({}, null, usage));
      }
    }
    if (asked.stream === false) {
      const text = parts.map((p) => JSON.parse(p.slice(6)).choices[0].delta.content ?? "").join("");
      return Response.json({ id, object: "chat.completion", model, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage });
    }
    const stream = new ReadableStream({
      async start(c) {
        for (const p of parts) {
          c.enqueue(new TextEncoder().encode(p));
          if (delayMs) await Bun.sleep(delayMs);
        }
        c.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
        c.close();
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  },
});
console.log("listening", server.port);
