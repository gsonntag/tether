// The shared `opencode serve` (SPEC §6): one server for every live OpenCode session on the person's
// own OpenCode config and auth, kept running across runner restarts (capabilities.persistent), as
// Codex's daemon is. Tether starts it on 127.0.0.1 with a random password that is never on a
// command line: it goes in the server's environment and in a mode-600 file
// (`<data>/opencode-daemon.pass`, read by `opencode attach` in the terminal). Where it listens is in
// `<data>/opencode-daemon.json`; a runner that starts again finds it there and joins it if it answers.
//
// Tether adds to the person's config without touching their files: a config file of its own
// (`<data>/opencode-daemon.config.json`, mode 600, named by OPENCODE_CONFIG, which OpenCode merges
// over their global config), or, when they set OPENCODE_CONFIG themselves, merged into
// OPENCODE_CONFIG_CONTENT. What it adds: no self-update, Tether's plugin (plugin/tether.js), and what
// modules add (Tether's MCP server, SPEC §9a), whose token so stays out of the server's environment.
// A server started with other additions is replaced, but only while nothing runs on it.

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { childEnv } from "../../childEnv";
import { DATA_DIR } from "../../credentials";
import { HARNESS_BINS } from "../detect";
import { OcClient, type OcEndpoint } from "./client";
import { PLUGIN } from "./paths";

const START_MS = 60_000;

export const daemonFiles = (dir = DATA_DIR) => ({ info: join(dir, "opencode-daemon.json"), pass: join(dir, "opencode-daemon.pass"), log: join(dir, "opencode-daemon.log"), config: join(dir, "opencode-daemon.config.json") });

/** What modules add to OpenCode's config for the shared server (Tether's MCP server, its plugin). */
const additions = new Map<string, Record<string, unknown>>();
export function addConfig(key: string, config: Record<string, unknown> | undefined) {
  if (config) additions.set(key, config);
  else additions.delete(key);
}

/** Merges `b` over `a`, objects key by key, arrays joined. */
export function merge(a: any, b: any): any {
  if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b];
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const out: any = { ...a };
    for (const [k, v] of Object.entries(b)) out[k] = k in out ? merge(out[k], v) : v;
    return out;
  }
  return b;
}

/** What Tether adds to OpenCode's config: no self-update, its plugin, and what modules add. */
export function tetherConfig(): Record<string, unknown> {
  let c: any = { autoupdate: false, plugin: [`file://${PLUGIN}`] };
  for (const key of [...additions.keys()].sort()) c = merge(c, additions.get(key));
  return c;
}

/** Tether's additions merged into the person's own OPENCODE_CONFIG_CONTENT (when OPENCODE_CONFIG is theirs). */
export function configContent(env: Record<string, string | undefined> = process.env): string {
  let own: any = {};
  try {
    own = env.OPENCODE_CONFIG_CONTENT ? JSON.parse(env.OPENCODE_CONFIG_CONTENT) : {};
  } catch {}
  return JSON.stringify(merge(own, tetherConfig()));
}

/** How the server gets Tether's additions: its own file, unless the person names one in OPENCODE_CONFIG. */
function configEnv(dir = DATA_DIR): Record<string, string> {
  if (process.env.OPENCODE_CONFIG) return { OPENCODE_CONFIG_CONTENT: configContent() };
  const file = daemonFiles(dir).config;
  writeFileSync(file, JSON.stringify(tetherConfig(), null, 2), { mode: 0o600 });
  chmodSync(file, 0o600);
  return { OPENCODE_CONFIG: file };
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** How the server is started. Under systemd, in a scope of its own, so a runner restart doesn't stop it (as Codex's daemon). */
export function serveArgv(port: number, env: Record<string, string | undefined> = process.env, hasSystemdRun = !!Bun.which("systemd-run")): string[] {
  const argv = [HARNESS_BINS.opencode, "serve", "--hostname", "127.0.0.1", "--port", String(port)];
  if (!env.INVOCATION_ID || !hasSystemdRun) return argv;
  return ["systemd-run", "--user", "--scope", "--quiet", "--collect", `--unit=tether-opencode-${Date.now()}`, ...argv];
}

interface Info {
  url: string;
  pid?: number;
  config: string;
  startedAt: number;
}

function readInfo(dir = DATA_DIR): (Info & { password: string }) | undefined {
  const f = daemonFiles(dir);
  try {
    const info = JSON.parse(readFileSync(f.info, "utf8")) as Info;
    const password = readFileSync(f.pass, "utf8").trim();
    return typeof info?.url === "string" && password ? { ...info, password } : undefined;
  } catch {
    return undefined;
  }
}

async function freePort(): Promise<number> {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = s.port!;
  s.stop(true);
  return port;
}

let current: OcClient | undefined;
let starting: Promise<OcClient> | undefined;
/** Tests: a server of their own instead of the real one. */
let override: OcEndpoint | undefined;
export function setDaemonForTests(endpoint: OcEndpoint | undefined) {
  override = endpoint;
  current?.close();
  current = undefined;
  starting = undefined;
}

/** The server's endpoint as written down, for the terminal (no request made). */
export function knownEndpoint(): { url: string; passFile: string } | undefined {
  if (override) return { url: override.url, passFile: "" };
  const info = readInfo();
  return info ? { url: info.url, passFile: daemonFiles().pass } : undefined;
}

/** The shared server's client, joining the running server or starting one. */
export function daemon(): Promise<OcClient> {
  if (current && !current.closed) return Promise.resolve(current);
  starting ??= connect().finally(() => (starting = undefined));
  return starting;
}

/** Forgets the client (the server stopped): the next call joins or starts it again. */
export function dropDaemon(c: OcClient) {
  if (current !== c) return;
  c.close();
  current = undefined;
}

async function connect(): Promise<OcClient> {
  if (override) return (current = new OcClient(override));
  const config = JSON.stringify(tetherConfig());
  const known = readInfo();
  if (known) {
    const c = new OcClient(known);
    if (await c.healthy()) {
      // Started with other additions: replaced while nothing runs on it, else joined as it is.
      if (known.config === hash(config) || (await busyAnywhere(c))) return (current = c);
      await stopServer(known.pid);
    }
  }
  return (current = await start(config));
}

/** Whether any session runs a turn on the server. */
async function busyAnywhere(c: OcClient): Promise<boolean> {
  const s = await c.req<Record<string, { type: string }>>("GET", "/session/status").catch(() => ({}));
  return Object.values(s ?? {}).some((x) => x?.type && x.type !== "idle");
}

async function stopServer(pid: number | undefined) {
  if (!pid) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  for (let i = 0; i < 20; i++) {
    await Bun.sleep(100);
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
  }
}

async function start(config: string): Promise<OcClient> {
  // `config` is what the hash covers; configEnv writes the same additions where the server reads them.
  if (!Bun.which(HARNESS_BINS.opencode)) throw new Error("OpenCode isn't installed on this machine.");
  const f = daemonFiles();
  mkdirSync(DATA_DIR, { recursive: true });
  const password = randomBytes(24).toString("base64url");
  writeFileSync(f.pass, `${password}\n`, { mode: 0o600 });
  chmodSync(f.pass, 0o600);
  const port = await freePort();
  const proc = Bun.spawn(serveArgv(port), {
    cwd: homedir(),
    env: childEnv({ OPENCODE_SERVER_PASSWORD: password, OPENCODE_DISABLE_AUTOUPDATE: "1", ...configEnv(), OPENCODE_CLIENT: "tether" }),
    stdin: "ignore",
    stdout: Bun.file(f.log),
    stderr: Bun.file(f.log),
  });
  proc.unref();
  const endpoint = { url: `http://127.0.0.1:${port}`, password };
  const c = new OcClient(endpoint);
  const deadline = Date.now() + START_MS;
  while (!(await c.healthy(2000))) {
    if (proc.exitCode !== null || Date.now() > deadline) {
      proc.kill();
      let tail = "";
      try {
        tail = existsSync(f.log) ? readFileSync(f.log, "utf8").trim().split("\n").slice(-3).join(" ") : "";
      } catch {}
      throw new Error(`OpenCode's server didn't start${tail ? `: ${tail.slice(0, 300)}` : "."}`);
    }
    await Bun.sleep(250);
  }
  writeFileSync(f.info, JSON.stringify({ url: endpoint.url, pid: proc.pid, config: hash(config), startedAt: Date.now() } satisfies Info), { mode: 0o600 });
  return c;
}
