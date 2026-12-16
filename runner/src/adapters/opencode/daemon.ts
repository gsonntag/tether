// The shared `opencode serve` (SPEC §6): one server for every live OpenCode session on the person's
// own OpenCode config and auth, kept running across runner restarts (capabilities.persistent), as
// Codex's daemon is. Tether starts it on 127.0.0.1 with a random password that is never on a
// command line: it goes in the server's environment and in a mode-600 file
// (`<data>/opencode-daemon.pass`, read by `opencode attach` in the terminal). Where it listens is in
// `<data>/opencode-daemon.json`; a runner that starts again finds it there and joins it if it answers.
//
// Tether adds to the person's config without touching their files: a config file of its own
// (`<data>/opencode-daemon.config.json`, mode 600, named by OPENCODE_CONFIG, which OpenCode merges
// over their global config and under a project's own), or, when they set OPENCODE_CONFIG themselves,
// merged into OPENCODE_CONFIG_CONTENT. What it adds: no self-update, Tether's plugin
// (plugin/tether.js), and what modules add (Tether's MCP server, SPEC §9a), whose token so stays out
// of the server's environment. A server started with other additions is replaced, but only while
// nothing is known to run on it.
//
// The written-down server is trusted only when it's still the process Tether started: the same
// PID, started at the same time, `opencode serve` on that port, and the one listening there
// (proc.ts). Until then no request (and so no password) goes to the port, and no signal to the PID.
//
// A second server, "side", runs side chats and one-shot asks (SPEC §16a): OpenCode keeps "Always"
// approvals in its process's memory and lets them win over a session's own rules (probed on
// 1.19.6: an Always for an MCP resource given in one session let a side chat on the same server
// read it despite its deny), so what must stay read-only runs where nobody approves anything. It
// starts on the person's config without Tether's additions (no tools of Tether's to offer there).

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { childEnv } from "../../childEnv";
import { DATA_DIR } from "../../credentials";
import { gateEnv } from "./toolGate";
import { HARNESS_BINS } from "../detect";
import { OcClient, type OcEndpoint } from "./client";
import { recentDirectories } from "./db";
import { MODES_PLUGIN, PLUGIN } from "./paths";
import { isServer, processStart, type ServerId } from "./proc";
import { survivorStart } from "../../procStart";

const START_MS = 60_000;
export { MODES_PLUGIN } from "./paths";

/** "main": live sessions; "side": side chats and one-shot asks, apart from any approval (see the top). */
export type DaemonKind = "main" | "side";
const STEM: Record<DaemonKind, string> = { main: "opencode-daemon", side: "opencode-side" };

export const daemonFiles = (dir = DATA_DIR, kind: DaemonKind = "main") => ({ info: join(dir, `${STEM[kind]}.json`), pass: join(dir, `${STEM[kind]}.pass`), log: join(dir, `${STEM[kind]}.log`), config: join(dir, `${STEM[kind]}.config.json`) });

/** What modules add to OpenCode's config for the shared server (Tether's MCP server, its plugin). */
const additions = new Map<string, Record<string, unknown>>();
export function addConfig(key: string, config: Record<string, unknown> | undefined) {
  if (config) additions.set(key, config);
  else additions.delete(key);
}

/** Merges `b` over `a`, objects key by key, arrays joined. */
function merge(a: any, b: any): any {
  if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b];
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const out: any = { ...a };
    for (const [k, v] of Object.entries(b)) out[k] = k in out ? merge(out[k], v) : v;
    return out;
  }
  return b;
}

/** What Tether adds to OpenCode's config: no self-update, its plugin, and (main server) what modules add. */
export function tetherConfig(kind: DaemonKind = "main"): Record<string, unknown> {
  // Always both plugins: Tether's (sessions of its tools, secrets out of shells) and its modes' (a
  // subagent runs under its parent's mode, plugin/tetherModes.js).
  let c: any = { autoupdate: false, plugin: [pathToFileURL(PLUGIN).href, pathToFileURL(MODES_PLUGIN).href] };
  if (kind === "main") for (const key of [...additions.keys()].sort()) c = merge(c, additions.get(key));
  return c;
}

/** Tether's additions merged into the person's own OPENCODE_CONFIG_CONTENT (when OPENCODE_CONFIG is theirs). */
export function configContent(env: Record<string, string | undefined> = process.env, kind: DaemonKind = "main"): string {
  let own: any = {};
  try {
    own = env.OPENCODE_CONFIG_CONTENT ? JSON.parse(env.OPENCODE_CONFIG_CONTENT) : {};
  } catch {}
  return JSON.stringify(merge(own, tetherConfig(kind)));
}

/** How a server gets Tether's additions: a file of Tether's, unless the person names one in OPENCODE_CONFIG. */
function configEnv(kind: DaemonKind): Record<string, string> {
  if (process.env.OPENCODE_CONFIG) return { OPENCODE_CONFIG_CONTENT: configContent(process.env, kind) };
  const file = daemonFiles(DATA_DIR, kind).config;
  writeFileSync(file, JSON.stringify(tetherConfig(kind), null, 2), { mode: 0o600 });
  chmodSync(file, 0o600);
  return { OPENCODE_CONFIG: file };
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/**
 * How the server is started. Under systemd, in a scope of its own, so a runner restart doesn't stop
 * it (as Codex's daemon); elsewhere (macOS) detached in a session of its own (start, `serveDetached`).
 */
export function serveArgv(port: number, env: Record<string, string | undefined> = process.env, hasSystemdRun = !!Bun.which("systemd-run")): string[] {
  const argv = [HARNESS_BINS.opencode, "serve", "--hostname", "127.0.0.1", "--port", String(port)];
  if (survivorStart(env, hasSystemdRun) === "detached") return argv;
  return ["systemd-run", "--user", "--scope", "--quiet", "--collect", `--unit=tether-opencode-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, ...argv];
}

interface Info {
  url: string;
  pid?: number;
  /** the process's own start time (proc.ts), so a recycled PID isn't taken for it */
  pidStart?: string;
  config: string;
  startedAt: number;
}

function readInfo(kind: DaemonKind = "main", dir = DATA_DIR): (Info & { password: string }) | undefined {
  const f = daemonFiles(dir, kind);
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

const current = new Map<DaemonKind, OcClient>();
const starting = new Map<DaemonKind, Promise<OcClient>>();
/** Tests: a server of their own instead of the real one (both kinds). */
let override: OcEndpoint | undefined;
export function setDaemonForTests(endpoint: OcEndpoint | undefined) {
  override = endpoint;
  for (const c of current.values()) c.close();
  current.clear();
  starting.clear();
}

/** The main server's endpoint as written down, for the terminal (no request made). */
export function knownEndpoint(): { url: string; passFile: string } | undefined {
  if (override) return { url: override.url, passFile: "" };
  const info = readInfo();
  return info ? { url: info.url, passFile: daemonFiles().pass } : undefined;
}

/** A server's client, joining the running server or starting one. */
export function daemon(kind: DaemonKind = "main"): Promise<OcClient> {
  const c = current.get(kind);
  if (c && !c.closed) return Promise.resolve(c);
  let s = starting.get(kind);
  if (!s) {
    s = connect(kind).finally(() => starting.delete(kind));
    starting.set(kind, s);
  }
  return s;
}

/**
 * The running server's client, never starting, replacing or stopping one (stopAll): the joined one,
 * else the written-down one when it is still the process Tether started (proc.ts) and answers.
 */
export async function existingDaemon(kind: DaemonKind = "main"): Promise<OcClient | undefined> {
  if (override) return new OcClient(override);
  const c = current.get(kind);
  if (c && !c.closed) return c;
  const known = readInfo(kind);
  const id = known && serverOf(known);
  if (!known || !id || !(await isServer(id))) return undefined;
  const fresh = new OcClient(known);
  return (await fresh.healthy(3000)) ? fresh : undefined;
}

/** Forgets the client (the server stopped): the next call joins or starts it again. */
export function dropDaemon(c: OcClient) {
  for (const [kind, had] of current)
    if (had === c) {
      c.close();
      current.delete(kind);
    }
}

/** The server as written down, when it's the one Tether started (proc.ts); its port and PID otherwise belong to someone else. */
function serverOf(info: Info): ServerId | undefined {
  const port = Number(new URL(info.url).port);
  return info.pid && info.pidStart && port ? { pid: info.pid, start: info.pidStart, port } : undefined;
}

/** Health checks before a server that is still ours (by its process) is taken for hung: it may be busy starting an instance. */
const HEALTH_TRIES = [3000, 10_000, 20_000];

async function connect(kind: DaemonKind): Promise<OcClient> {
  const keep = (c: OcClient) => (current.set(kind, c), c);
  if (override) return keep(new OcClient(override));
  // What the hash covers: Tether's additions (configEnv writes them where the server reads them).
  const config = JSON.stringify(tetherConfig(kind));
  const known = readInfo(kind);
  const id = known && serverOf(known);
  if (known && id && (await isServer(id))) {
    const c = new OcClient(known);
    let healthy = false;
    for (const ms of HEALTH_TRIES) if ((healthy = await c.healthy(ms))) break;
    if (healthy) {
      // Started with other additions: replaced only while nothing is known to run on it, else joined as it is.
      if (known.config === hash(config) || (await busyAnywhere(c, liveFolders[kind]))) return keep(c);
    }
    c.close();
    // Hung, or to be replaced: it goes before another starts (two of Tether's would serve one store at once).
    await stopServer(id);
  }
  return keep(await start(config, kind));
}

/** How far back a folder's activity makes it one to ask about (a turn waiting on a person writes nothing). */
const BUSY_LOOKBACK_MS = 24 * 3600_000;
const BUSY_MAX_FOLDERS = 40;

/**
 * Whether any session may be running a turn on the server. Its status route answers for one
 * folder's instance only, so every folder with recent sessions (from OpenCode's store) and every
 * folder Tether has a live session in is asked; anything unknown (a failed answer, too many
 * folders, an unreadable store) counts as busy, and the server is kept.
 */
export async function busyAnywhere(c: OcClient, folders: Iterable<string> = liveFolders.main): Promise<boolean> {
  let dirs: string[];
  try {
    dirs = [...new Set([...recentDirectories(Date.now() - BUSY_LOOKBACK_MS), ...folders])].filter((d) => existsSync(d));
  } catch {
    return true;
  }
  if (dirs.length > BUSY_MAX_FOLDERS) return true;
  const deadline = Date.now() + 6000;
  try {
    for (let i = 0; i < dirs.length; i += 4) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return true;
      const statuses = await Promise.all(dirs.slice(i, i + 4).map((directory) =>
        c.req<Record<string, { type?: string }>>("GET", "/session/status", { directory, timeoutMs: remaining })));
      if (statuses.some((s) => !s || typeof s !== "object" || Object.values(s).some((x) => x?.type && x.type !== "idle"))) return true;
    }
  } catch {
    return true;
  }
  return false;
}

/** The folders Tether's live sessions are in, by server (the driver adds each). */
export const liveFolders: Record<DaemonKind, Set<string>> = { main: new Set(), side: new Set() };

/** Stops the server Tether started (TERM, then KILL), checking before each signal that the PID is still it. Throws if it won't go. */
async function stopServer(id: ServerId) {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (!(await isServer(id, { listening: false }))) return;
    try {
      process.kill(id.pid, signal);
    } catch {
      return;
    }
    for (let i = 0; i < 30; i++) {
      await Bun.sleep(100);
      if (!(await isServer(id, { listening: false }))) return;
    }
  }
  throw new Error(`OpenCode's server (PID ${id.pid}) doesn't stop, so another can't start beside it.`);
}

async function start(config: string, kind: DaemonKind): Promise<OcClient> {
  if (!Bun.which(HARNESS_BINS.opencode)) throw new Error("OpenCode isn't installed on this machine.");
  const f = daemonFiles(DATA_DIR, kind);
  mkdirSync(DATA_DIR, { recursive: true });
  const password = randomBytes(24).toString("base64url");
  writeFileSync(f.pass, `${password}\n`, { mode: 0o600 });
  chmodSync(f.pass, 0o600);
  const port = await freePort();
  const proc = Bun.spawn(serveArgv(port), {
    // Not under systemd (macOS: launchd kills the runner job's process group): a session of its own.
    detached: survivorStart() === "detached",
    cwd: homedir(),
    // The tool gates' socket and token (toolGate.ts) for Tether's plugin; a side chat's server changes no files.
    env: childEnv({ OPENCODE_SERVER_PASSWORD: password, OPENCODE_DISABLE_AUTOUPDATE: "1", ...configEnv(kind), OPENCODE_CLIENT: "tether", ...(kind === "main" ? gateEnv() : {}) }),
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
  const pidStart = await processStart(proc.pid);
  writeFileSync(f.info, JSON.stringify({ url: endpoint.url, pid: proc.pid, ...(pidStart ? { pidStart } : {}), config: hash(config), startedAt: Date.now() } satisfies Info), { mode: 0o600 });
  return c;
}
