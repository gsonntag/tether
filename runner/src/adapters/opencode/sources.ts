// OpenCode sessions on Tether-managed sources (SPEC, Credentials and billing safety): each runs on a
// private host of its own (privateHost.ts), `<data>/opencode-keys/<host>/`, which outlives the
// runner like Codex's private app-servers. The person's own OpenCode server (daemon.ts) is never
// reconfigured. Which host a session is on is kept in `<data>/opencode-keys/sessions.json`; a session
// never moves between hosts: a source change carries its history to a new session (sourceCarry).

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BillingSource } from "../../../../shared/credentials";
import type { SessionCost } from "../../../../shared/costs";
import { bedrockEndpoint } from "../../bedrock";
import { childEnv } from "../../childEnv";
import { processStart, survivorStart } from "../../procStart";
import { CostLedger } from "../../costs";
import { CredentialStore, type CredentialSnapshot } from "../../credentials";
import { HARNESS_BINS } from "../detect";
import { OcClient } from "./client";
import { ANTHROPIC_BASE, isOcSource, OPENAI_BASE, type OcSource } from "./gateway";
import { HOST_CONFIG_VERSION, HOST_ID, hostConfigDir, hostHome, hostProvider, keysDir, sourceBilling } from "./hostConfig";
import { gateEnv } from "./toolGate";
export { hostDbs, hostHome, keysDir } from "./hostConfig";

export interface HostRef {
  id: string;
  source: OcSource;
}
interface ServerRecord {
  url: string;
  revision: string;
  version?: number;
  source: OcSource;
  deployment?: string;
}
interface ProcessRecord {
  pid: number;
  birth: string;
  unit?: string;
}

const registryFile = () => join(keysDir(), "sessions.json");

// ---------- which session is on which host ----------

function registry(): Record<string, HostRef> {
  try {
    const r = JSON.parse(readFileSync(registryFile(), "utf8"));
    return r && typeof r === "object" ? r : {};
  } catch {
    return {};
  }
}

/** The host a session is on; undefined: the person's own OpenCode server. */
export function hostOf(nativeId: string): HostRef | undefined {
  const r = registry()[nativeId];
  return r && HOST_ID.test(r.id) && isOcSource(r.source) ? r : undefined;
}

export function rememberHost(nativeId: string, host: HostRef | undefined) {
  mkdirSync(keysDir(), { recursive: true, mode: 0o700 });
  const r = registry();
  if (host) r[nativeId] = host;
  else delete r[nativeId];
  const tmp = `${registryFile()}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(r), { mode: 0o600 });
  renameSync(tmp, registryFile());
}

// ---------- the host process ----------

/** When the process started (procStart.ts: /proc on Linux, ps on macOS); a zombie counts as gone. */
const birthOf = (pid: number): string | undefined => processStart(pid, { zombieGone: true });
const processFile = (id: string) => join(hostHome(id), "process.json");
function processRecord(id: string): ProcessRecord | undefined {
  try {
    const r = JSON.parse(readFileSync(processFile(id), "utf8"));
    return r.pid > 0 && birthOf(r.pid) === r.birth ? r : undefined;
  } catch {
    return undefined;
  }
}
function serverRecord(id: string): ServerRecord | undefined {
  try {
    return JSON.parse(readFileSync(join(hostHome(id), "server.json"), "utf8"));
  } catch {
    return undefined;
  }
}
const password = (id: string) => {
  try {
    return readFileSync(join(hostHome(id), "password"), "utf8").trim();
  } catch {
    return "";
  }
};

/** A running host's endpoint (for the terminal): no request made. */
export function hostEndpoint(id: string): { url: string; passFile: string } | undefined {
  const s = serverRecord(id);
  return s && processRecord(id) ? { url: s.url, passFile: join(hostHome(id), "password") } : undefined;
}

/** A client of a host that's running now; never starts one (discovery, observing a turn). */
export async function existingHost(id: string): Promise<OcClient | undefined> {
  const s = serverRecord(id);
  if (!s || !processRecord(id)) return undefined;
  const c = new OcClient({ url: s.url, password: password(id) });
  return (await c.healthy()) ? c : undefined;
}

export function hostRevision(id: string) {
  const s = processRecord(id) && serverRecord(id);
  return s && (s.version === HOST_CONFIG_VERSION ? s.revision : `legacy:${s.revision}`);
}

async function stopHost(id: string) {
  const r = processRecord(id);
  if (!r) return;
  if (r.unit) {
    const p = Bun.spawn(["systemctl", "--user", "stop", r.unit], { env: childEnv(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const stopped = await Promise.race([p.exited.then((code) => code === 0), Bun.sleep(3000).then(() => false)]);
    if (!stopped) {
      const kill = Bun.spawn(["systemctl", "--user", "kill", "--signal=SIGKILL", r.unit], { env: childEnv(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      await Promise.race([kill.exited, Bun.sleep(1000)]);
    }
    if (p.exitCode === null) p.kill();
  } else {
    try {
      process.kill(-r.pid, "SIGTERM");
    } catch {}
  }
  for (let i = 0; i < 100 && birthOf(r.pid) === r.birth; i++) await Bun.sleep(50);
  if (birthOf(r.pid) === r.birth) throw new Error("This session's private OpenCode host hasn't stopped. Nothing was sent.");
}

const sourceName = (s: BillingSource) => (isOcSource(s) ? sourceBilling(s).label : "OpenCode config");

/** Upstream base for a credential: OpenAI's or Anthropic's API, a deployment's endpoint, Bedrock's. */
export function credentialEndpoint(c: CredentialSnapshot): string | undefined {
  if (c.source === "openai") return OPENAI_BASE();
  if (c.source === "anthropic") return ANTHROPIC_BASE();
  if (c.bedrock) return bedrockEndpoint(c.bedrock.region, "opencode");
  return c.endpoint;
}

/** The models a host lists: the session's, and for Azure and Bedrock every one Tether offers OpenCode. */
function hostModels(c: CredentialSnapshot): string[] {
  if (c.source === "bedrock") return CredentialStore.current?.bedrock()?.models.filter((m) => m.harness === "opencode").map((m) => m.id) ?? (c.deployment ? [c.deployment] : []);
  return c.deployment ? [c.deployment] : [];
}

/** What modules add to a host's OpenCode config (Tether's MCP server), set by tools.ts. */
let extraConfig: () => Record<string, unknown> | undefined = () => undefined;
export function setHostExtra(f: () => Record<string, unknown> | undefined) {
  extraConfig = f;
}

const inFlight = new Map<string, Promise<OcClient>>();

/**
 * The host's client, started if it isn't running. A host running on another credential revision
 * (a rotated key, another deployment) is restarted, only while nothing runs on it.
 */
export function ensureHost(host: HostRef, credential: CredentialSnapshot, model?: string, directory?: string): Promise<OcClient> {
  const had = inFlight.get(host.id);
  if (had) return had.then(() => ensureHost(host, credential, model, directory));
  const p = start(host, credential, model, directory).finally(() => inFlight.get(host.id) === p && inFlight.delete(host.id));
  inFlight.set(host.id, p);
  return p;
}

async function start(host: HostRef, credential: CredentialSnapshot, asked?: string, directory?: string): Promise<OcClient> {
  // A model of the host's provider, named bare ("openai/gpt-x" → "gpt-x"); another provider's isn't the host's.
  const own = `${providerOf(host.source)}/`;
  const model = asked?.startsWith(own) ? asked.slice(own.length) : asked;
  if (credential.source !== host.source) throw new Error(`This OpenCode session is on ${sourceName(host.source)}, not ${sourceName(credential.source)}. Nothing was sent.`);
  const running = await existingHost(host.id);
  if (running && hostRevision(host.id) === credential.revision) return running;
  if (running) {
    const status = directory && await running.req<Record<string, { type: string }>>("GET", "/session/status", { directory, timeoutMs: 4000 }).catch(() => undefined);
    if (!status || Object.values(status).some((s) => s?.type && s.type !== "idle")) throw new Error(`OpenCode is still working with the previous ${sourceName(host.source)} settings. Wait for it to finish. Nothing was sent.`);
    await stopHost(host.id);
  } else if (processRecord(host.id)) {
    throw new Error("This session's private OpenCode host isn't reachable. Nothing was sent.");
  }
  if (!credential.key && !credential.bedrock?.profile) throw new Error(`Set ${sourceName(host.source)} in ${host.source === "azure" ? "Settings, Azure" : host.source === "bedrock" ? "Settings, Bedrock" : "Credentials"} before continuing. Nothing was sent.`);
  const endpoint = credentialEndpoint(credential);
  if (!endpoint) throw new Error("Set the Azure resource in Settings, Azure. Nothing was sent.");
  if (!Bun.which(HARNESS_BINS.opencode)) throw new Error("OpenCode isn't installed on this machine.");
  const home = hostHome(host.id);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  rmSync(join(home, "server.json"), { force: true });
  const argv = [process.execPath, join(import.meta.dir, "privateHost.ts"), home, host.source, host.id, endpoint, Bun.which(HARNESS_BINS.opencode)!, ...(host.source === "bedrock" ? [credential.file ?? "", credential.revision] : [])];
  // Under systemd a scope of its own; elsewhere (macOS) detached in a session of its own (below).
  const unit = survivorStart() === "systemd" ? `tether-oc-key-${host.id}-${randomUUID().slice(0, 8)}.scope` : undefined;
  const command = unit ? ["systemd-run", "--user", "--scope", "--quiet", "--collect", `--unit=${unit}`, ...argv] : argv;
  const models = [...new Set([...(model && !model.includes("/") && model !== "default" ? [model] : []), ...hostModels(credential)])];
  const env: Record<string, string | undefined> = {
    ...childEnv(),
    ...(credential.key && host.source !== "bedrock" ? { TETHER_GATEWAY_KEY: credential.key } : {}),
    ...(credential.pricing ? { TETHER_GATEWAY_PRICING: JSON.stringify(credential.pricing) } : {}),
    ...(credential.deployment ? { TETHER_GATEWAY_DEPLOYMENT: credential.deployment } : {}),
    ...(credential.api ? { TETHER_GATEWAY_API: credential.api } : {}),
    ...(host.source === "azure" ? { TETHER_GATEWAY_BLOCK_ANTHROPIC: credential.blockAnthropic === false ? "0" : "1" } : {}),
    ...(model && !model.includes("/") && model !== "default" ? { TETHER_OC_MODEL: model } : {}),
    TETHER_OC_MODELS: JSON.stringify(models),
    TETHER_OC_REVISION: credential.revision,
    ...(extraConfig() ? { TETHER_OC_EXTRA: JSON.stringify(extraConfig()) } : {}),
    // The runner's tool gates (toolGate.ts): the host only passes them on to its OpenCode server; it
    // never listens itself (the socket is the runner's).
    ...gateEnv(),
  };
  const p = spawn(command[0]!, command.slice(1), { env, detached: true, stdio: "ignore", cwd: home });
  let failed = false;
  p.on("error", () => (failed = true));
  p.unref();
  if (!p.pid) throw new Error("Couldn't start this session's private OpenCode host.");
  writeFileSync(processFile(host.id), JSON.stringify({ pid: p.pid, birth: birthOf(p.pid) ?? "", ...(unit ? { unit } : {}) } satisfies ProcessRecord), { mode: 0o600 });
  const deadline = Date.now() + 18_000;
  while (!failed && birthOf(p.pid) && Date.now() < deadline) {
    // The host publishes this only after its own health check; don't poll the server twice.
    const record = serverRecord(host.id);
    const pass = record && password(host.id);
    if (record && pass) return new OcClient({ url: record.url, password: pass });
    await Bun.sleep(100);
  }
  await stopHost(host.id).catch(() => {});
  throw new Error("Couldn't start this session's private OpenCode host. Nothing was sent.");
}

/**
 * A session's host for a call that needs it now (an import, a title, a delete): the running one
 * as it is, else started again on its source's current credential for the deployment (Azure) or
 * model (Bedrock) it was started for, which its credential revision depends on.
 */
export async function hostServer(host: HostRef): Promise<OcClient> {
  const running = await existingHost(host.id);
  if (running) return running;
  const deployment = serverRecord(host.id)?.deployment;
  const c = CredentialStore.current?.snapshot(host.source, deployment);
  if (!c) throw new Error(`This session's ${sourceName(host.source)} settings aren't there any more.`);
  return ensureHost(host, c, deployment);
}

/** A new host for a source (a new session on it). */
export async function newHost(credential: CredentialSnapshot, model?: string): Promise<{ host: HostRef; client: OcClient }> {
  if (!isOcSource(credential.source)) throw new Error("OpenCode can't use that source.");
  const host: HostRef = { id: randomUUID().replaceAll("-", ""), source: credential.source };
  try {
    return { host, client: await ensureHost(host, credential, model) };
  } catch (e) {
    // Nothing of a host that didn't start is kept.
    await discardHost(host.id).catch(() => {});
    throw e;
  }
}

/** Stops a host whose sessions are all idle (a retired session, a discarded one). Never one at work. */
export async function retireHost(id: string, directory: string): Promise<void> {
  const c = await existingHost(id);
  if (!c) return;
  const status = await c.req<Record<string, { type: string }>>("GET", "/session/status", { directory, timeoutMs: 4000 }).catch(() => undefined);
  if (!status || Object.keys(status).length) return;
  await stopHost(id);
}

/** Removes a host and everything in it (a discarded session's: nothing of it is kept). */
export async function discardHost(id: string): Promise<void> {
  await stopHost(id);
  if (HOST_ID.test(id)) {
    const home = hostHome(id);
    try { chmodSync(hostConfigDir(home), 0o700); } catch {}
    rmSync(home, { recursive: true, force: true });
  }
  const r = registry();
  for (const [k, v] of Object.entries(r)) if (v.id === id) rememberHost(k, undefined);
}

/** The host's API cost so far (its ledger). */
export function hostCost(id: string): SessionCost & { id: string } {
  return { id: `opencode-host:${id}`, ...new CostLedger(join(hostHome(id), "costs.json")).get(id) };
}

/** The provider id a host's sessions use: a bare model (a deployment) belongs to it. */
export const providerOf = (source: OcSource) => hostProvider(source).id;
