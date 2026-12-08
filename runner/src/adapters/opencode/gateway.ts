// The loopback gateway in front of a Tether-managed OpenCode server (privateHost.ts): OpenCode holds
// only a random capability for it, and the key stays here. One per private host, for one source:
//   openai     POST /v1/responses             → api.openai.com, Bearer key
//   azure      POST /v1/responses | /v1/chat/completions → the deployment's endpoint, `api-key`,
//              its model pinned to the deployment whatever OpenCode asked, the Anthropic block on
//              the request and on what answers (azure/guard.ts)
//   anthropic  POST /v1/messages (+ /count_tokens) → api.anthropic.com, `x-api-key`
//   bedrock    POST /v1/responses               → Bedrock's OpenAI-compatible endpoint (bedrock.ts,
//              with its daily spend guard)
// Every inference request reports its cost (an incomplete one first, so a crash never leaves a
// total that looks complete). No upstream error text, header or key reaches OpenCode: errors are a
// fixed sentence with a safe code and when to retry; answers pass through a key redactor.

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { SessionCost } from "../../../../shared/costs";
import type { AzurePricing } from "../../../../shared/azureRates";
import { ANTHROPIC_RATES } from "../../../../shared/anthropicRates";
import { azureBlockReason } from "../../../../shared/azurePolicy";
import { priceChatCompletion, priceResponse } from "../../costs";
import { meterStream, redactStream } from "../../providerStreams";
import { readErrorPrefix, retryAtFromHeaders, safeProviderErrorCode, deploymentPricing } from "../codex/privateHost";
import { upstreamUrl } from "../codex/upstream";
import { answerBlocked, answerModel, anthropicGuardStream } from "../../azure/guard";

export type OcSource = "openai" | "azure" | "anthropic" | "bedrock";
export const isOcSource = (s: unknown): s is OcSource => s === "openai" || s === "azure" || s === "anthropic" || s === "bedrock";

const warned = new Set<string>();
/**
 * An override of where a provider's API is (TETHER_OPENAI_BASE_URL, TETHER_ANTHROPIC_BASE_URL),
 * for tests and local proxies: taken only on this machine (a loopback address), or anywhere with
 * TETHER_DEV_UPSTREAMS=1, and said in the log whenever it's taken or refused.
 */
export function upstreamOverride(name: string, env: Record<string, string | undefined> = process.env): string | undefined {
  const value = env[name];
  if (!value) return undefined;
  let host = "";
  try {
    host = new URL(value).hostname;
  } catch {}
  const ok = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(host) || env.TETHER_DEV_UPSTREAMS === "1";
  if (!warned.has(`${name}=${value}`)) {
    warned.add(`${name}=${value}`);
    console.warn(ok ? `opencode: ${name} sends this source's requests to ${value}, not the provider` : `opencode: ${name} ignored: not a loopback address (set TETHER_DEV_UPSTREAMS=1 to allow it)`);
  }
  return ok ? value : undefined;
}

/** Where OpenAI's and Anthropic's APIs are. */
export const OPENAI_BASE = () => upstreamOverride("TETHER_OPENAI_BASE_URL") || "https://api.openai.com/v1";
export const ANTHROPIC_BASE = () => upstreamOverride("TETHER_ANTHROPIC_BASE_URL") || "https://api.anthropic.com/v1";

export interface GatewayOpts {
  source: OcSource;
  key?: string;
  /** the upstream base: OpenAI's or Anthropic's API, an Azure deployment's endpoint */
  endpoint: string;
  /** Azure: the deployment's wire API */
  api?: "responses" | "chat";
  /** Azure: the deployment every request is pinned to */
  deployment?: string;
  pricing?: AzurePricing;
  blockAnthropic?: boolean;
  /** Bedrock: its gateway (bedrock.ts) */
  bedrock?: { handle(req: Request, path: string): Promise<Response> };
  report(requestId: string, cost: SessionCost): void;
  send?: typeof fetch;
}

const NAMES: Record<OcSource, string> = { openai: "OpenAI API key", azure: "Azure", anthropic: "Anthropic API key", bedrock: "Amazon Bedrock" };
const WHERE: Record<OcSource, string> = { openai: "Credentials", azure: "Settings, Azure", anthropic: "Credentials", bedrock: "Settings, Bedrock" };
const FATAL = new Set(["insufficient_quota", "quota_exceeded", "billing_hard_limit_reached", "usage_limit_exceeded", "unauthorized", "authentication_error", "invalid_api_key"]);

/** An error OpenCode reads: OpenAI's shape, or Anthropic's for the Anthropic source. Never the provider's text. */
function failure(source: OcSource, status: number, message: string, extra: { code?: string; retryAt?: number } = {}): Response {
  const headers = new Headers();
  if (extra.retryAt) {
    const ms = Math.max(1, extra.retryAt - Date.now());
    headers.set("retry-after", String(Math.max(1, Math.ceil(ms / 1000))));
    headers.set("retry-after-ms", String(ms));
  }
  const rate = status === 429 && !(extra.code && FATAL.has(extra.code.toLowerCase()));
  if (source === "anthropic") {
    const type = status === 401 ? "authentication_error" : status === 403 ? "permission_error" : rate ? "rate_limit_error" : status === 404 ? "not_found_error" : status >= 500 ? "api_error" : "invalid_request_error";
    return Response.json({ type: "error", error: { type, message } }, { status, headers });
  }
  return Response.json({ error: { message, type: rate ? "rate_limit_error" : "api_error", ...(extra.code ? { code: extra.code } : {}), ...(extra.retryAt ? { retry_at: extra.retryAt } : {}) } }, { status, headers });
}

const blocked = (source: OcSource, reason: string) =>
  source === "anthropic" ? failure(source, 403, reason) : Response.json({ error: { message: reason, type: "invalid_request_error", code: "anthropic_blocked" } }, { status: 403 });

/** What a refused request says: a fixed sentence, a safe code, when to retry. */
async function upstreamError(source: OcSource, upstream: Response, signal: AbortSignal): Promise<Response> {
  const status = upstream.status;
  let body: any;
  if (status === 429 || status === 400) {
    try {
      body = JSON.parse(await readErrorPrefix(upstream.body, 16 * 1024, signal));
    } catch {}
  } else await upstream.body?.cancel().catch(() => {});
  const code = status === 429 ? safeProviderErrorCode(body) : undefined;
  const retryAt = status === 429 || status >= 500 ? retryAtFromHeaders(upstream.headers) : undefined;
  const name = NAMES[source];
  const message = status === 401 || status === 403 ? `${name} rejected the credential. Check ${WHERE[source]}.`
    : status === 404 ? `${name}: not found. Check ${WHERE[source]}.`
    : status === 429 ? `${name} quota or rate limit reached${code ? ` (${code})` : ""}.`
    : `${name} request failed (HTTP ${status}).`;
  return failure(source, status, message, { ...(code ? { code } : {}), ...(retryAt ? { retryAt } : {}) });
}

/** Anthropic usage priced at its first-party rates (shared/anthropicRates.ts); a model it doesn't list is unpriced. */
export function priceAnthropic(model: string | undefined, usage: any): SessionCost {
  const rates = model ? (ANTHROPIC_RATES[model] ?? ANTHROPIC_RATES[model.replace(/-\d{8}$/, "")]) : undefined;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const input = n(usage?.input_tokens), output = n(usage?.output_tokens), read = n(usage?.cache_read_input_tokens), write = n(usage?.cache_creation_input_tokens);
  if (!rates) return { estimated: true, complete: false, reasons: ["unpriced-model"] } as SessionCost;
  const prompt = input + read + write;
  if (rates.maxPrompt && prompt > rates.maxPrompt) return { estimated: true, complete: false, reasons: ["unpriced-model"] } as SessionCost;
  const band = rates.longAbove && rates.long && prompt > rates.longAbove ? rates.long : rates;
  const usd = (input * band.input + output * band.output + read * band.read + write * band.write5m) / 1_000_000;
  return { usd, estimated: true, complete: true };
}

/** Reads a Chat Completions stream's final usage (stream_options.include_usage) while passing it through. */
function chatMeter(report: (usage: any) => void, incomplete: () => void): TransformStream<Uint8Array, Uint8Array> {
  return sseMeter((json, done) => {
    if (json.usage) done(json.usage);
  }, report, incomplete);
}

/** Reads an Anthropic Messages stream's usage (message_start, then message_delta) while passing it through. */
function anthropicMeter(report: (usage: any, model?: string) => void, incomplete: () => void): TransformStream<Uint8Array, Uint8Array> {
  let usage: any = {};
  let model: string | undefined;
  return sseMeter((json, done) => {
    if (json.type === "message_start") (usage = { ...json.message?.usage }), (model = json.message?.model);
    if (json.type === "message_delta") usage = { ...usage, ...json.usage };
    if (json.type === "message_stop") done(usage);
  }, (u) => report(u, model), incomplete);
}

function sseMeter(read: (json: any, done: (x: any) => void) => void, report: (x: any) => void, incomplete: () => void): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  let pending = "";
  let result: any;
  const consume = () => {
    pending = pending.replace(/\r\n/g, "\n");
    let i: number;
    while ((i = pending.indexOf("\n\n")) >= 0) {
      const data = pending.slice(0, i).split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
      pending = pending.slice(i + 2);
      if (!data || data === "[DONE]") continue;
      try {
        read(JSON.parse(data), (x) => (result = x));
      } catch {}
    }
    if (pending.length > 32 * 1024 * 1024) pending = "";
  };
  return new TransformStream({
    transform(chunk, c) {
      pending += decoder.decode(chunk, { stream: true });
      consume();
      c.enqueue(chunk);
    },
    flush() {
      pending += decoder.decode() + "\n\n";
      consume();
      if (result) report(result);
      else incomplete();
    },
  });
}

/**
 * Reads an SSE answer until a record names its model (or it ends, or 4 MB), and gives back the
 * model (null: a model field that isn't one; undefined: none, which the block refuses too) and the
 * whole stream again, from its start.
 */
export async function peekModel(body: ReadableStream<Uint8Array>): Promise<{ model?: string | null; rest: ReadableStream<Uint8Array> }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const held: Uint8Array[] = [];
  let pending = "";
  let size = 0;
  let model: string | null | undefined;
  let done = false;
  while (model === undefined && size < 4 * 1024 * 1024) {
    const r = await reader.read();
    if (r.done) {
      done = true;
      break;
    }
    held.push(r.value);
    size += r.value.length;
    pending = (pending + decoder.decode(r.value, { stream: true })).replace(/\r\n/g, "\n");
    let i: number;
    while (model === undefined && (i = pending.indexOf("\n\n")) >= 0) {
      const data = pending.slice(0, i).split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
      pending = pending.slice(i + 2);
      if (!data || data === "[DONE]") continue;
      try {
        model = answerModel(JSON.parse(data));
      } catch {}
    }
  }
  const rest = new ReadableStream<Uint8Array>({
    start(c) {
      for (const h of held) c.enqueue(h);
      if (done) c.close();
    },
    async pull(c) {
      if (done) return;
      const r = await reader.read();
      if (r.done) c.close();
      else c.enqueue(r.value);
    },
    cancel: (why) => reader.cancel(why),
  });
  return { ...(model !== undefined ? { model } : {}), rest };
}

/** The gateway for one source's credential. */
export function ocGateway(o: GatewayOpts) {
  const bearer = `tether-oc-${randomBytes(32).toString("hex")}`;
  const want = Buffer.from(`Bearer ${bearer}`);
  const send = o.send ?? fetch;
  const key = o.key ?? "";
  const block = o.source === "azure" && o.blockAnthropic !== false;

  async function handle(req: Request): Promise<Response> {
    const given = Buffer.from(req.headers.get("authorization") ?? (req.headers.get("x-api-key") ? `Bearer ${req.headers.get("x-api-key")}` : ""));
    if (given.length !== want.length || !timingSafeEqual(given, want)) return new Response("Unauthorized", { status: 401 });
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/v1/")) return new Response("Not found", { status: 404 });
    const path = url.pathname.slice(3);
    if (o.source === "bedrock") return o.bedrock ? o.bedrock.handle(req, path) : failure("bedrock", 500, "Amazon Bedrock isn't configured.");
    const wire = o.source === "anthropic" ? (path === "/messages" || path === "/messages/count_tokens" ? path : undefined)
      : o.source === "azure" ? (path === (o.api === "chat" ? "/chat/completions" : "/responses") ? path : undefined)
      : path === "/responses" || path === "/chat/completions" ? path : undefined;
    if (req.method !== "POST" || !wire) return failure(o.source, 404, `${NAMES[o.source]} doesn't take this request through Tether.`);
    const inference = wire !== "/messages/count_tokens";
    const requestId = `request-${randomUUID()}`;
    const unknown = () => inference && o.report(requestId, { estimated: true, complete: false, reasons: ["no-usage"] } as SessionCost);
    const free = () => inference && o.report(requestId, { usd: 0, estimated: false, complete: true });
    unknown();
    try {
      let json: any;
      try {
        json = JSON.parse(await req.text());
      } catch {
        free();
        return failure(o.source, 400, "Invalid request.");
      }
      if (o.source === "azure") {
        // Whatever OpenCode asked for, the deployment answers.
        json.model = o.deployment;
        const reason = block ? azureBlockReason({ endpoint: o.endpoint, deployment: o.deployment }) : undefined;
        if (reason) {
          free();
          return blocked(o.source, reason);
        }
      }
      if (wire === "/chat/completions" && json.stream) json.stream_options = { ...json.stream_options, include_usage: true };
      const sent = JSON.stringify(json);
      const headers = new Headers({ "content-type": "application/json", accept: req.headers.get("accept") ?? "application/json" });
      if (o.source === "azure") headers.set("api-key", key);
      else if (o.source === "anthropic") {
        headers.set("x-api-key", key);
        headers.set("anthropic-version", req.headers.get("anthropic-version") ?? "2023-06-01");
        const beta = req.headers.get("anthropic-beta");
        if (beta) headers.set("anthropic-beta", beta);
      } else headers.set("authorization", `Bearer ${key}`);
      const upstream = await send(upstreamUrl(o.endpoint, wire), { method: "POST", headers, body: sent, redirect: "error", signal: req.signal, timeout: false } as RequestInit);
      if (!upstream.ok) {
        // Refused: nothing was billed for it (as Bedrock's noBedrockCharge).
        free();
        return upstreamError(o.source, upstream, req.signal);
      }
      const out = new Headers();
      const type = upstream.headers.get("content-type") ?? "application/json";
      out.set("content-type", type);
      let body = upstream.body?.pipeThrough(redactStream(key));
      if (!body) return new Response(null, { status: upstream.status, headers: out });
      const pricing = deploymentPricing(o.pricing, o.deployment, sent);
      const price = (answer: any): SessionCost =>
        o.source === "anthropic" ? priceAnthropic(answer?.model ?? json.model, answer?.usage ?? answer)
        : wire === "/chat/completions" ? (o.source === "azure" ? priceChatCompletion(answer?.usage ?? answer, pricing) : ({ estimated: true, complete: false, reasons: ["unpriced-model"] } as SessionCost))
        : priceResponse(o.source === "azure" ? "azure" : "openai", answer, { pricing, request: sent });
      if (!type.includes("text/event-stream")) {
        const text = await new Response(body).text();
        let answer: any;
        try {
          answer = JSON.parse(text);
        } catch {}
        if (inference) o.report(requestId, answer ? price(answer) : ({ estimated: true, complete: false, reasons: ["no-usage"] } as SessionCost));
        // Billed, maybe, but its text never reaches OpenCode.
        const reason = block ? answerBlocked(answerModel(answer)) : undefined;
        if (reason) return blocked(o.source, reason);
        return new Response(text, { status: upstream.status, headers: out });
      }
      if (block) {
        // Nothing goes out before the stream names its model: an Anthropic one is a 403, which
        // OpenCode doesn't retry (a refusal inside the stream, it retried at once, again and again).
        const peeked = await peekModel(body);
        const reason = answerBlocked(peeked.model);
        if (reason) {
          void peeked.rest.cancel().catch(() => {});
          if (inference) o.report(requestId, { estimated: true, complete: false, reasons: ["no-usage"] } as SessionCost);
          return blocked(o.source, reason);
        }
        body = peeked.rest.pipeThrough(anthropicGuardStream((r) => new TextEncoder().encode(wire === "/chat/completions" ? `data: ${JSON.stringify({ error: { message: r, code: "anthropic_blocked" } })}\n\n` : `event: error\ndata: ${JSON.stringify({ type: "error", error: { message: r, code: "anthropic_blocked" } })}\n\n`)));
      }
      if (inference) {
        if (o.source === "anthropic") body = body.pipeThrough(anthropicMeter((usage, model) => o.report(requestId, priceAnthropic(model ?? json.model, usage)), () => {}));
        else if (wire === "/chat/completions") body = body.pipeThrough(chatMeter((usage) => o.report(requestId, price({ usage })), () => {}));
        else body = body.pipeThrough(meterStream((response) => o.report(requestId, price(response)), () => {}));
      }
      return new Response(body, { status: upstream.status, headers: out });
    } catch {
      return failure(o.source, 502, `${NAMES[o.source]} could not be reached.`);
    }
  }

  return { bearer, fetch: handle };
}
