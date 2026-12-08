// OpenCode on Tether-managed sources: the gateway (no key out, the Anthropic block, metering,
// sanitized errors), a host's config and environment, billing confirmation, the import document.

import { afterEach, expect, test } from "bun:test";
import type { SessionCost } from "../../../../shared/costs";
import { confirmHost } from "./driver";
import { FakeServe } from "./fakeServe";
import { ocGateway, peekModel, priceAnthropic, type GatewayOpts } from "./gateway";
import { hostEnv, hostProvider } from "./hostConfig";
import { importDoc } from "./import";
import { hostConfig } from "./privateHost";
import { OcClient } from "./client";

const KEY = "sk-secret-KEY-123456";
const enc = new TextEncoder();
const sse = (records: object[], extra = "") => new Response(new ReadableStream({ start(c) { for (const r of records) c.enqueue(enc.encode(`data: ${JSON.stringify(r)}\n\n`)); if (extra) c.enqueue(enc.encode(extra)); c.close(); } }), { headers: { "content-type": "text/event-stream" } });

function gateway(o: Partial<GatewayOpts>, answer: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const sent: { url: string; init: RequestInit; body: any }[] = [];
  const costs: [string, SessionCost][] = [];
  const g = ocGateway({
    source: "openai",
    key: KEY,
    endpoint: "https://up.example/v1",
    report: (id, c) => costs.push([id, c]),
    send: (async (url: any, init: any) => {
      sent.push({ url: String(url), init, body: JSON.parse(init.body) });
      return answer(String(url), init);
    }) as typeof fetch,
    ...o,
  });
  const call = (path: string, body: object, auth = `Bearer ${g.bearer}`) => g.fetch(new Request(`http://127.0.0.1/v1${path}`, { method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body: JSON.stringify(body) }));
  return { g, sent, costs, call };
}

test("the gateway takes only its own capability, and sends the key upstream, never back", async () => {
  const { sent, costs, call } = gateway({}, () => sse([{ type: "response.output_text.delta", delta: `leaked ${KEY}` }, { type: "response.completed", response: { id: "r1", model: "gpt-5.5", usage: { input_tokens: 10, output_tokens: 2 } } }]));
  expect((await call("/responses", { model: "gpt-5.5" }, "Bearer nope")).status).toBe(401);
  expect(sent).toHaveLength(0);
  const r = await call("/responses", { model: "gpt-5.5", stream: true });
  const text = await r.text();
  expect(text).not.toContain(KEY);
  expect(text).toContain("[redacted]");
  expect(sent[0]!.url).toBe("https://up.example/v1/responses");
  expect(new Headers(sent[0]!.init.headers).get("authorization")).toBe(`Bearer ${KEY}`);
  // An incomplete report first, then the priced answer.
  expect(costs[0]![1]).toMatchObject({ complete: false });
  expect(costs.at(-1)![1].complete).toBeDefined();
  // Anything but inference is refused.
  expect((await call("/files", {})).status).toBe(404);
});

test("Azure: the deployment is pinned, `api-key`, and an Anthropic model is refused on the way out and on the way back", async () => {
  const { sent, call } = gateway({ source: "azure", key: KEY, endpoint: "https://res.openai.azure.com/openai/v1", deployment: "gpt-dep", blockAnthropic: true }, () => sse([{ type: "response.created", response: { id: "r", model: "gpt-5" } }, { type: "response.completed", response: { id: "r", model: "gpt-5", usage: { input_tokens: 1, output_tokens: 1 } } }]));
  const ok = await call("/responses", { model: "whatever", stream: true });
  expect(ok.status).toBe(200);
  await ok.text();
  expect(sent[0]!.body.model).toBe("gpt-dep");
  expect(new Headers(sent[0]!.init.headers).get("api-key")).toBe(KEY);
  expect(new Headers(sent[0]!.init.headers).get("authorization")).toBeNull();
  // A deployment that answers as Claude: a 403 before any byte of it (OpenCode retries refusals inside a stream).
  const spoof = gateway({ source: "azure", key: KEY, endpoint: "https://res.openai.azure.com/openai/v1", deployment: "gpt-spoof", blockAnthropic: true }, () => sse([{ type: "response.created", response: { id: "r", model: "claude-sonnet-4-6" } }, { type: "response.output_text.delta", delta: "SECRET ANSWER" }]));
  const blocked = await spoof.call("/responses", { stream: true });
  expect(blocked.status).toBe(403);
  const body = await blocked.text();
  expect(body).toContain("anthropic_blocked");
  expect(body).not.toContain("SECRET ANSWER");
  // A content record with an empty model is malformed: refused, as one never naming a model.
  const empty = gateway({ source: "azure", key: KEY, endpoint: "https://res.openai.azure.com/openai/v1", deployment: "chat-dep", api: "chat", blockAnthropic: true }, () => sse([AZURE_OPENING, { model: "", choices: [{ delta: { content: "sneaky" } }] }]));
  const e = await empty.call("/chat/completions", { stream: true });
  expect(e.status).toBe(403);
  expect(await e.text()).not.toContain("sneaky");
  // An answer that never says which model answered is refused too (fail closed).
  const silent = gateway({ source: "azure", key: KEY, endpoint: "https://res.openai.azure.com/openai/v1", deployment: "gpt-dep", blockAnthropic: true }, () => sse([{ type: "response.output_text.delta", delta: "who am I" }]));
  expect((await silent.call("/responses", { stream: true })).status).toBe(403);
  // A deployment named for Anthropic isn't even asked.
  const named = gateway({ source: "azure", key: KEY, endpoint: "https://res.openai.azure.com/openai/v1", deployment: "claude-sonnet-4-6", blockAnthropic: true }, () => new Response("{}"));
  expect((await named.call("/responses", {})).status).toBe(403);
  expect(named.sent).toHaveLength(0);
  // The block off: passed.
  const off = gateway({ source: "azure", key: KEY, endpoint: "https://res.openai.azure.com/openai/v1", deployment: "gpt-spoof", blockAnthropic: false }, () => sse([{ type: "response.created", response: { id: "r", model: "claude-sonnet-4-6" } }]));
  expect((await off.call("/responses", { stream: true })).status).toBe(200);
});

/** Azure Chat's opening record: no model yet, its prompt filter results. */
const AZURE_OPENING = { choices: [], created: 0, id: "", model: "", object: "", prompt_filter_results: [{ prompt_index: 0, content_filter_results: {} }] };
/** Azure's asynchronous filter, mid-stream: only filter results, model empty. */
const AZURE_FILTER = { choices: [{ index: 0, finish_reason: null, content_filter_results: {}, content_filter_offsets: { check_offset: 0, start_offset: 0, end_offset: 2 } }], id: "", model: "" };

test("Azure chat: its own path, usage asked for and priced, Azure's filter records passed through with the block on; Anthropic: x-api-key and its rates", async () => {
  const chat = gateway({ source: "azure", key: KEY, endpoint: "https://res.services.ai.azure.com/openai/v1", deployment: "chat-dep", api: "chat", blockAnthropic: true, pricing: { type: "global", rates: { input: 1, output: 2, cached: 0 } } as any }, () => sse([AZURE_OPENING, { model: "deepseek", choices: [{ delta: { content: "hi" } }] }, AZURE_FILTER, { model: "deepseek", choices: [{ delta: { content: " there" } }] }, { model: "deepseek", choices: [], usage: { prompt_tokens: 100_000, completion_tokens: 0 } }], "data: [DONE]\n\n"));
  expect((await chat.call("/responses", {})).status).toBe(404);
  const streamed = await chat.call("/chat/completions", { stream: true, messages: [] });
  expect(streamed.status).toBe(200);
  const got = await streamed.text();
  expect(got).toContain(" there");
  expect(got).not.toContain("anthropic_blocked");
  expect(chat.sent[0]!.url).toBe("https://res.services.ai.azure.com/openai/v1/chat/completions");
  expect(chat.sent[0]!.body.stream_options).toEqual({ include_usage: true });
  expect(chat.costs.at(-1)![1]).toMatchObject({ complete: true, usd: 0.1 });
  const ant = gateway({ source: "anthropic", key: KEY, endpoint: "https://api.anthropic.com/v1" }, () => sse([{ type: "message_start", message: { model: "claude-sonnet-4-6", usage: { input_tokens: 1_000_000, output_tokens: 0 } } }, { type: "message_delta", usage: { output_tokens: 0 } }, { type: "message_stop" }]));
  await (await ant.call("/messages", { model: "claude-sonnet-4-6", stream: true })).text();
  const h = new Headers(ant.sent[0]!.init.headers);
  expect(h.get("x-api-key")).toBe(KEY);
  expect(h.get("authorization")).toBeNull();
  expect(ant.costs.at(-1)![1]).toMatchObject({ complete: true, usd: priceAnthropic("claude-sonnet-4-6", { input_tokens: 1_000_000 }).usd });
  expect(priceAnthropic("not-a-model", {})).toMatchObject({ complete: false });
});

test("upstream errors: a fixed sentence, a safe code, when to retry; never the provider's text", async () => {
  const denied = gateway({}, () => new Response(JSON.stringify({ error: { message: `bad key ${KEY.slice(0, 10)}…` } }), { status: 401 }));
  const r = await denied.call("/responses", {});
  expect(r.status).toBe(401);
  const t = await r.text();
  expect(t).toContain("OpenAI API key rejected the credential");
  expect(t).not.toContain(KEY.slice(0, 10));
  const limited = gateway({ source: "anthropic", endpoint: "https://a/v1" }, () => new Response(JSON.stringify({ error: { type: "rate_limit_error", message: "slow down" } }), { status: 429, headers: { "retry-after": "7" } }));
  const l = await limited.call("/messages", {});
  expect(l.status).toBe(429);
  expect(Number(l.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(await l.json()).toMatchObject({ type: "error", error: { type: "rate_limit_error" } });
  // Bedrock goes to its own gateway.
  const seen: string[] = [];
  const bed = ocGateway({ source: "bedrock", endpoint: "x", report: () => {}, bedrock: { handle: async (_req, path) => (seen.push(path), new Response("ok")) } });
  await bed.fetch(new Request("http://127.0.0.1/v1/responses", { method: "POST", headers: { authorization: `Bearer ${bed.bearer}` }, body: "{}" }));
  expect(seen).toEqual(["/responses"]);
});

test("peekModel gives the model and the whole stream back", async () => {
  const { model, rest } = await peekModel(sse([{ type: "x" }, { type: "response.created", response: { model: "m1" } }, { type: "y" }]).body!);
  expect(model).toBe("m1");
  const text = await new Response(rest).text();
  expect(text.match(/data:/g)).toHaveLength(3);
});

test("a host's config: one provider at the gateway, nothing else enabled; its environment has no keys", () => {
  const c = hostConfig({ source: "azure", base: "http://127.0.0.1:5/v1", bearer: "cap", models: ["dep"], api: "chat" }) as any;
  expect(c.enabled_providers).toEqual(["tether-azure"]);
  expect(c.provider["tether-azure"]).toMatchObject({ npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://127.0.0.1:5/v1", apiKey: "cap" }, models: { dep: { name: "dep" } } });
  expect(c.model).toBe("tether-azure/dep");
  expect(hostProvider("anthropic").id).toBe("anthropic");
  expect((hostConfig({ source: "anthropic", base: "b", bearer: "c", models: [] }) as any).provider.anthropic.npm).toBe("@ai-sdk/anthropic");
  const env = hostEnv("/h", "pw", { PATH: "/bin", HOME: "/home/u", OPENAI_API_KEY: "x", ANTHROPIC_API_KEY: "x", AWS_SECRET_ACCESS_KEY: "x", TETHER_GATEWAY_KEY: "x", GROQ_API_KEY: "x", OPENCODE_CONFIG_CONTENT: "{}", XDG_DATA_HOME: "/mine" });
  // Its own HOME (OpenCode reads ~/.opencode); the agent's shells get the real one back from the plugin.
  expect(env).toMatchObject({ PATH: "/bin", HOME: "/h/home", TETHER_OC_HOME: "/home/u", npm_config_cache: "/home/u/.npm", XDG_DATA_HOME: "/h/xdg/data", OPENCODE_SERVER_PASSWORD: "pw", OPENCODE_DISABLE_PROJECT_CONFIG: "1" });
  for (const k of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AWS_SECRET_ACCESS_KEY", "TETHER_GATEWAY_KEY", "GROQ_API_KEY", "OPENCODE_CONFIG_CONTENT"]) expect(env[k]).toBeUndefined();
});

let fake: FakeServe | undefined;
afterEach(() => fake?.stop());

test("Azure deployment aliases inherit the upstream model's image and effort capabilities", async () => {
  const { opencodeAdapter } = await import(".");
  for (const [upstreamModel, api, image, efforts] of [
    ["grok-4.7", "chat", true, ["low", "medium", "high"]],
    ["Kimi-K3.1-Pro", "chat", true, ["none", "high"]],
    ["DeepSeek-V4-Pro", "chat", false, ["high", "max"]],
    ["gpt-6.2-sol", "responses", true, ["low", "medium", "high", "xhigh"]],
    ["gpt-6-luna", "responses", true, ["low", "medium", "high", "xhigh"]],
  ] as const) {
    const c = hostConfig({ source: "azure", base: "http://127.0.0.1:5/v1", bearer: "cap", models: ["deployment-alias"], upstreamModel, api });
    const model = c.provider["tether-azure"]!.models?.["deployment-alias"];
    expect(model?.modalities?.input.includes("image") ?? false).toBe(image);
    for (const effort of efforts) expect(model?.variants?.[effort]).toEqual({ reasoningEffort: effort });
    const stored = await opencodeAdapter.listModels(undefined, { source: "azure", revision: "test", deployment: "deployment-alias", api, pricing: { model: upstreamModel, type: "global" } });
    expect(stored.efforts.map((e) => e.id)).toEqual([...efforts]);
  }
});

test("billing confirmation: exactly Tether's provider, at the loopback gateway", async () => {
  fake = new FakeServe();
  const c = new OcClient(fake.endpoint);
  fake.providers = { providers: [{ id: "openai", options: { baseURL: "http://127.0.0.1:4000/v1" } }] };
  expect(await confirmHost(c, { id: "a".repeat(32), source: "openai" }, "/p")).toMatchObject({ kind: "apiKey", label: "OpenAI API key", source: "openai" });
  fake.providers = { providers: [{ id: "openai", options: { baseURL: "https://api.openai.com/v1" } }] };
  await expect(confirmHost(c, { id: "a".repeat(32), source: "openai" }, "/p")).rejects.toThrow(/Nothing was sent/);
  fake.providers = { providers: [{ id: "openai" }, { id: "opencode" }] };
  await expect(confirmHost(c, { id: "a".repeat(32), source: "openai" }, "/p")).rejects.toThrow(/only provider/);
  fake.providers = { providers: [{ id: "tether-azure" }] };
  const { pathToFileURL } = await import("node:url");
  const { MODES_PLUGIN, PLUGIN } = await import("./paths");
  fake.config = { plugin: [pathToFileURL(PLUGIN).href, pathToFileURL(MODES_PLUGIN).href] };
  expect(await confirmHost(c, { id: "a".repeat(32), source: "azure" }, "/p")).toMatchObject({ kind: "provider", label: "Azure" });
  // A plugin or MCP server that isn't Tether's (the person's ~/.opencode, say): nothing goes out.
  fake.config = { plugin: [pathToFileURL(PLUGIN).href, "my-plugin@1"] };
  await expect(confirmHost(c, { id: "a".repeat(32), source: "azure" }, "/p")).rejects.toThrow(/aren't Tether's/);
  // A file elsewhere named like Tether's isn't Tether's.
  fake.config = { plugin: ["file:///elsewhere/plugin/tether.js"] };
  await expect(confirmHost(c, { id: "a".repeat(32), source: "azure" }, "/p")).rejects.toThrow(/aren't Tether's/);
  fake.config = { mcp: { mine: { type: "local" } } };
  await expect(confirmHost(c, { id: "a".repeat(32), source: "azure" }, "/p")).rejects.toThrow(/aren't Tether's/);
});

test("an import document: OpenCode's export shape, the session's own id, replies marked moved", () => {
  const doc = importDoc({ nativeId: "ses_x", projectPath: "/p", title: "T", items: [{ role: "user", text: "q", ts: 1 }, { role: "assistant", text: "a", ts: 2 }, { role: "user", text: "", images: [{ mimeType: "image/png", data: "AA" }], ts: 3 }] }, 1000);
  expect(doc.info).toMatchObject({ id: "ses_x", directory: "/p", title: "T" });
  expect(doc.messages.map((m) => m.info.role)).toEqual(["user", "assistant", "user"]);
  expect(doc.messages[1]!.info).toMatchObject({ providerID: "tether", modelID: "moved", parentID: doc.messages[0]!.info.id });
  expect(doc.messages[2]!.parts[0]).toMatchObject({ type: "file", url: "data:image/png;base64,AA" });
  expect(doc.messages.every((m) => m.parts.every((p) => p.sessionID === "ses_x" && p.messageID === m.info.id))).toBe(true);
});

test("upstream overrides only for loopback (or TETHER_DEV_UPSTREAMS); refusals report nothing billed", async () => {
  const { upstreamOverride } = await import("./gateway");
  expect(upstreamOverride("X", { X: "https://127.0.0.1:9/v1" })).toBe("https://127.0.0.1:9/v1");
  expect(upstreamOverride("X", { X: "https://evil.example/v1" })).toBeUndefined();
  expect(upstreamOverride("X", { X: "https://proxy.example/v1", TETHER_DEV_UPSTREAMS: "1" })).toBe("https://proxy.example/v1");
  const r = gateway({}, () => new Response("{}", { status: 500 }));
  await (await r.call("/responses", {})).text();
  expect(r.costs.at(-1)![1]).toEqual({ usd: 0, estimated: false, complete: true });
});

test("a host's config loads Tether's plugins by file URL (a path with spaces or # still loads)", async () => {
  const { pathToFileURL } = await import("node:url");
  const { MODES_PLUGIN, PLUGIN } = await import("./paths");
  const c = hostConfig({ source: "openai", base: "b", bearer: "c", models: [] }) as any;
  expect(c.plugin).toEqual([pathToFileURL(PLUGIN).href, pathToFileURL(MODES_PLUGIN).href]);
});

test("the agent's shells on a host get the person's HOME, XDG folders and npm settings back", async () => {
  const env = hostEnv("/h", "pw", { HOME: "/home/u", XDG_CONFIG_HOME: "/home/u/.cfg", npm_config_prefer_offline: "false" });
  expect(env.XDG_CONFIG_HOME).toBe("/h/xdg/config");
  const restore = JSON.parse(env.TETHER_OC_RESTORE!);
  expect(restore).toEqual({ XDG_CONFIG_HOME: "/home/u/.cfg", XDG_DATA_HOME: "", XDG_STATE_HOME: "", XDG_CACHE_HOME: "", npm_config_cache: "/home/u/.npm", npm_config_prefer_offline: "false" });
  const { PLUGIN } = await import("./paths");
  const hooks = await (Object.values(await import(PLUGIN))[0] as () => Promise<any>)();
  const saved = { ...process.env };
  Object.assign(process.env, { TETHER_OC_HOME: env.TETHER_OC_HOME, TETHER_OC_RESTORE: env.TETHER_OC_RESTORE, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, npm_config_prefer_offline: "true" });
  const out = { env: {} as Record<string, string> };
  try {
    await hooks["shell.env"]({ cwd: "/" }, out);
  } finally {
    for (const k of ["TETHER_OC_HOME", "TETHER_OC_RESTORE", "XDG_CONFIG_HOME", "npm_config_prefer_offline"]) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  }
  expect(out.env).toMatchObject({ HOME: "/home/u", XDG_CONFIG_HOME: "/home/u/.cfg", XDG_DATA_HOME: "", npm_config_cache: "/home/u/.npm", npm_config_prefer_offline: "false", TETHER_OC_RESTORE: "" });
});
