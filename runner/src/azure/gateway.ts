// Claude Code on an Azure deployment that isn't Anthropic's: Claude Code speaks Anthropic Messages to
// a loopback gateway (its Foundry provider), which answers by way of the deployment's Responses or Chat
// Completions API. Claude Code holds only a random capability for the gateway; the Azure key stays here.
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { SessionCost } from "../../../shared/costs";
import { azureBlockReason } from "../../../shared/azurePolicy";
import type { CredentialSnapshot } from "../credentials";
import { CostLedger, priceChatCompletion, priceResponse } from "../costs";
import { redactStream } from "../providerStreams";
import { currentlyBlocked, readErrorPrefix, retryAtFromHeaders, safeProviderErrorCode } from "../adapters/codex/privateHost";
import { upstreamHeaders, upstreamUrl } from "../adapters/codex/upstream";
import { azurePath } from "./upstream";
import { answerBlocked, answerModel } from "./guard";
import { applyChatTokenLimit, applyReasoningLimit, relaxChatTokens, relaxReasoning } from "./reasoning";
import { ChatStream, toChatMessage, toChatRequest } from "./toChat";
import { ResponsesStream, toResponsesMessage, toResponsesRequest } from "./toResponses";

type Report = (request: string, cost: SessionCost) => void;
const encoder = new TextEncoder();

/** An Anthropic-shaped error, as Claude Code reads one. Never the provider's text: it can repeat a key. */
export function anthropicError(status: number, message: string, headers?: HeadersInit): Response {
  const type = status === 401 ? "authentication_error" : status === 403 ? "permission_error" : status === 404 ? "not_found_error"
    : status === 429 ? "rate_limit_error" : status === 413 ? "request_too_large" : status === 529 ? "overloaded_error" : status >= 500 ? "api_error" : "invalid_request_error";
  return Response.json({ type: "error", error: { type, message } }, { status, headers });
}
const sseError = (message: string) => encoder.encode(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "permission_error", message } })}\n\n`);

/** Azure error codes safe to show, by their lowercase spelling. */
const AZURE_ERROR_CODES = new Map(["context_length_exceeded", "content_filter", "DeploymentNotFound", "OperationNotSupported", "unsupported_parameter", "unsupported_value",
  "invalid_request_error", "invalid_prompt", "model_not_found", "string_above_max_length", "invalid_value", "missing_required_parameter", "max_tokens_exceeded"].map((c) => [c.toLowerCase(), c]));

/** What a refused Azure request says to Claude Code: the status, a fixed sentence, a safe code and when to retry. */
async function upstreamError(upstream: Response, signal: AbortSignal, read?: string): Promise<Response> {
  const status = upstream.status;
  let body: any;
  if (read !== undefined) { try { body = JSON.parse(read); } catch {} }
  else if (status === 429 || status === 400) {
    try { body = JSON.parse(await readErrorPrefix(upstream.body, 16 * 1024, signal)); } catch {}
  } else await upstream.body?.cancel().catch(() => {});
  const code = safeProviderErrorCode(body);
  const headers = new Headers();
  const retryAt = status === 429 || status >= 500 ? retryAtFromHeaders(upstream.headers) : undefined;
  if (retryAt) headers.set("retry-after", String(Math.max(1, Math.ceil((retryAt - Date.now()) / 1000))));
  // Only Azure codes Tether knows are named, canonically spelt: anything else could be a key's echo.
  const azureCode = typeof body?.error?.code === "string" ? AZURE_ERROR_CODES.get(body.error.code.toLowerCase()) : undefined;
  const message = status === 401 || status === 403 ? "Azure rejected the key. Check Settings, Azure."
    : status === 404 ? "Azure deployment not found. Check Settings, Azure."
    : status === 429 ? `Azure quota or rate limit reached${code ? ` (${code})` : ""}.`
    : `Azure request failed (HTTP ${status}${azureCode ? ` · ${azureCode}` : ""}).`;
  // Claude Code retries 429 and 5xx itself; a quota that won't come back is a hard stop.
  const fatal = code && ["insufficient_quota", "quota_exceeded", "billing_hard_limit_reached", "usage_limit_exceeded"].includes(code);
  return anthropicError(fatal ? 400 : status, message, headers);
}

/** Claude Code's pre-flight token count, answered here: Azure has no count endpoint. About 4 characters a token. */
export function countTokens(body: any): number {
  const text = JSON.stringify([body?.system ?? "", body?.messages ?? [], body?.tools ?? []]);
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * The gateway for one deployment's credential. `/v1/messages` (Foundry's base URL may carry an
 * `/anthropic` prefix, accepted too) goes to the deployment, its model pinned whatever Claude Code
 * asked for; `/v1/messages/count_tokens` is answered locally. Every request reports its cost.
 */
export function azureAnthropicGateway(credential: CredentialSnapshot, report: Report = () => {}, send: typeof fetch = fetch) {
  const { key, endpoint, deployment, pricing } = credential;
  if (credential.source !== "azure" || !key || !endpoint || !deployment) throw new Error("Choose an Azure deployment in Settings, Azure.");
  const pinned: string = deployment;
  const chat = credential.api === "chat";
  // The block as at the process's start, and on again from the next request when the owner turns it on
  // (the credentials file says so; unreadable is on). Turning it off waits for the restart it brings.
  const blocking = () => credential.blockAnthropic !== false || currentlyBlocked(credential.file);

  async function handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname.replace(/^\/anthropic(?=\/)/, "");
    if (req.method !== "POST" || (path !== "/v1/messages" && path !== "/v1/messages/count_tokens")) return anthropicError(404, "Not found.");
    let body: any;
    try { body = await req.json(); } catch { return anthropicError(400, "The request body isn't JSON."); }
    if (path.endsWith("/count_tokens")) return Response.json({ input_tokens: countTokens(body) });
    const block = blocking();
    const blockedConfig = block ? azureBlockReason({ endpoint, deployment, model: pricing?.model }) : undefined;
    if (blockedConfig) return anthropicError(403, blockedConfig);
    const requestId = `azure-${randomUUID()}`;
    let settled = false;
    const settle = (cost: SessionCost) => { if (!settled) { settled = true; report(requestId, cost); } };
    const unknown = () => settle({ estimated: true, complete: false, reasons: ["no-usage"] });
    // Persist an incomplete request first: a crash leaves a partial total, never a falsely whole one.
    report(requestId, { estimated: true, complete: false, reasons: ["no-usage"] });
    const stream = body?.stream === true;
    let upstreamBody: any;
    try {
      upstreamBody = chat ? toChatRequest(body, { deployment: pinned }) : toResponsesRequest(body, { deployment: pinned });
    } catch { settle({ usd: 0, estimated: false, complete: true }); return anthropicError(400, "This request can't be sent to Azure."); }
    upstreamBody.model = pinned;
    if (chat && stream) upstreamBody.stream_options = { ...upstreamBody.stream_options, include_usage: true };
    if (!chat) upstreamBody.store = false;
    const reasoningKey = `${endpoint}|${pinned}`;
    if (!chat) applyReasoningLimit(reasoningKey, upstreamBody);
    else applyChatTokenLimit(reasoningKey, upstreamBody);
    const post = () => send(upstreamUrl(endpoint!, azurePath(credential.api)), {
      method: "POST", headers: upstreamHeaders("azure", key!, { "content-type": "application/json", accept: stream ? "text/event-stream" : "application/json" }),
      body: JSON.stringify(upstreamBody), redirect: "error", signal: req.signal,
    });
    let upstream: Response;
    let read: string | undefined;
    try {
      upstream = await post();
      // Claude Code always asks for thinking; a deployment may refuse its effort, its summary or
      // reasoning at all. Each refusal changes just that, and the request goes again (reasoning.ts).
      // On Chat, gpt-5 and o-series deployments want max_completion_tokens for max_tokens.
      for (let step = 0; step < 3 && upstream.status === 400 && (chat || upstreamBody.reasoning); step++) {
        read = await readErrorPrefix(upstream.body, 16 * 1024, req.signal);
        if (!(chat ? relaxChatTokens(reasoningKey, upstreamBody, read) : relaxReasoning(reasoningKey, upstreamBody, read))) break;
        read = undefined;
        upstream = await post();
      }
    } catch {
      unknown();
      return anthropicError(502, "Azure could not be reached. Check Settings, Azure, and the network.");
    }
    if (!upstream.ok) {
      // Azure bills no request it refused.
      settle({ usd: 0, estimated: false, complete: true });
      return upstreamError(upstream, req.signal, read);
    }
    const price = (usage: unknown) => settle(usage ? (chat ? priceChatCompletion(usage, pricing) : priceResponse("azure", { usage }, { pricing })) : { estimated: true, complete: false, reasons: ["no-usage"] });
    if (!stream || !upstream.body || !(upstream.headers.get("content-type") ?? "").includes("text/event-stream")) {
      let json: any;
      try { json = JSON.parse((await upstream.text()).replaceAll(key!, "[redacted]")); } catch { unknown(); return anthropicError(502, "Azure returned an answer that isn't JSON."); }
      price(json?.usage);
      // Fail closed, as the stream does: an answer that doesn't name its model can't be shown not to be Anthropic's.
      // Fail closed, as the stream does: no model, or a malformed one, isn't passed on.
      const blocked = block ? answerBlocked(answerModel(json)) : undefined;
      if (blocked) return anthropicError(403, blocked);
      try { return Response.json(chat ? toChatMessage(json) : toResponsesMessage(json)); } catch { return anthropicError(502, "Azure returned an error."); }
    }
    let blocked: string | undefined;
    const translator = new (chat ? ChatStream : ResponsesStream)({ onModel: (model: unknown) => { blocked = block ? answerBlocked(typeof model === "string" ? model : null) : undefined; return !blocked; } });
    const reader = upstream.body.pipeThrough(redactStream(key!)).getReader();
    const end = () => price(translator.usage);
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          // A pull must enqueue or close: an upstream record that makes no Anthropic event reads on.
          for (;;) {
            const next = await reader.read();
            const frames = next.done ? translator.finish() : translator.push(next.value);
            if (blocked) {
              // Nothing of an Anthropic model's answer reaches Claude Code: one error, and the stream ends.
              controller.enqueue(sseError(blocked));
              controller.close();
              void reader.cancel().catch(() => {});
              return end();
            }
            for (const frame of frames) controller.enqueue(encoder.encode(frame));
            if (next.done) { end(); controller.close(); return; }
            if (frames.length) return;
          }
        } catch (error) { end(); controller.error(error); }
      },
      async cancel() { end(); await reader.cancel().catch(() => {}); },
    }), { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
  }
  return { handle };
}

/** The capability Claude Code sends: its Foundry API key (`x-api-key`), or a bearer token. */
export function isGatewayCapability(request: Request, token: string): boolean {
  const want = Buffer.from(token);
  const given = [request.headers.get("x-api-key"), request.headers.get("api-key"), request.headers.get("authorization")?.replace(/^Bearer\s+/i, "")];
  return given.some((value) => { const b = Buffer.from(value ?? ""); return b.length === want.length && timingSafeEqual(b, want); });
}

/**
 * A Claude process's private lease on one Azure deployment: a loopback gateway with its own random
 * capability, and the environment that points Claude Code's Foundry provider at it. Every model alias
 * is pinned to the deployment. Closing it stops the gateway; the costs it saw stay readable.
 */
export function claudeAzureLease(credential: CredentialSnapshot, onCost?: (cost: SessionCost & { id: string }) => void) {
  const id = `azure-${randomUUID()}`;
  const ledger = new CostLedger();
  ledger.begin(id, true);
  const gateway = azureAnthropicGateway(credential, (request, cost) => { onCost?.({ id, ...ledger.report(id, request, cost) }); });
  const token = `tether-azure-${randomBytes(32).toString("hex")}`;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 0,
    fetch: (request) => isGatewayCapability(request, token) ? gateway.handle(request) : anthropicError(401, "Unauthorized."),
  });
  const deployment = credential.deployment!;
  let closing: Promise<void> | undefined;
  return {
    helper: "",
    env: {
      CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
      CLAUDE_CODE_USE_FOUNDRY: "1",
      DISABLE_TELEMETRY: "1",
      ANTHROPIC_FOUNDRY_BASE_URL: `http://127.0.0.1:${server.port}`,
      ANTHROPIC_FOUNDRY_API_KEY: token,
      ANTHROPIC_DEFAULT_OPUS_MODEL: deployment,
      ANTHROPIC_DEFAULT_SONNET_MODEL: deployment,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: deployment,
    } as Record<string, string>,
    cost: () => ledger.get(id),
    close() { return closing ??= server.stop(true); },
  };
}
