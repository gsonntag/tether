// OpenCode's tool calls as Tether's tool gates (core/toolGates.ts, SPEC §10 Checkpoints). Tether's
// plugin (plugin/tether.js) runs inside the OpenCode server; its `tool.execute.before`, which
// OpenCode awaits before the tool runs, POSTs the call here and waits for the answer, and
// `tool.execute.after` says it ended. Here is a small HTTP server on a Unix socket in the runner's
// data folder, its path and token handed to the servers Tether starts (TETHER_OC_GATE,
// TETHER_OC_GATE_TOKEN; plugin/tether.js blanks every TETHER_* in the agent's shells). Both stay the
// same across runner restarts, so a server that outlives the runner reaches the next one. The
// plugin fails open: no runner, a slow one, any error, and the call runs as it would have.
//
// OpenCode names a call by its callID; the transcript's tool part has OpenCode's part id. The
// session's driver finds the part with that callID in its stream (a part OpenCode reports a moment
// later is waited for, briefly).

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../../credentials";
import { hookSocketPath } from "../../terminal/hooks";

/** A live session that may own a call: the driver of an OpenCode session (and its subagents). */
export interface GateTarget {
  owns(sessionID: string): boolean;
  gate(g: GateRequest): Promise<void>;
}

export interface GateRequest {
  phase: "before" | "after";
  sessionID: string;
  callID?: string;
  tool: string;
  args: unknown;
  /** after: the call failed */
  error?: boolean;
  /** when the plugin asked, ms (the same machine's clock) */
  at?: number;
}

const targets = new Set<GateTarget>();

/** A driver's calls come to it from now on; the returned function stops that. */
export function registerGate(t: GateTarget): () => void {
  // Listening whenever a session is live: its server may be one a previous runner started.
  gateEnv();
  targets.add(t);
  return () => void targets.delete(t);
}

let server: { stop(force?: boolean): void } | undefined;
let env: Record<string, string> | undefined;
/** Tests: where the socket goes. Under `bun test` with none set, no server starts (never in the real data folder). */
let testDir: string | undefined;

/** The token: kept private beside the socket, the same across restarts. */
function tokenOf(dir: string): string {
  const file = join(dir, "opencode-gate.key");
  const read = () => {
    try {
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.mode & 0o077 || st.uid !== process.getuid?.()) return undefined;
        const t = readFileSync(fd, "utf8").trim();
        return /^[0-9a-f]{64}$/.test(t) ? t : undefined;
      } finally {
        closeSync(fd);
      }
    } catch {
      return undefined;
    }
  };
  const known = read();
  if (known) return known;
  const t = randomBytes(32).toString("hex");
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, t, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return t;
}

async function handle(req: Request, token: string): Promise<Response> {
  const ok = () => Response.json({});
  if (req.method !== "POST" || new URL(req.url).pathname !== "/tool-gate") return new Response("not found", { status: 404 });
  let body: any;
  try {
    body = await req.json();
  } catch {
    return ok();
  }
  const given = Buffer.from(typeof body?.token === "string" ? body.token : "");
  const want = Buffer.from(token);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return new Response("forbidden", { status: 403 });
  if ((body.phase !== "before" && body.phase !== "after") || typeof body.sessionID !== "string" || typeof body.tool !== "string") return ok();
  const g: GateRequest = { phase: body.phase, sessionID: body.sessionID, ...(typeof body.callID === "string" ? { callID: body.callID } : {}), tool: body.tool, args: body.args, ...(body.error ? { error: true } : {}), ...(typeof body.at === "number" && Number.isFinite(body.at) ? { at: body.at } : {}) };
  const t = [...targets].find((x) => x.owns(g.sessionID));
  if (!t) return ok();
  // Before: answered once the point is taken (the gate caps the wait). After: at once.
  if (g.phase === "before") await t.gate(g).catch(() => {});
  else void t.gate(g).catch(() => {});
  return ok();
}

/**
 * What a server Tether starts needs to reach the gates (the server starts with it). Empty when it
 * can't listen: the plugin then does nothing and calls run unwatched.
 */
export function gateEnv(): Record<string, string> {
  if (env) return env;
  const dir = testDir ?? (process.env.NODE_ENV === "test" ? undefined : DATA_DIR);
  if (!dir) return {};
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = hookSocketPath(join(dir, "opencode-gate.sock"), () => {});
    const token = tokenOf(dir);
    // A socket a previous runner left: ours to take over.
    if (existsSync(path)) unlinkSync(path);
    server = Bun.serve({ unix: path, fetch: (req) => handle(req, token) });
    chmodSync(path, 0o600);
    env = { TETHER_OC_GATE: path, TETHER_OC_GATE_TOKEN: token };
  } catch (e) {
    console.error(`OpenCode tool gates are off: ${(e as Error).message}`);
    env = {};
  }
  return env;
}

/** Tests: the server in `dir` from the next gateEnv (none: off), the running one stopped. */
export function setGateDirForTests(dir: string | undefined) {
  server?.stop(true);
  server = undefined;
  env = undefined;
  testDir = dir;
}
