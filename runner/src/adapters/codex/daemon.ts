// Connections to Codex's shared app-server daemon (SPEC §6). Each live thread gets a connection of
// its own (its notifications and requests are its own); discovery and history share one more,
// made on first use and made again after it drops. If the daemon isn't running, Tether starts it
// (`codex app-server daemon start`) once and tries again; it never stops or restarts it.

import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { HARNESS_BINS } from "../detect";
import { CODEX_HOME, CodexRpc, DAEMON_SOCKET } from "./rpc";
import { childEnv } from "../../childEnv";
import { survivorStart } from "../../procStart";

const NOT_RUNNING = /isn't running/;

let starting: Promise<void> | undefined;

/**
 * How the daemon is started. Under systemd (the production unit has KillMode=mixed) it starts in a
 * transient scope of its own, as the tmux server does (terminal/tmux.ts), so a runner restart
 * doesn't kill a daemon the runner happened to start: it's the user's daemon from then on.
 * Elsewhere (macOS) it starts detached, in a session of its own (startDaemon).
 */
export function daemonStartArgv(env: Record<string, string | undefined> = process.env, hasSystemdRun = !!Bun.which("systemd-run")): string[] {
  const argv = [HARNESS_BINS.codex, "app-server", "daemon", "start"];
  if (survivorStart(env, hasSystemdRun) === "detached") return argv;
  return ["systemd-run", "--user", "--scope", "--quiet", "--collect", `--unit=tether-codex-daemon-${Date.now()}`, ...argv];
}

/**
 * A CODEX_HOME whose daemon state reaches into ~/.codex through a link below it: `packages` (or its
 * `app-server-daemon` or `releases`), `app-server-control` or `app-server-daemon` linked there. A
 * daemon started in it installs releases and points `packages/app-server-daemon/current` (and its
 * control socket link) at paths under this home, so ~/.codex's own daemon breaks when that home goes.
 * A check's throwaway home with `packages` linked into ~/.codex did this. The linked path, or
 * undefined. ~/.codex itself, by any name (its own, its real path, or an alias that resolves to it),
 * is fine: Codex resolves CODEX_HOME to its real path, so a daemon started through an alias pins
 * ~/.codex's real paths.
 */
/** The daemon state below a Codex home that must never be a link into ~/.codex. */
const LINKABLE = ["packages", "packages/app-server-daemon", "packages/app-server-daemon/releases", "app-server-control", "app-server-daemon"];

export function linkedIntoRealHome(codexHome: string, realHome = join(homedir(), ".codex")): string | undefined {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return undefined;
    }
  };
  const home = real(realHome);
  if (!home) return undefined;
  if (real(codexHome) === home) return undefined;
  const inHome = (p: string | undefined) => !!p && (p === home || p.startsWith(home + sep));
  return LINKABLE.map((rel) => join(codexHome, ...rel.split("/"))).find((p) => inHome(real(p)));
}

/**
 * Refuses a Codex home whose daemon state links into ~/.codex: neither starting a daemon there nor
 * using one already running (it would keep installing releases through the link). `home` and
 * `realHome` are for tests.
 */
export function refuseLinkedHome(home = CODEX_HOME, realHome?: string) {
  const leak = linkedIntoRealHome(home, realHome);
  if (leak) throw new Error(`Not using a Codex daemon in ${home}: ${leak} is a link into ~/.codex, and the daemon would repoint ~/.codex's own daemon there. Copy what it needs instead of linking it.`);
}

/** Starts the daemon when its socket isn't there (at most one start at a time). */
async function startDaemon(): Promise<void> {
  starting ??= (async () => {
    try {
      refuseLinkedHome();
      // Not under systemd (macOS: launchd kills the runner job's process group), started in a
      // session of its own, so what it leaves running isn't in the runner's group.
      const p = Bun.spawn(daemonStartArgv(), { env: childEnv(), stdout: "ignore", stderr: "pipe", stdin: "ignore", detached: survivorStart() === "detached" });
      const timer = setTimeout(() => p.kill(), 30_000);
      const code = await p.exited;
      clearTimeout(timer);
      if (code !== 0) throw new Error(`\`codex app-server daemon start\` failed: ${(await new Response(p.stderr).text()).trim().split("\n").slice(-2).join(" ")}`);
    } finally {
      setTimeout(() => (starting = undefined), 10_000).unref?.();
    }
  })();
  return starting;
}

/** Tests replace how connections are made (a scripted daemon instead of the real one). */
let connector: ((name: string) => Promise<CodexRpc>) | undefined;
export function setConnector(f: ((name: string) => Promise<CodexRpc>) | undefined) {
  connector = f;
  resetShared();
}

/** A new connection to the daemon, starting it first if it isn't running. */
export async function connect(name = "tether"): Promise<CodexRpc> {
  if (connector) return connector(name);
  refuseLinkedHome();
  try {
    return await CodexRpc.connect(name);
  } catch (e: any) {
    if (!NOT_RUNNING.test(String(e?.message)) || process.env.CODEX_DAEMON_SOCKET) throw e;
    await startDaemon();
    for (let i = 0; i < 20 && !existsSync(DAEMON_SOCKET); i++) await Bun.sleep(250);
    return CodexRpc.connect(name);
  }
}

let shared: Promise<CodexRpc> | undefined;

/** The connection discovery and history share. */
export function sharedRpc(): Promise<CodexRpc> {
  if (!shared) {
    const p = connect("tether-catalog");
    shared = p;
    p.then(
      (rpc) => rpc.onClose(() => shared === p && (shared = undefined)),
      () => shared === p && (shared = undefined),
    );
  }
  return shared;
}

/** A call on the shared connection (once more on a fresh connection if it had dropped). */
export async function call<T = any>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
  const rpc = await sharedRpc();
  try {
    return await rpc.call<T>(method, params, timeoutMs);
  } catch (e) {
    if (!rpc.closed) throw e;
    return (await sharedRpc()).call<T>(method, params, timeoutMs);
  }
}

/** Tests: drop the shared connection. */
export function resetShared() {
  void shared?.then((r) => r.close(), () => {});
  shared = undefined;
}
