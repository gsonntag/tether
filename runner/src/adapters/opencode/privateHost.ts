// A Tether-managed OpenCode server (SPEC, Credentials and billing safety): its own process, outside
// the runner's lifetime, holding a source's key in a loopback gateway (gateway.ts) and running an
// `opencode serve` that knows only that gateway. The server runs on isolated XDG folders under the
// host's home (no auth.json, no config, no data of the person's own OpenCode), without the project's
// own config, and with no provider, Tether or AWS variables in its environment. Its config is a file
// in its own config folder (mode 600): one provider, pointing at the gateway with a random
// capability; Tether's plugin; Tether's MCP server when the peers module runs.
//
//   bun privateHost.ts <home> <source> <host id> <endpoint> <opencode binary> [<credentials file> <revision>]
// Environment: TETHER_GATEWAY_KEY (not for a Bedrock profile), TETHER_GATEWAY_PRICING,
// TETHER_GATEWAY_DEPLOYMENT, TETHER_GATEWAY_API, TETHER_GATEWAY_BLOCK_ANTHROPIC, TETHER_OC_MODEL,
// TETHER_OC_MODELS (JSON list), TETHER_OC_EXTRA (JSON config: Tether's MCP server),
// TETHER_OC_GATE and TETHER_OC_GATE_TOKEN (the runner's tool gates, passed on to the server as they are:
// the host never listens on the runner's socket itself).

import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AzurePricing } from "../../../../shared/azureRates";
import { bedrockGateway } from "../../bedrock";
import { CostLedger } from "../../costs";
import { CredentialStore } from "../../credentials";
import { PROXY_SERVE } from "../codex/privateHost";
import { isOcSource, ocGateway, type OcSource } from "./gateway";
import { HOST_CONFIG_VERSION, hostConfigDir, hostEnv, hostHomeDir, hostProvider, xdgOf } from "./hostConfig";
import { modelCapabilities } from "./modelCapabilities";
import { MODES_PLUGIN, PLUGIN } from "./paths";

/** OpenCode's config for a private host: one provider, at the gateway, and nothing else enabled. */
export function hostConfig(o: { source: OcSource; base: string; bearer: string; model?: string; models: string[]; upstreamModel?: string; api?: "responses" | "chat"; extra?: Record<string, unknown> }) {
  const p = hostProvider(o.source);
  const npm = o.source === "anthropic" ? "@ai-sdk/anthropic" : o.source === "azure" && o.api === "chat" ? "@ai-sdk/openai-compatible" : "@ai-sdk/openai";
  const models = Object.fromEntries(o.models.map((m) => [m, { name: m, ...modelCapabilities(o.source, o.upstreamModel ?? m, o.api) }]));
  const model = o.model ?? o.models[0];
  return {
    $schema: "https://opencode.ai/config.json",
    autoupdate: false,
    share: "disabled",
    enabled_providers: [p.id],
    ...(model ? { model: `${p.id}/${model}`, small_model: `${p.id}/${model}` } : {}),
    provider: { [p.id]: { npm, name: p.name, options: { baseURL: o.base, apiKey: o.bearer }, ...(Object.keys(models).length ? { models } : {}) } },
    plugin: [pathToFileURL(PLUGIN).href, pathToFileURL(MODES_PLUGIN).href],
    ...(o.extra ?? {}),
  };
}

/** The runner's tool gates (opencode/toolGate.ts), as the runner gave them to the host: for its server's plugin. */
export function gateForward(from: Record<string, string | undefined> = process.env): Record<string, string> {
  const gate = from.TETHER_OC_GATE;
  const token = from.TETHER_OC_GATE_TOKEN;
  return gate && token ? { TETHER_OC_GATE: gate, TETHER_OC_GATE_TOKEN: token } : {};
}

export async function servePrivateHost(args = process.argv.slice(2)) {
  const [home, sourceArg, id, endpoint, bin, file, revision] = args;
  if (!home || !id || !endpoint || !bin || !isOcSource(sourceArg)) throw new Error("Invalid private OpenCode launch.");
  const source: OcSource = sourceArg;
  const key = process.env.TETHER_GATEWAY_KEY;
  if (!key && source !== "bedrock") throw new Error("No configured API key for private OpenCode.");
  let pricing: AzurePricing | undefined;
  try {
    pricing = JSON.parse(process.env.TETHER_GATEWAY_PRICING ?? "null") ?? undefined;
  } catch {}
  const deployment = process.env.TETHER_GATEWAY_DEPLOYMENT || undefined;
  const api = process.env.TETHER_GATEWAY_API === "chat" ? "chat" : "responses";
  let models: string[] = [];
  let extra: Record<string, unknown> | undefined;
  try {
    models = JSON.parse(process.env.TETHER_OC_MODELS ?? "[]");
    extra = JSON.parse(process.env.TETHER_OC_EXTRA ?? "null") ?? undefined;
  } catch {}
  const ledger = new CostLedger(join(home, "costs.json"));
  ledger.begin(id, true);
  const report = (request: string, cost: Parameters<CostLedger["report"]>[2]) => {
    try {
      ledger.report(id, request, cost);
    } catch {}
  };
  const bedrockCredential = source === "bedrock" && file && deployment ? new CredentialStore(file).snapshot("bedrock", deployment) : undefined;
  if (source === "bedrock" && (!bedrockCredential || bedrockCredential.revision !== revision)) throw new Error("Bedrock credentials changed before launch.");
  const gateway = ocGateway({
    source,
    ...(key ? { key } : {}),
    endpoint,
    api,
    ...(deployment ? { deployment } : {}),
    ...(pricing ? { pricing } : {}),
    blockAnthropic: process.env.TETHER_GATEWAY_BLOCK_ANTHROPIC !== "0",
    ...(bedrockCredential ? { bedrock: bedrockGateway(bedrockCredential, "opencode", report) } : {}),
    report,
  });
  const server = Bun.serve({ ...PROXY_SERVE, fetch: gateway.fetch });
  const base = `http://127.0.0.1:${server.port}/v1`;
  const xdg = xdgOf(home);
  for (const d of [...Object.values(xdg), hostHomeDir(home)]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const configDir = hostConfigDir(home);
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  chmodSync(configDir, 0o700);
  const configFile = join(configDir, "opencode.json");
  const model = process.env.TETHER_OC_MODEL || deployment;
  writeFileSync(configFile, JSON.stringify(hostConfig({ source, base, bearer: gateway.bearer, model, models, api, upstreamModel: pricing?.model, extra }), null, 2), { mode: 0o600 });
  chmodSync(configFile, 0o600);
  // OpenCode 1.19 installs @opencode-ai/plugin in every writable config directory before loading
  // plugins. Ours are local JS with no npm dependencies. Keep its generated config directory
  // read-only during serve so cold starts don't wait on registry retries or a package-install lock.
  writeFileSync(join(configDir, ".gitignore"), "node_modules\npackage.json\npackage-lock.json\nbun.lock\n.gitignore\n", { mode: 0o600 });
  chmodSync(configDir, 0o500);
  const password = randomBytes(24).toString("base64url");
  writeFileSync(join(home, "password"), `${password}\n`, { mode: 0o600 });
  chmodSync(join(home, "password"), 0o600);
  const port = (() => {
    const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const p = s.port!;
    s.stop(true);
    return p;
  })();
  const oc = spawn(bin, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { env: { ...hostEnv(home, password), ...gateForward() }, stdio: ["ignore", "ignore", "ignore"], cwd: home });
  let ending = false;
  const end = () => {
    if (ending) return;
    ending = true;
    oc.kill("SIGTERM");
    if (oc.exitCode === null && oc.signalCode === null) setTimeout(() => oc.kill("SIGKILL"), 2000).unref();
    server.stop(true);
  };
  process.on("SIGTERM", end);
  process.on("SIGINT", end);
  oc.on("error", () => {
    end();
    process.exitCode = 1;
  });
  oc.on("exit", (code) => {
    end();
    process.exitCode = code ?? 1;
  });
  // Up once it answers: then the runner may connect.
  const deadline = Date.now() + 15_000;
  while (!ending && Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/global/health`, { headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` }, signal: AbortSignal.timeout(2000) });
      if (r.ok && !ending) {
        writeFileSync(join(home, "server.json"), JSON.stringify({ url: `http://127.0.0.1:${port}`, revision: revision ?? process.env.TETHER_OC_REVISION ?? "", version: HOST_CONFIG_VERSION, source, ...(deployment ? { deployment } : {}) }), { mode: 0o600 });
        return;
      }
    } catch {}
    await Bun.sleep(100);
  }
  if (!ending) {
    end();
    throw new Error("OpenCode's private server didn't become healthy within 15 seconds.");
  }
}

if (import.meta.main) await servePrivateHost();
