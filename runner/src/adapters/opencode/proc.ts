// Is a process still the `opencode serve` Tether started? A PID and a port written down earlier
// can both be reused by anything once the server is gone, so before the server's password goes to
// the port, or a signal to the PID, the process is checked: alive, started when it was (its start
// time, so a recycled PID fails), running `opencode serve --port <port>`, and (unless only the
// process matters, as when stopping it) the one listening on that port. Linux reads /proc; other
// systems ask `ps` and `lsof`, and anything that can't be checked counts as not ours.

import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename } from "node:path";
import { childEnv } from "../../childEnv";
import { HARNESS_BINS } from "../detect";

export interface ServerId {
  pid: number;
  /** processStart(pid) when it started */
  start: string;
  port: number;
}

const linux = process.platform === "linux";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: there, but someone else's (so not ours either way).
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function run(argv: string[]): Promise<string | undefined> {
  if (!Bun.which(argv[0]!)) return undefined;
  try {
    const p = Bun.spawn(argv, { env: childEnv(), stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const out = await new Response(p.stdout).text();
    return (await p.exited) === 0 ? out.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** When a process started, as the system says (opaque: only compared). */
export async function processStart(pid: number): Promise<string | undefined> {
  if (linux) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Fields after the command name (which may hold spaces and parens): starttime is the 22nd field.
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] || undefined;
    } catch {
      return undefined;
    }
  }
  return (await run(["ps", "-o", "lstart=", "-p", String(pid)])) || undefined;
}

async function argvOf(pid: number): Promise<string[] | undefined> {
  if (linux) {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
    } catch {
      return undefined;
    }
  }
  const cmd = await run(["ps", "-o", "command=", "-p", String(pid)]);
  return cmd ? cmd.split(/\s+/) : undefined;
}

/** `opencode serve … --port <port>` (the binary may be the npm package's `opencode.exe` or a wrapper script naming it). */
export function isServeArgv(argv: string[], port: number): boolean {
  const i = argv.indexOf("serve");
  if (i < 0) return false;
  const bin = basename(HARNESS_BINS.opencode);
  const named = argv.slice(0, i).some((a) => /^opencode(\.exe)?$/.test(basename(a)) || basename(a) === bin);
  const p = argv.indexOf("--port", i);
  return named && p > 0 && argv[p + 1] === String(port);
}

/** Socket inodes listening on 127.0.0.1:<port> (Linux). */
function listeningInodes(port: number): Set<string> {
  const out = new Set<string>();
  const hex = port.toString(16).toUpperCase().padStart(4, "0");
  for (const f of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text = "";
    try {
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const c = line.trim().split(/\s+/);
      // local_address is ADDR:PORT; state 0A is LISTEN; inode is the 10th column.
      if (c[1]?.endsWith(`:${hex}`) && c[3] === "0A" && c[9]) out.add(c[9]);
    }
  }
  return out;
}

async function listensOn(pid: number, port: number): Promise<boolean> {
  if (linux) {
    const inodes = listeningInodes(port);
    if (!inodes.size) return false;
    try {
      for (const fd of readdirSync(`/proc/${pid}/fd`)) {
        let link = "";
        try {
          link = readlinkSync(`/proc/${pid}/fd/${fd}`);
        } catch {
          continue;
        }
        const m = /^socket:\[(\d+)\]$/.exec(link);
        if (m && inodes.has(m[1]!)) return true;
      }
    } catch {}
    return false;
  }
  const pids = await run(["lsof", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
  return !!pids?.split(/\s+/).includes(String(pid));
}

/** Whether `id` is still the server Tether started (see the top). `listening: false` checks only the process. */
export async function isServer(id: ServerId, opts: { listening?: boolean } = {}): Promise<boolean> {
  if (!Number.isInteger(id.pid) || id.pid <= 1 || !alive(id.pid)) return false;
  if ((await processStart(id.pid)) !== id.start) return false;
  const argv = await argvOf(id.pid);
  if (!argv || !isServeArgv(argv, id.port)) return false;
  return opts.listening === false || (await listensOn(id.pid, id.port));
}
