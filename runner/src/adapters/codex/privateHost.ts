// A private process, outside the runner lifetime: sanitize the provider boundary before any
// upstream error or stream can reach Codex's rollout, logs or tool environment.
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { AzurePricing } from "../../../../shared/azureRates";
import { CostLedger, priceResponse } from "../../costs";
import { spawn } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BEARER_FILE, isApiSource, privateEnvironment, providerConfig, sourceProvider, type ApiSource } from "./sources";
import { upstreamFailure, upstreamHeaders, upstreamUrl } from "./upstream";
import { meterStream, redactStream } from "../../providerStreams";
export { meterStream, redactStream } from "../../providerStreams";
import { bedrockGateway } from "../../bedrock";
import { CredentialStore } from "../../credentials";
import { safeRetryAt } from "../../rateLimit";
import { azureBlockReason, isAnthropicModelId } from "../../../../shared/azurePolicy";
import { answerBlocked, answerModel, anthropicGuardStream } from "../../azure/guard";

/**
 * What Codex asks an Azure provider for: inference and the model list. Remote compaction
 * (`/responses/compact`, older Codex builds; 0.171.0 doesn't) goes only while the block is off: its
 * answer names no model, so it couldn't pass the block.
 */
const AZURE_ROUTES: [string, string][] = [["POST", "/v1/responses"], ["GET", "/v1/models"]];

/** Whether the credentials file says Anthropic models are blocked now. Unreadable: they are. */
export function currentlyBlocked(file?: string): boolean {
  if (!file) return false;
  try { return JSON.parse(readFileSync(file, "utf8"))?.azureSettings?.blockAnthropic !== false; } catch { return true; }
}

/** What Codex gets when Azure answers with an Anthropic model: a failed response, nothing of the answer. */
export const blockedResponseEvent = (reason: string) => new TextEncoder().encode(`event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { id: `blocked-${randomUUID()}`, object: "response", status: "failed", error: { code: "anthropic_blocked", message: reason } } })}\n\n`);

const SAFE_ERROR_CODES = new Map<string, string>([
  ...["rate_limit_error", "rate_limit_exceeded", "rateLimitExceeded", "responseTooManyFailedAttempts", "insufficient_quota", "quota_exceeded", "billing_hard_limit_reached", "usage_limit_exceeded", "unauthorized", "authentication_error", "invalid_api_key"].map((x): [string, string] => [x.toLowerCase(), x]),
]);

/** Read at most max bytes from an untrusted provider error, then cancel the rest. */
export async function readErrorPrefix(body: ReadableStream<Uint8Array> | null, max = 16 * 1024, signal?: AbortSignal, timeoutMs = 1_500): Promise<string> {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { timedOut = true; reject(new Error("Provider error body timed out")); }, timeoutMs);
    timer.unref?.();
  });
  const aborted = signal && new Promise<never>((_, reject) => {
    if (signal.aborted) reject(signal.reason ?? new Error("Request aborted"));
    else {
      onAbort = () => reject(signal.reason ?? new Error("Request aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    while (size < max) {
      const { value, done } = await Promise.race([reader.read(), timeout, ...(aborted ? [aborted] : [])]);
      if (done || !value) break;
      const take = value.subarray(0, max - size);
      chunks.push(take); size += take.length;
      if (take.length !== value.length || size >= max) break;
    }
  } catch (error) {
    if (!timedOut) throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    void reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return new TextDecoder().decode(bytes);
}

export function safeProviderErrorCode(body: any): string | undefined {
  const candidates = [body?.error?.code, body?.error?.type, body?.code, body?.type];
  for (const value of candidates) if (typeof value === "string") {
    const safe = SAFE_ERROR_CODES.get(value.toLowerCase());
    if (safe) return safe;
  }
  // Recognize common quota/billing messages inside the bounded provider body, but return only a
  // canonical code. Provider text (which may echo credentials) never reaches the daemon.
  const message = typeof body?.error?.message === "string" ? body.error.message : typeof body?.message === "string" ? body.message : "";
  if (/\b(?:insufficient|exceeded|out of|over)\s+(?:(?:the|your)\s+)?(?:current\s+)?quota\b|\bquota\s+(?:exceeded|limit|reached)\b|\bbilling\s+(?:hard\s+)?limit\b/i.test(message)) return "insufficient_quota";
  return undefined;
}

export function retryAtFromHeaders(headers: Headers, now = Date.now()): number | undefined {
  const normal = safeRetryAt(headers.get("retry-after"), now);
  if (normal) return normal;
  const ms = headers.get("retry-after-ms");
  if (!ms || !/^\d+(?:\.\d+)?$/.test(ms.trim())) return undefined;
  const at = now + Number(ms.trim());
  return Number.isFinite(at) && at > now ? at : undefined;
}

/** A deployment's pricing applies only to requests naming that deployment. */
export function deploymentPricing(pricing: AzurePricing | undefined, deployment: string | undefined, request?: string): AzurePricing | undefined {
  if (!pricing || !deployment) return pricing;
  try { return JSON.parse(request ?? "").model === deployment ? pricing : undefined; } catch { return undefined; }
}

// No idle timeout, for every source: Bun's default (10s) closes a streamed response whenever
// the provider goes quiet that long, as Azure does while it reasons, and Codex then reports
// "stream disconnected before completion: error decoding response body". Codex's own stream
// idle timeout decides when a silent stream has failed.
export const PROXY_SERVE = { hostname: "127.0.0.1", port: 0, idleTimeout: 0 } as const;

/**
 * The private home's config.toml, rewritten at every host start. No plugins: Codex's curated-plugin
 * sync would otherwise clone a 120 MB catalog into the home's .tmp at every start (homes.ts), and
 * Tether's threads use none.
 */
export function privateHostConfig(source: ApiSource, config: Record<string, unknown>, model?: string, bedrock = false): string {
  const provider = sourceProvider(source);
  const excluded = ["TETHER_*", "OPENAI_*", "AZURE_*", "CODEX_*", "ANTHROPIC_*", ...(bedrock ? ["AWS_*"] : [])];
  const lines = [
    `model_provider=${JSON.stringify(provider)}`, `model=${JSON.stringify(model ?? "gpt-6-luna")}`, 'model_reasoning_effort="low"', 'check_for_update_on_startup=false',
    '[history]', 'persistence="none"', '[features]', 'shell_snapshot=false', 'plugins=false',
    '[shell_environment_policy]', 'inherit="core"', `exclude=${JSON.stringify(excluded)}`,
    `[model_providers.${provider}]`,
    ...Object.entries(config).filter(([k]) => k.startsWith(`model_providers.${provider}.`)).map(([k,v]) => `${k.split(".").at(-1)}=${typeof v === "string" ? JSON.stringify(v) : String(v)}`),
  ];
  return lines.join("\n") + "\n";
}

export async function servePrivateHost(args = process.argv.slice(2)) {
  const [home, projectPath, sourceArg, endpoint, id, bin, file, revision, model] = args;
  if (!home || !projectPath || !endpoint || !id || !bin || !isApiSource(sourceArg)) throw new Error("Invalid private Codex launch.");
  const source: ApiSource = sourceArg;
  const key = process.env.TETHER_GATEWAY_KEY;
  if (!key && source !== "bedrock") throw new Error("No configured API key for private Codex.");
  let pricing: AzurePricing | undefined;
  try { pricing = JSON.parse(process.env.TETHER_GATEWAY_PRICING ?? "null") ?? undefined; } catch {}
  // Azure: the deployment the pricing is for. A request naming another isn't priced with it.
  const deployment = process.env.TETHER_GATEWAY_DEPLOYMENT || undefined;
  // Settings, Azure: on unless the runner said it's off, and on again from the next request when the
  // owner turns it on (the credentials file says so; unreadable is on). Turning it off waits for the
  // restart its new revision brings.
  const blockAtStart = source === "azure" && process.env.TETHER_GATEWAY_BLOCK_ANTHROPIC !== "0";
  const settingsFile = process.env.TETHER_GATEWAY_FILE || undefined;
  const blockAnthropic = () => source === "azure" && (blockAtStart || currentlyBlocked(settingsFile));
  const ledger = new CostLedger(join(home, "costs.json"));
  ledger.begin(id, true);
  const bedrockCredential = source === "bedrock" && file && model ? new CredentialStore(file).snapshot("bedrock", model) : undefined;
  if (source === "bedrock" && (!bedrockCredential || bedrockCredential.revision !== revision)) throw new Error("Bedrock credentials changed before launch.");
  const bedrock = bedrockCredential && bedrockGateway(bedrockCredential, "codex", (request, cost) => ledger.report(id, request, cost));
  // A local capability; never the upstream credential. Random, never derived from the session id:
  // the id is on this process's command line, which every local user can read, and the proxy
  // listens on a loopback port every local user can reach. The TUI reads it from the private home.
  const bearer = `tether-private-${randomBytes(32).toString("hex")}`;
  writeFileSync(join(home, BEARER_FILE), bearer, { mode: 0o600 });
  chmodSync(join(home, BEARER_FILE), 0o600);
  const server = Bun.serve({
    ...PROXY_SERVE,
    async fetch(req) {
      const given = Buffer.from(req.headers.get("authorization") ?? ""), want = Buffer.from(`Bearer ${bearer}`);
      if (given.length !== want.length || !timingSafeEqual(given, want)) return new Response("Unauthorized", { status: 401 });
      const url = new URL(req.url);
      if (!url.pathname.startsWith("/v1/")) return new Response("Not found", { status: 404 });
      if (bedrock) return bedrock.handle(req, url.pathname.slice(3));
      // Azure: only what Codex asks a provider for. Anything else never leaves this host.
      // Remote compaction (older Codex builds) only while the block is off: its answer names no model.
      const compact = req.method === "POST" && url.pathname === "/v1/responses/compact" && !blockAnthropic();
      if (source === "azure" && !compact && !AZURE_ROUTES.some(([method, path]) => req.method === method && url.pathname === path)) return Response.json({ error: { message: "Not a route Codex uses on Azure.", type: "invalid_request_error" } }, { status: 404 });
      const headers = upstreamHeaders(source, key!, req.headers);
      // Inference, and remote compaction (it runs the model too): each priced.
      const inference = req.method === "POST" && (url.pathname.endsWith("/responses") || url.pathname.endsWith("/responses/compact"));
      const requestId = `request-${randomUUID()}`;
      const unknown = () => { if (inference) ledger.report(id, requestId, { estimated: true, complete: false, reasons: ["no-usage"] }); };
      try {
        // Persist an incomplete request before forwarding. A host crash or failed cost write
        // can leave a partial total, never a falsely complete one.
        if (inference) unknown();
        // Whole, for pricing: bytes, because only the upstream has to understand them.
        const pinned = source === "azure" && req.method === "POST" && !!deployment;
        let sent = inference || pinned ? await req.arrayBuffer() : undefined;
        // Azure inference (and compaction) goes to the deployment this host was started for, whatever model it names.
        if (pinned) {
          let body: any;
          try { body = JSON.parse(new TextDecoder().decode(sent)); } catch {}
          if (!body || typeof body !== "object") { if (inference) ledger.report(id, requestId, { usd: 0, estimated: false, complete: true }); return Response.json({ error: { message: "The request isn't JSON.", type: "invalid_request_error" } }, { status: 400 }); }
          body.model = deployment;
          sent = new TextEncoder().encode(JSON.stringify(body)).buffer as ArrayBuffer;
        }
        const target = upstreamUrl(endpoint, url.pathname.slice(3) + url.search);
        const blocking = blockAnthropic();
        if (blocking) {
          let model: unknown;
          try { model = sent && JSON.parse(new TextDecoder().decode(sent)).model; } catch {}
          const reason = azureBlockReason({ endpoint: target, deployment: typeof model === "string" ? model : undefined });
          if (reason) {
            if (inference) ledger.report(id, requestId, { usd: 0, estimated: false, complete: true });
            return Response.json({ error: { message: reason, type: "invalid_request_error", code: "anthropic_blocked" } }, { status: 403 });
          }
        }
        const upstream = await fetch(target, { method: req.method, headers, body: sent ?? req.body, redirect: "error", signal: req.signal, timeout: false });
        if (!upstream.ok) {
          // Providers sometimes repeat a partly masked key in auth errors. Do not forward any
          // provider error body or headers into native logs, even when the full key is absent.
          if (inference && (upstream.status === 401 || upstream.status === 403)) ledger.report(id, requestId, { usd: 0, estimated: false, complete: true });
          let providerError: any;
          if (upstream.status === 429) {
            const prefix = await readErrorPrefix(upstream.body, 16 * 1024, req.signal);
            try { providerError = JSON.parse(prefix); } catch {}
          } else await upstream.body?.cancel().catch(() => {});
          const message = upstreamFailure(source, upstream.status);
          const code = upstream.status === 429 ? safeProviderErrorCode(providerError) : undefined;
          const retryAt = upstream.status === 429 ? retryAtFromHeaders(upstream.headers) : undefined;
          const headers = new Headers();
          if (retryAt) {
            const ms = Math.max(1, retryAt - Date.now());
            headers.set("retry-after", String(Math.max(1, Math.ceil(ms / 1000))));
            headers.set("retry-after-ms", String(ms));
          }
          const fatal = code && ["insufficient_quota", "quota_exceeded", "billing_hard_limit_reached", "usage_limit_exceeded", "unauthorized", "authentication_error", "invalid_api_key"].includes(code.toLowerCase());
          return Response.json({ error: { message, type: upstream.status === 429 && !fatal ? "rate_limit_error" : "api_error", ...(code ? { code } : {}), ...(retryAt ? { retry_at: retryAt } : {}) } }, { status: upstream.status, headers });
        }
        const out = new Headers(upstream.headers);
        for (const h of ["content-length", "content-encoding", "transfer-encoding", "connection"]) out.delete(h);
        for (const [h,v] of out) if (h.includes(key!)) out.delete(h); else out.set(h, v.replaceAll(key!, "[redacted]"));
        let body = upstream.body?.pipeThrough(redactStream(key!));
        if (blocking && body) {
          if ((upstream.headers.get("content-type") ?? "").includes("text/event-stream")) body = body.pipeThrough(anthropicGuardStream(blockedResponseEvent));
          else {
            const text = await new Response(body).text();
            let json: any;
            try { json = JSON.parse(text); } catch {}
            // The model list names no answering model: it goes through without Anthropic's.
            if (req.method === "GET" && url.pathname === "/v1/models") {
              const data = Array.isArray(json?.data) ? json.data.filter((m: any) => typeof m?.id === "string" && !isAnthropicModelId(m.id)) : [];
              return Response.json({ ...(json && typeof json === "object" ? json : {}), object: "list", data }, { status: upstream.status });
            }
            const reason = answerBlocked(answerModel(json));
            if (reason) {
              // Billed, maybe, but its text never reaches Codex.
              if (inference) ledger.report(id, requestId, priceResponse("azure", json, { pricing: deploymentPricing(pricing, deployment, sent && new TextDecoder().decode(sent)) }));
              return Response.json({ error: { message: reason, type: "invalid_request_error", code: "anthropic_blocked" } }, { status: 403 });
            }
            body = new Response(text).body!;
          }
        }
        // A whole JSON answer (compaction's): priced from its usage as it is.
        if (inference && upstream.ok && body && !(upstream.headers.get("content-type") ?? "").includes("text/event-stream")) {
          const text = await new Response(body).text();
          let json: any;
          try { json = JSON.parse(text); } catch {}
          const request = sent && new TextDecoder().decode(sent);
          ledger.report(id, requestId, priceResponse(source === "azure" ? "azure" : "openai", json, { pricing: deploymentPricing(pricing, deployment, request), request }));
          return new Response(text, { status: upstream.status, headers: out });
        }
        if (inference && upstream.ok && body) body = body.pipeThrough(meterStream((response) => {
          const request = sent && new TextDecoder().decode(sent);
          const cost = priceResponse(source === "azure" ? "azure" : "openai", response, { pricing: deploymentPricing(pricing, deployment, request), request });
          ledger.report(id, typeof response?.id === "string" ? response.id : requestId, cost);
          if (typeof response?.id === "string") ledger.report(id, requestId, { usd: 0, estimated: false, complete: true });
        }, unknown));
        return new Response(body, { status: upstream.status, headers: out });
      } catch { unknown(); return Response.json({ error: { message: "The configured API source could not be reached.", type: "connection_error" } }, { status: 502 }); }
    },
  });
  const proxyBase = `http://127.0.0.1:${server.port}/v1`;
  const provider = sourceProvider(source);
  const config = providerConfig(source, proxyBase);
  // OpenAI's upstream is fixed; the host, not this config, owns the actual remote endpoint.
  config[`model_providers.${provider}.base_url`] = proxyBase;
  writeFileSync(join(home, "config.toml"), privateHostConfig(source, config, model, !!bedrock), { mode: 0o600 });
  chmodSync(join(home, "config.toml"), 0o600);
  writeFileSync(join(home, "source.json"), JSON.stringify({ endpoint, proxyBase, ...(pricing ? { pricing } : {}) }), { mode: 0o600 });
  const env = privateEnvironment(home, bearer, source);
  delete env.TETHER_GATEWAY_KEY;
  delete env.TETHER_GATEWAY_PRICING;
  delete env.TETHER_GATEWAY_DEPLOYMENT;
  const codex = spawn(bin, ["app-server", "--listen", `unix://${join(home, "s")}`], { env, stdio: "ignore", cwd: projectPath });
  let ending = false;
  const end = () => { if (ending) return; ending = true; codex.kill("SIGTERM"); server.stop(true); };
  process.on("SIGTERM", end); process.on("SIGINT", end);
  codex.on("error", () => { end(); process.exitCode = 1; });
  codex.on("exit", (code) => { end(); process.exitCode = code ?? 1; });
}
if (import.meta.main) await servePrivateHost();
