// Antigravity's tool calls as Tether's tool gates (core/toolGates.ts, SPEC §10 Checkpoints), through
// Antigravity's own hooks (antigravity.google/docs/hooks). A `PreToolUse` hook, which Antigravity
// runs and waits for before the tool runs, POSTs its input to the runner's gate socket
// (gateSocket.ts, `agy-gate.sock`) and waits for the answer: the runner takes its point first. A
// `PostToolUse` hook says the call ended. Both print `{}` whatever happens (no runner, a slow one,
// curl missing or failing): "nothing to change", so the call runs as it would have, with
// Antigravity's own permission checks. Nothing shows in the transcript: hooks aren't ACP updates.
//
// The hook's input names the conversation (`conversationId`, and `rootConversationId` for a
// subagent's) and the call by the same id ACP gives it (`toolCall.id`, the tool card's id; checked on
// 1.5.32), so the driver that owns the conversation routes it to its session's sink or its subagent's.
//
// The hooks are in a sealed folder of their own (hooks.ts installHook), given with `--add-dir` only
// to the ACP processes Tether drives, and only when Antigravity is 1.5.30 or later: before that, a
// `PreToolUse` hook answering `{}` denied the call (fixed in 1.5.30), and before 1.5.25 a hook that
// failed or timed out blocked it. The folder is shared by every such process: a conversation no
// live driver owns is answered at once.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { compareVersions } from "../../../../shared/harnessUpdates";
import type { ToolKind } from "../../../../shared/transcript";
import { versionFresh } from "../detect";
import { classifyTool } from "../toolKind";
import { GateSocket, tokenIs, type GateAddress } from "../gateSocket";
import { shq } from "../../terminal/hooks";
import { gateHookDir, installHook } from "./hooks";

/** The first Antigravity whose `PreToolUse` hooks may answer `{}` (an allow, with its own permission checks). */
export const GATES_MIN_VERSION = "1.5.30";

/** A call as a hook reports it. */
export interface AgyGate {
  phase: "before" | "after";
  /** the conversation the call is in: the session's, or a subagent's */
  conversationId: string;
  /** the session's conversation, for a subagent's call */
  rootConversationId?: string;
  /** ACP's id for the call (the tool card's) */
  toolId?: string;
  tool: string;
  args: Record<string, unknown>;
  /** after: the call failed */
  error?: boolean;
  /** after: what the call returned (a command left running says so) */
  result?: string;
}

/** A live session that may own a call: an Antigravity session's driver (and its subagents). */
export interface AgyGateTarget {
  owns(conversationId: string, rootConversationId?: string): boolean;
  gate(g: AgyGate): Promise<void>;
}

const targets = new Set<AgyGateTarget>();

/** A driver's calls come to it from now on; the returned function stops that. */
export function registerAgyGate(t: AgyGateTarget): () => void {
  targets.add(t);
  return () => void targets.delete(t);
}

/**
 * Antigravity's tools that may change files, as its hooks name them (the names ACP gives too; checked
 * on 1.5.32: `edit_file`, `write_file`, `run_command`, with their documented names beside them), and
 * MCP tools. Reads, searches, the browser and the agent's own bookkeeping aren't matched: no hook runs.
 */
const SHELL = ["run_command", "send_command_input"];
const EDIT = ["edit_file", "replace_file_content", "multi_replace_file_content", "sed_file", "notebook_edit", "apply_patch", "delete_file"];
const WRITE = ["write_to_file", "write_file", "create_file"];
const OTHER = ["notebook_execution", "call_mcp_tool"];
export const GATE_MATCHER = `^(?:${[...SHELL, ...EDIT, ...WRITE, ...OTHER].join("|")}|mcp_.*)$`;

/** A call's kind, from its name (its card's kind comes from ACP, the same for these); a name not matched, as any harness's. */
export function agyToolKind(name: string): ToolKind {
  const n = name.toLowerCase();
  if (SHELL.includes(n)) return "shell";
  if (EDIT.includes(n)) return "edit";
  if (WRITE.includes(n)) return "write";
  return classifyTool(n, {}).kind;
}

/** Antigravity's arguments that name a file (and the common names). */
const PATH_KEYS = ["TargetFile", "Path", "AbsolutePath", "FilePath", "File", "path", "file_path", "filePath"];
/** and that name a command or where it runs */
const COMMAND_KEYS = ["CommandLine", "Cwd", "command"];

/** The files a call's arguments name. */
export function agyPaths(args: Record<string, unknown>): string[] | undefined {
  const out: string[] = [];
  for (const k of PATH_KEYS) {
    const v = args[k];
    if (typeof v === "string" && v && !out.includes(v)) out.push(v);
  }
  return out.length ? out : undefined;
}

/** Past this, an argument's value isn't kept (a file's whole new content): its key is, empty. */
const ARG_MAX = 4096;
/** A hook's input bigger than this isn't read (a write of a huge file): answered at once, no point. */
const BODY_MAX = 32 * 1024 * 1024;

/** The arguments the gate keeps: the paths and command (numbers and flags too), never a file's content or an edit's text (their keys stay, empty). */
export function slimArgs(args: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!args || typeof args !== "object" || Array.isArray(args)) return out;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "string") out[k] = v.length <= ARG_MAX && (PATH_KEYS.includes(k) || COMMAND_KEYS.includes(k)) ? v : "";
    else if (typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  return out;
}

/** A hook's input as a gate; undefined when it isn't one. */
export function gateOf(body: any): AgyGate | undefined {
  const phase = body?.hookEventName === "PreToolUse" ? "before" : body?.hookEventName === "PostToolUse" ? "after" : undefined;
  const call = body?.toolCall;
  if (!phase || typeof body.conversationId !== "string" || !body.conversationId || typeof call?.name !== "string" || !call.name) return undefined;
  return {
    phase,
    conversationId: body.conversationId,
    ...(typeof body.rootConversationId === "string" && body.rootConversationId ? { rootConversationId: body.rootConversationId } : {}),
    ...(typeof call.id === "string" && call.id ? { toolId: call.id } : {}),
    tool: call.name,
    args: slimArgs(call.args),
    ...(phase === "after" && typeof body.error === "string" && body.error ? { error: true } : {}),
    ...(phase === "after" && typeof body.result === "string" ? { result: body.result.slice(0, ARG_MAX) } : {}),
  };
}

async function handle(req: Request, token: string): Promise<Response> {
  const ok = () => Response.json({});
  if (req.method !== "POST" || new URL(req.url).pathname !== "/agy-gate") return new Response("not found", { status: 404 });
  if (!tokenIs(req.headers.get("x-tether-gate"), token)) return new Response("forbidden", { status: 403 });
  if (Number(req.headers.get("content-length") ?? 0) > BODY_MAX) return ok();
  let g: AgyGate | undefined;
  try {
    g = gateOf(await req.json());
  } catch {}
  if (!g) return ok();
  // The newest first: a driver that failed to start and never let go can't take a newer one's calls.
  const t = [...targets].reverse().find((x) => x.owns(g.conversationId, g.rootConversationId));
  if (!t) return ok();
  // Before: answered once the point is taken (the core caps the wait). After: at once.
  if (g.phase === "before") await t.gate(g).catch(() => {});
  else void t.gate(g).catch(() => {});
  return ok();
}

const socket = new GateSocket("agy-gate", "Antigravity", handle);

/** How long a hook's POST may take, s: the runner waits up to STEP_WAIT_MS (3 s) for a point; a little more for the trip. */
const PRE_MAX_S = 5;
const POST_MAX_S = 2;
/** How long Antigravity lets a hook run, s: room for starting curl on a loaded machine. */
const HOOK_TIMEOUT_S = 15;

/** The shell command a hook runs: its input to the runner, then `{}`, whatever happened. */
export function gateCommand(a: GateAddress, maxS: number, curl = Bun.which("curl")): string {
  const url = "http://localhost/agy-gate";
  if (curl) return `${shq(curl)} -s -m ${maxS} --unix-socket ${shq(a.path)} -X POST -H 'content-type: application/json' -H ${shq(`x-tether-gate: ${a.token}`)} --data-binary @- ${url} >/dev/null 2>&1; echo '{}'`;
  // No curl: Bun itself (the runner's own binary) does the same.
  const js = `await fetch(${JSON.stringify(url)},{method:"POST",unix:${JSON.stringify(a.path)},headers:{"content-type":"application/json","x-tether-gate":${JSON.stringify(a.token)}},body:await Bun.stdin.text(),signal:AbortSignal.timeout(${maxS * 1000})}).catch(()=>{})`;
  return `${shq(process.execPath)} -e ${shq(js)} >/dev/null 2>&1; echo '{}'`;
}

/** The gates' hooks.json. */
export function gatesJson(a: GateAddress, curl?: string | null): string {
  const c = curl === undefined ? Bun.which("curl") : curl;
  const hook = (maxS: number) => [{ matcher: GATE_MATCHER, hooks: [{ type: "command", command: gateCommand(a, maxS, c), timeout: HOOK_TIMEOUT_S }] }];
  return `${JSON.stringify({ "tether-steps": { PreToolUse: hook(PRE_MAX_S), PostToolUse: hook(POST_MAX_S) } }, null, 2)}\n`;
}

/** Whether this Antigravity's hooks may be given the gates (1.5.30 or later). */
export const gatesFit = (version: string | null | undefined) => !!version && (compareVersions(version, GATES_MIN_VERSION) ?? -1) >= 0;

/**
 * The flags that give an ACP process the gates' hooks: none when Antigravity is too old (or its
 * version unknown), the socket can't listen, or the folder can't be written.
 */
export async function gateArgs(version?: string | null): Promise<string[]> {
  const a = socket.open();
  if (!a) return noGates();
  // The binary this process will run, asked now if it changed since: a downgrade below 1.5.30 gets no gates.
  const v = version === undefined ? await versionFresh("antigravity") : version;
  if (!gatesFit(v)) return noGates();
  try {
    installHook(gateHookDir(), gatesJson(a));
    return ["--add-dir", gateHookDir()];
  } catch (e) {
    console.error(`antigravity: no tool gates: ${(e as Error)?.message ?? e}`);
    return [];
  }
}

/**
 * No gates for this process, and none for any conversation that had them: agy keeps a
 * conversation's added folders, so a resume (its terminal, a later load) would read the folder's
 * hooks.json again. Emptied, it has no hooks (on an agy before 1.5.30 they'd deny every call).
 */
function noGates(): string[] {
  try {
    if (existsSync(join(gateHookDir(), ".agents", "hooks.json"))) installHook(gateHookDir(), "{}\n");
  } catch (e) {
    console.error(`antigravity: couldn't empty the gates' hooks: ${(e as Error)?.message ?? e}`);
  }
  return [];
}

/** Tests: the socket in `dir` from the next gateArgs (none: off), the running one stopped. */
export function setAgyGateDirForTests(dir: string | undefined) {
  socket.setDirForTests(dir);
}
