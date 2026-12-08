import { afterAll, expect, test } from "bun:test";
import { AZURE_ANTHROPIC_ANSWER, AZURE_ANTHROPIC_BLOCKED } from "../../../shared/azurePolicy";
import type { SessionCost } from "../../../shared/costs";
import type { CredentialSnapshot } from "../credentials";
import { azureAnthropicGateway, claudeAzureLease, countTokens, isGatewayCapability } from "./gateway";

const key = `fake-azure-${crypto.randomUUID()}`;
const seen: { path: string; apiKey: string | null; auth: string | null; body: any }[] = [];
let answer: (body: any, path: string) => Response = () => new Response("", { status: 500 });
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const body = await req.json().catch(() => null);
  const path = new URL(req.url).pathname;
  seen.push({ path, apiKey: req.headers.get("api-key"), auth: req.headers.get("authorization"), body });
  return answer(body, path);
} });
afterAll(() => upstream.stop(true));
const endpoint = `http://127.0.0.1:${upstream.port}/openai/v1`;
const credential = (o: Partial<CredentialSnapshot> = {}): CredentialSnapshot => ({ source: "azure", revision: "r", key, endpoint, deployment: "ds", api: "chat", blockAnthropic: true, pricing: { model: "DeepSeek-V4", type: "global", rates: { input: 1, cached: 0.1, output: 2 } }, ...o });
const sse = (events: object[], done = true) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : ""), { headers: { "content-type": "text/event-stream" } });
const chunk = (delta: object, finish: string | null = null, model = "DeepSeek-V4") => ({ id: "c1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish }] });
const usage = { id: "c1", object: "chat.completion.chunk", model: "DeepSeek-V4", choices: [], usage: { prompt_tokens: 1000, completion_tokens: 500, prompt_tokens_details: { cached_tokens: 0 } } };
const messages = (o: object = {}) => new Request("http://gw/v1/messages?beta=true", { method: "POST", body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }], ...o }) });
const frames = (text: string) => text.split("\n\n").filter(Boolean).map((f) => JSON.parse(f.split("\n").find((l) => l.startsWith("data:"))!.slice(5)));

test("a streamed Chat answer becomes Anthropic events; the model is pinned to the deployment; the key only in api-key; priced", async () => {
  seen.length = 0;
  const costs: SessionCost[] = [];
  answer = () => sse([chunk({ role: "assistant", content: "" }), chunk({ content: "Hel" }), chunk({ content: "lo" }), chunk({}, "stop"), usage]);
  const gw = azureAnthropicGateway(credential(), (_id, cost) => costs.push(cost));
  const res = await gw.handle(messages());
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const out = frames(await res.text());
  expect(out[0]).toMatchObject({ type: "message_start" });
  expect(out.filter((f) => f.type === "content_block_delta").map((f) => f.delta.text).join("")).toBe("Hello");
  expect(out.at(-1)).toMatchObject({ type: "message_stop" });
  expect(seen[0]).toMatchObject({ path: "/openai/v1/chat/completions", apiKey: key, auth: null });
  expect(seen[0]!.body).toMatchObject({ model: "ds", stream: true, stream_options: { include_usage: true } });
  expect(costs.at(-1)).toMatchObject({ usd: (1000 * 1 + 500 * 2) / 1e6, complete: true });
});

test("a Responses deployment goes to /responses, not stored", async () => {
  seen.length = 0;
  answer = () => sse([{ type: "response.created", response: { id: "r1", model: "gpt-6-luna" } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "OK" },
    { type: "response.completed", response: { id: "r1", model: "gpt-6-luna", usage: { input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 0 } } } }], false);
  const res = await azureAnthropicGateway(credential({ api: "responses", deployment: "luna" })).handle(messages());
  const out = frames(await res.text());
  expect(out.find((f) => f.type === "content_block_delta")?.delta.text).toBe("OK");
  expect(seen[0]).toMatchObject({ path: "/openai/v1/responses" });
  expect(seen[0]!.body).toMatchObject({ model: "luna", store: false });
});

test("Anthropic models: a blocked deployment is refused before Azure; a spoofed answer ends before any text; off lets it through", async () => {
  seen.length = 0;
  expect((await azureAnthropicGateway(credential({ deployment: "claude-sonnet" })).handle(messages())).status).toBe(403);
  expect(seen).toHaveLength(0);
  answer = () => sse([chunk({ role: "assistant", content: "" }, null, "claude-sonnet-4-5-20250929"), chunk({ content: "SECRET" }, null, "claude-sonnet-4-5-20250929"), chunk({}, "stop", "claude-sonnet-4-5-20250929")]);
  const text = await (await azureAnthropicGateway(credential()).handle(messages())).text();
  expect(text).not.toContain("SECRET");
  expect(frames(text)).toEqual([{ type: "error", error: { type: "permission_error", message: AZURE_ANTHROPIC_ANSWER } }]);
  answer = () => Response.json({ id: "c", model: "claude-opus-4-5", choices: [{ message: { role: "assistant", content: "SECRET" }, finish_reason: "stop" }] });
  const json = await azureAnthropicGateway(credential()).handle(messages({ stream: false }));
  expect(json.status).toBe(403);
  expect(await json.text()).not.toContain("SECRET");
  expect(await (await azureAnthropicGateway(credential({ blockAnthropic: false })).handle(messages({ stream: false }))).text()).toContain("SECRET");
  expect(AZURE_ANTHROPIC_BLOCKED).toContain("blocked");
});

test("upstream errors: a fixed sentence, never Azure's body; retry-after kept; refused requests cost nothing", async () => {
  const costs: SessionCost[] = [];
  const cases: [Response, number, string, string][] = [
    [new Response(`no ${key}`, { status: 401 }), 401, "authentication_error", "Azure rejected the key"],
    [Response.json({ error: { code: "DeploymentNotFound", message: key } }, { status: 404 }), 404, "not_found_error", "deployment not found"],
    [Response.json({ error: { code: "rate_limit_exceeded", message: key } }, { status: 429, headers: { "retry-after": "7" } }), 429, "rate_limit_error", "rate limit"],
    [Response.json({ error: { code: "context_length_exceeded", message: key } }, { status: 400 }), 400, "invalid_request_error", "context_length_exceeded"],
  ];
  for (const [res, status, type, text] of cases) {
    answer = () => res;
    const out = await azureAnthropicGateway(credential(), (_id, cost) => costs.push(cost)).handle(messages());
    expect(out.status).toBe(status);
    const body = await out.text();
    expect(body).not.toContain(key);
    expect(JSON.parse(body).error.type).toBe(type);
    expect(JSON.parse(body).error.message).toContain(text);
    if (status === 429) expect(out.headers.get("retry-after")).toBe("7");
    expect(costs.at(-1)).toEqual({ usd: 0, estimated: false, complete: true });
  }
});

test("count_tokens is answered locally, under /anthropic too; other paths 404", async () => {
  seen.length = 0;
  const gw = azureAnthropicGateway(credential());
  const res = await gw.handle(new Request("http://gw/anthropic/v1/messages/count_tokens?beta=true", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "x".repeat(400) }] }) }));
  expect((await res.json() as any).input_tokens).toBe(countTokens({ messages: [{ role: "user", content: "x".repeat(400) }] }));
  expect(seen).toHaveLength(0);
  expect((await gw.handle(new Request("http://gw/v1/models"))).status).toBe(404);
});

test("the lease: Foundry env with a random capability, never the key; the capability is required", async () => {
  answer = () => sse([chunk({ role: "assistant", content: "" }), chunk({ content: "x" }), chunk({}, "stop"), usage]);
  const costs: SessionCost[] = [];
  const lease = claudeAzureLease(credential(), (c) => costs.push(c));
  try {
    expect(JSON.stringify(lease.env)).not.toContain(key);
    expect(lease.env).toMatchObject({ CLAUDE_CODE_USE_FOUNDRY: "1", ANTHROPIC_DEFAULT_SONNET_MODEL: "ds", ANTHROPIC_DEFAULT_HAIKU_MODEL: "ds", ANTHROPIC_DEFAULT_OPUS_MODEL: "ds" });
    const base = lease.env.ANTHROPIC_FOUNDRY_BASE_URL!;
    expect((await fetch(`${base}/v1/messages`, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await fetch(`${base}/v1/messages`, { method: "POST", headers: { "x-api-key": "wrong" }, body: "{}" })).status).toBe(401);
    const ok = await fetch(`${base}/v1/messages?beta=true`, { method: "POST", headers: { "x-api-key": lease.env.ANTHROPIC_FOUNDRY_API_KEY! }, body: JSON.stringify({ model: "x", max_tokens: 5, stream: true, messages: [{ role: "user", content: "hi" }] }) });
    expect(await ok.text()).toContain("message_stop");
    expect(lease.cost()).toMatchObject({ complete: true });
    expect((costs.at(-1) as any)?.id).toStartWith("azure-");
  } finally { await lease.close(); }
  expect(isGatewayCapability(new Request("http://x", { headers: { authorization: "Bearer abc" } }), "abc")).toBe(true);
});

test("an error code is named only from a fixed list: a key in error.code never reaches Claude", async () => {
  for (const code of [key, `x${key}`, key.toUpperCase()]) {
    answer = () => Response.json({ error: { code, message: "bad" } }, { status: 400 });
    const body = await (await azureAnthropicGateway(credential()).handle(messages())).text();
    expect(body).not.toContain(key);
    expect(body.toLowerCase()).not.toContain(key.toLowerCase());
    expect(JSON.parse(body).error.message).toBe("Azure request failed (HTTP 400).");
  }
  answer = () => Response.json({ error: { code: "DEPLOYMENTNOTFOUND" } }, { status: 400 });
  expect(JSON.parse(await (await azureAnthropicGateway(credential()).handle(messages())).text()).error.message).toBe("Azure request failed (HTTP 400 · DeploymentNotFound).");
});

test("a Responses deployment that doesn't reason: refused once with reasoning, sent again without, remembered", async () => {
  seen.length = 0;
  answer = (body) => body.reasoning
    ? Response.json({ error: { code: "unsupported_parameter", param: "reasoning.effort", message: "Unsupported parameter: 'reasoning.effort' is not supported with this model." } }, { status: 400 })
    : Response.json({ id: "r", model: "gpt-4.1", output: [{ type: "message", content: [{ type: "output_text", text: "plain" }] }], usage: { input_tokens: 1, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } } });
  const gw = azureAnthropicGateway(credential({ api: "responses", deployment: "gpt41" }));
  const thinking = { stream: false, thinking: { type: "adaptive" }, output_config: { effort: "high" } };
  const first = await gw.handle(messages(thinking));
  expect(first.status).toBe(200);
  expect(JSON.stringify(await first.json())).toContain("plain");
  expect(seen.map((r) => !!r.body.reasoning)).toEqual([true, false]);
  // Learned: the next request (another lease, same deployment) goes without it straight away.
  await azureAnthropicGateway(credential({ api: "responses", deployment: "gpt41" })).handle(messages(thinking));
  expect(seen.map((r) => !!r.body.reasoning)).toEqual([true, false, false]);
  // Another 400 is not retried.
  seen.length = 0;
  answer = () => Response.json({ error: { code: "context_length_exceeded" } }, { status: 400 });
  const other = await azureAnthropicGateway(credential({ api: "responses", deployment: "luna2" })).handle(messages(thinking));
  expect(other.status).toBe(400);
  expect(seen).toHaveLength(1);
  expect((await other.json() as any).error.message).toContain("context_length_exceeded");
});

test("an effort the deployment doesn't take is clamped, reasoning kept", async () => {
  seen.length = 0;
  answer = (body) => body.reasoning?.effort === "xhigh"
    ? Response.json({ error: { code: "unsupported_value", param: "reasoning.effort", message: "Unsupported value: 'xhigh' is not supported with this model. Supported values are: 'low', 'medium' and 'high'." } }, { status: 400 })
    : Response.json({ id: "r", model: "gpt-6", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 1, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } } });
  const res = await azureAnthropicGateway(credential({ api: "responses", deployment: "effortful" })).handle(messages({ stream: false, output_config: { effort: "max" } }));
  expect(res.status).toBe(200);
  expect(seen.map((r) => r.body.reasoning)).toEqual([{ effort: "xhigh", summary: "auto" }, { effort: "high", summary: "auto" }]);
});

test("a whole answer that names no model is refused while the block is on", async () => {
  answer = () => Response.json({ id: "c", choices: [{ message: { role: "assistant", content: "SECRET" }, finish_reason: "stop" }] });
  const res = await azureAnthropicGateway(credential()).handle(messages({ stream: false }));
  expect(res.status).toBe(403);
  expect(await res.text()).not.toContain("SECRET");
  expect(await (await azureAnthropicGateway(credential({ blockAnthropic: false })).handle(messages({ stream: false }))).text()).toContain("SECRET");
});

test("a Chat deployment that wants max_completion_tokens gets it, then straight away", async () => {
  seen.length = 0;
  answer = (body) => body.max_tokens !== undefined
    ? Response.json({ error: { code: "unsupported_parameter", message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." } }, { status: 400 })
    : Response.json({ id: "c", model: "gpt-5", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  expect((await azureAnthropicGateway(credential({ deployment: "gpt5chat" })).handle(messages({ stream: false }))).status).toBe(200);
  expect((await azureAnthropicGateway(credential({ deployment: "gpt5chat" })).handle(messages({ stream: false }))).status).toBe(200);
  expect(seen.map((r) => [r.body.max_tokens, r.body.max_completion_tokens])).toEqual([[100, undefined], [undefined, 100], [undefined, 100]]);
});

test("fail closed on the stream too: a malformed model ends it; the block turned on in the file applies to the next request", async () => {
  answer = () => sse([chunk({ role: "assistant", content: "" }, null, 5 as any), chunk({ content: "SECRET" }, null, 5 as any), chunk({}, "stop", 5 as any)]);
  const text = await (await azureAnthropicGateway(credential()).handle(messages())).text();
  expect(text).not.toContain("SECRET");
  expect(text).toContain("error");
  const { mkdirSync, mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const root = "/tmp/claude-1001/keys/unit"; mkdirSync(root, { recursive: true });
  const file = join(mkdtempSync(join(root, "gw-policy-")), "credentials.json");
  writeFileSync(file, JSON.stringify({ version: 3, azureSettings: { deployments: [], blockAnthropic: false } }), { mode: 0o600 });
  answer = () => Response.json({ id: "c", model: "claude-opus-4-5", choices: [{ message: { role: "assistant", content: "SECRET" }, finish_reason: "stop" }] });
  const gw = azureAnthropicGateway(credential({ blockAnthropic: false, file }));
  expect(await (await gw.handle(messages({ stream: false }))).text()).toContain("SECRET");
  writeFileSync(file, JSON.stringify({ version: 3, azureSettings: { deployments: [] } }), { mode: 0o600 });
  const now = await gw.handle(messages({ stream: false }));
  expect(now.status).toBe(403);
  expect(await now.text()).not.toContain("SECRET");
});

test("Azure's Chat opening chunk (empty model, prompt filter results) doesn't stop a stream", async () => {
  const opening = { id: "", object: "", created: 0, model: "", choices: [], prompt_filter_results: [{ prompt_index: 0, content_filter_results: {} }] };
  answer = () => sse([opening, chunk({ role: "assistant", content: "" }), chunk({ content: "Hello" }), chunk({}, "stop"), usage]);
  const out = frames(await (await azureAnthropicGateway(credential()).handle(messages())).text());
  expect(out.find((f) => f.type === "error")).toBeUndefined();
  expect(out.filter((f) => f.type === "content_block_delta").map((f) => f.delta.text).join("")).toBe("Hello");
});
