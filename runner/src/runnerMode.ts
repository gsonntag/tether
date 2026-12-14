// Which kind of runner this is, checked before anything else runs (docs/notes/desktop-plan.md,
// "Rule for every runner the desktop app starts").
//
// A desktop runner (TETHER_DESKTOP_RUNNER=1, or any runner given TETHER_URL_FILE) shares its machine
// with other runners, a production one among them, so it must be fully apart from them. It refuses
// to start unless it has:
// - its own TETHER_CONFIG_DIR and TETHER_DATA_DIR, never the default ~/.config/tether;
// - its own TETHER_TMUX_SOCKET, never the default `tether` (readopt adopts every TUI on its socket);
// - a private TMUX_TMPDIR: a real folder owned by this user with mode 0700 (made so when missing),
//   never /tmp, so even a socket name another runner uses can't be the same socket.
// - a fixed TETHER_RUNNER_ID, matching its token's name (runner-<name>).
//
// Codex's shared app-server daemon (CODEX_DAEMON_SOCKET, by default the one in ~/.codex) stays
// shared on purpose: it is the person's own Codex, which every runner here may drive, as the plan
// says (driving one session from two runners at once isn't supported). Private Codex and OpenCode
// hosts and OpenCode's server live under TETHER_DATA_DIR, so they are already the runner's own.
//
// The fake harness (TETHER_FAKE_HARNESS=1) is for tests: it is refused unless the runner is a dev
// runner (TETHER_DEV=1) or a desktop runner, so a production runner can never come up with it.

import { lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface RunnerMode {
  desktop: boolean;
  fake: boolean;
}

/** The mode, or why this runner must not start (said on stderr, exit 1). */
export function runnerMode(env: Record<string, string | undefined>, home = homedir(), uid = process.getuid?.()): RunnerMode | { error: string } {
  const desktop = env.TETHER_DESKTOP_RUNNER === "1" || !!env.TETHER_URL_FILE;
  const fake = env.TETHER_FAKE_HARNESS === "1";
  if (desktop) {
    const problem = desktopProblem(env, home, uid);
    if (problem) return { error: `A desktop runner (TETHER_DESKTOP_RUNNER=1 or TETHER_URL_FILE) must be kept apart from other runners on this machine: ${problem}` };
  }
  if (fake && !desktop && env.TETHER_DEV !== "1") return { error: "TETHER_FAKE_HARNESS=1 is for tests: it needs TETHER_DEV=1 or a desktop runner (TETHER_DESKTOP_RUNNER=1). Refusing to start." };
  return { desktop, fake };
}

function desktopProblem(env: Record<string, string | undefined>, home: string, uid: number | undefined): string | undefined {
  const defaultDir = resolve(join(home, ".config", "tether"));
  for (const k of ["TETHER_CONFIG_DIR", "TETHER_DATA_DIR"] as const) {
    const v = env[k];
    if (!v) return `set ${k} to a folder of its own.`;
    if (resolve(v) === defaultDir) return `${k} is the default ${defaultDir}; give it a folder of its own.`;
  }
  const socket = env.TETHER_TMUX_SOCKET;
  if (!socket) return "set TETHER_TMUX_SOCKET to a tmux socket name of its own.";
  if (socket === "tether") return 'TETHER_TMUX_SOCKET is the default "tether"; give it a name of its own.';
  const tmp = env.TMUX_TMPDIR;
  if (!tmp) return "set TMUX_TMPDIR to a private folder (mode 0700).";
  if (["/tmp", "/private/tmp", "/var/tmp"].includes(resolve(tmp))) return `TMUX_TMPDIR is the shared ${resolve(tmp)}; give it a private folder (mode 0700).`;
  try {
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
  } catch (e) {
    return `TMUX_TMPDIR ${tmp} can't be made (${(e as NodeJS.ErrnoException).code ?? e}).`;
  }
  const st = lstatSync(tmp);
  if (st.isSymbolicLink() || !st.isDirectory()) return `TMUX_TMPDIR ${tmp} isn't a folder (or is a link).`;
  if (uid !== undefined && st.uid !== uid) return `TMUX_TMPDIR ${tmp} isn't owned by this user.`;
  if ((st.mode & 0o777) !== 0o700) return `TMUX_TMPDIR ${tmp} has mode ${(st.mode & 0o777).toString(8)}; it must be 700.`;
  // Its id must be one its token allows (runner-<name>), never a generated one.
  if (!env.TETHER_RUNNER_ID) return "set TETHER_RUNNER_ID to the id its token allows (runner-<name>, or runner-<name>:<anything>).";
  return undefined;
}
