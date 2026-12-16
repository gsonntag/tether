// How a desktop app finds a runner it didn't install (docs: one runner per host). A runner serving
// extra upstreams (TETHER_UPSTREAMS_DIR, core/upstreams.ts) says so in a small file under the
// person's home, written at start (mode 600, folder 700) and removed on a clean stop:
//
//   ~/.local/state/tether/runners/<runnerId>.json
//   {"runnerId": "…", "name": "dev", "pid": 12345, "version": "0.1.0", "protocol": 2,
//    "configDir": "…/.config/tether", "upstreamsDir": "…/.config/tether/upstreams.d", "multiHome": 1,
//    "service": "tether-runner", "desktop": false}
//
// Nothing secret is in it. A runner without TETHER_UPSTREAMS_DIR writes none (it can't take guests,
// and runs exactly as before). A stale file (the runner was killed) names a pid that is gone or
// another program's: readers check (kill -0, and that its command is a Tether runner).

import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export interface Discovery {
  runnerId: string;
  name: string;
  pid: number;
  version: string;
  protocol: number;
  configDir: string;
  upstreamsDir: string;
  multiHome: 1;
  /** the systemd unit or launchd label it runs under, when known */
  service?: string;
  /** a runner the desktop app started (TETHER_URL_FILE or TETHER_DESKTOP_RUNNER) */
  desktop: boolean;
}

/** Where discovery files go: TETHER_DISCOVERY_DIR (tests, dev runners), else ~/.local/state/tether/runners. */
export function discoveryDir(env: Record<string, string | undefined> = process.env, home = homedir()): string {
  return env.TETHER_DISCOVERY_DIR || join(home, ".local", "state", "tether", "runners");
}

/** A runner id as a file name: never a path. */
const fileName = (runnerId: string) => `${runnerId.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_")}.json`;

/** Writes this runner's discovery file; returns its path. Throws when it can't (the caller logs it). */
export function writeDiscovery(d: Discovery, dir = discoveryDir()): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A folder made before (or by someone's mkdir) with a looser mode is closed when it's ours; a link
  // or someone else's is refused.
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${dir} is a link or not a folder`);
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) throw new Error(`${dir} isn't owned by this user`);
  if (st.mode & 0o077) chmodSync(dir, 0o700);
  const path = join(dir, fileName(d.runnerId));
  const tmp = `${path}.${process.pid}.tmp`;
  // A stale temp file (a crash) goes first; then a new one, never through a link (wx: O_EXCL).
  rmSync(tmp, { force: true });
  writeFileSync(tmp, JSON.stringify(d, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return path;
}

/** Removes it on a clean stop, unless another runner (another pid) has written it since. */
export function removeDiscovery(path: string, pid = process.pid) {
  try {
    if (!existsSync(path)) return;
    const d = JSON.parse(readFileSync(path, "utf8")) as Partial<Discovery>;
    if (d.pid !== pid) return;
    unlinkSync(path);
  } catch {}
}

/**
 * The service this process runs under, when that can be told: a systemd unit (from its cgroup,
 * when systemd started it) or a launchd label (macOS sets XPC_SERVICE_NAME for launchd agents).
 */
export function serviceName(env: Record<string, string | undefined> = process.env, readCgroup = () => readFileSync("/proc/self/cgroup", "utf8")): string | undefined {
  if (env.INVOCATION_ID) {
    try {
      const m = /\/([^/\n]+)\.service\s*$/m.exec(readCgroup());
      if (m) return m[1];
    } catch {}
  }
  const label = env.XPC_SERVICE_NAME;
  if (label && label !== "0" && !label.startsWith("application.")) return label;
  return undefined;
}

/**
 * TETHER_UPSTREAMS_DIR (opt-in): unset, empty or `0`: none (the runner serves its one server, as
 * always); `1`: `<configDir>/upstreams.d`; an absolute path or `~/…`: that folder.
 */
export function upstreamsDirFrom(env: Record<string, string | undefined>, configDir: string, home = homedir()): { dir?: string } | { error: string } {
  const v = (env.TETHER_UPSTREAMS_DIR ?? "").trim();
  if (!v || v === "0") return {};
  if (v === "1") return { dir: join(configDir, "upstreams.d") };
  let dir: string;
  if (v === "~" || v.startsWith("~/")) dir = resolve(home, v.slice(2));
  else if (!isAbsolute(v)) return { error: `TETHER_UPSTREAMS_DIR must be an absolute path (or 1 for ${join(configDir, "upstreams.d")}, 0 for none), not "${v}".` };
  else dir = resolve(v);
  // The folder is made 700 and holds tokens: never the home folder itself (or /).
  if (dir === resolve(home) || dir === "/") return { error: `TETHER_UPSTREAMS_DIR can't be ${dir === "/" ? "/" : "your home folder"}: give a folder of its own (1 for ${join(configDir, "upstreams.d")}).` };
  return { dir };
}

/** TETHER_UPSTREAMS_MAX: a whole number from 0 to 64, or undefined (the default) for anything else. */
export function upstreamsMaxFrom(env: Record<string, string | undefined>): number | undefined {
  const n = Number(env.TETHER_UPSTREAMS_MAX);
  return env.TETHER_UPSTREAMS_MAX && Number.isInteger(n) && n >= 0 && n <= 64 ? n : undefined;
}
