// When a process started, to tell it from a later process that got the same PID. Before Tether
// signals a PID it wrote down (a private Codex or OpenCode host, a `!` command's process group a
// crashed runner left behind), it checks the start time still matches. Linux reads
// /proc/<pid>/stat; macOS (no /proc) asks `ps`. The value is opaque: it is only ever compared with
// one read the same way on the same machine.
//
// Synchronous on purpose: shellRuns.killLeftover runs while a session's store is read, and the
// start time is taken right after a spawn. `ps` takes a few milliseconds.

import { readFileSync } from "node:fs";

export type ProcPlatform = "linux" | "other";

/** Runs `ps` with this environment (tests: a fixture). Its stdout, or undefined when it failed (no such process: exit 1). */
export type RunPs = (args: string[], env: Record<string, string>) => string | undefined;

/**
 * `ps`'s environment: lstart is local time in the locale's words, so it is pinned to UTC and the C
 * locale. Otherwise a runner whose time zone changed (a laptop that travelled, a launchd agent and a
 * shell that disagree) would read a different start time for the same process and kill or keep the
 * wrong one.
 */
export const psEnv = (): Record<string, string> => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C", LANG: "C", TZ: "UTC" });

const realPs: RunPs = (args, env) => {
  try {
    const r = Bun.spawnSync(["ps", ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    return r.exitCode === 0 ? r.stdout.toString() : undefined;
  } catch {
    return undefined;
  }
};

let forced: { platform: ProcPlatform; ps?: RunPs; proc?: string } | undefined;

/** Tests: pretend to be on another system, with `ps` answering from fixtures. Undefined: the real one. */
export function forceProcPlatform(f: { platform: ProcPlatform; ps?: RunPs; proc?: string } | undefined) {
  forced = f;
}

/** Linux reads /proc; everything else (macOS) asks ps. */
export const procPlatform = (): ProcPlatform => forced?.platform ?? (process.platform === "linux" ? "linux" : "other");

export interface StartOpts {
  /** a zombie (exited, not reaped yet) counts as gone */
  zombieGone?: boolean;
}

/**
 * The process's start time, or undefined when there is no such process (or, with `zombieGone`, it
 * is a zombie), or the system wouldn't say.
 */
export function processStart(pid: number, opts: StartOpts = {}): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (procPlatform() === "linux") {
    try {
      const stat = readFileSync(`${forced?.proc ?? "/proc"}/${pid}/stat`, "utf8");
      // Fields after the command name (which may hold spaces and parens): state is the 3rd, starttime the 22nd.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (opts.zombieGone && fields[0] === "Z") return undefined;
      return fields[19] || undefined;
    } catch {
      return undefined;
    }
  }
  // macOS and the BSDs: `ps -o stat= -o lstart= -p <pid>`, e.g. "Ss   Mon Dec 14 09:31:02 2026".
  const out = (forced?.ps ?? realPs)(["-o", "stat=", "-o", "lstart=", "-p", String(pid)], psEnv())?.trim();
  if (!out) return undefined;
  const m = /^(\S+)\s+(.+)$/.exec(out.split("\n")[0]!.trim());
  if (!m) return undefined;
  if (opts.zombieGone && m[1]!.startsWith("Z")) return undefined;
  return m[2]!.replace(/\s+/g, " ");
}

/** Whether a process with this PID exists at all (EPERM: someone else's, but there). */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * How to start a process that must outlive the runner (the tmux server, Codex's daemon, an OpenCode
 * server, a private host): under systemd in a transient scope of its own (the production unit has
 * KillMode=mixed, which kills its whole cgroup on stop); anywhere else (macOS under launchd, which
 * kills the job's process group, or a plain shell) detached, in a session of its own (setsid).
 */
export function survivorStart(env: Record<string, string | undefined> = process.env, hasSystemdRun = !!Bun.which("systemd-run")): "systemd" | "detached" {
  return env.INVOCATION_ID && hasSystemdRun ? "systemd" : "detached";
}
