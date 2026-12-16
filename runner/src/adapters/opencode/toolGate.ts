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

import { GateSocket, tokenIs } from "../gateSocket";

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

async function handle(req: Request, token: string): Promise<Response> {
  const ok = () => Response.json({});
  if (req.method !== "POST" || new URL(req.url).pathname !== "/tool-gate") return new Response("not found", { status: 404 });
  let body: any;
  try {
    body = await req.json();
  } catch {
    return ok();
  }
  if (!tokenIs(body?.token, token)) return new Response("forbidden", { status: 403 });
  if ((body.phase !== "before" && body.phase !== "after") || typeof body.sessionID !== "string" || typeof body.tool !== "string") return ok();
  const g: GateRequest = { phase: body.phase, sessionID: body.sessionID, ...(typeof body.callID === "string" ? { callID: body.callID } : {}), tool: body.tool, args: body.args, ...(body.error ? { error: true } : {}), ...(typeof body.at === "number" && Number.isFinite(body.at) ? { at: body.at } : {}) };
  const t = [...targets].find((x) => x.owns(g.sessionID));
  if (!t) return ok();
  // Before: answered once the point is taken (the gate caps the wait). After: at once.
  if (g.phase === "before") await t.gate(g).catch(() => {});
  else void t.gate(g).catch(() => {});
  return ok();
}

const socket = new GateSocket("opencode-gate", "OpenCode", handle);

/**
 * What a server Tether starts needs to reach the gates (the server starts with it). Empty when it
 * can't listen: the plugin then does nothing and calls run unwatched.
 */
export function gateEnv(): Record<string, string> {
  const a = socket.open();
  return a ? { TETHER_OC_GATE: a.path, TETHER_OC_GATE_TOKEN: a.token } : {};
}

/** Tests: the server in `dir` from the next gateEnv (none: off), the running one stopped. */
export function setGateDirForTests(dir: string | undefined) {
  socket.setDirForTests(dir);
}
