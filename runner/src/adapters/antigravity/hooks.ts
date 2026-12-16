// Which conversation a subagent call started, from Antigravity's own hooks (antigravity.google/docs/hooks).
// ACP doesn't say. A `PostToolUse` hook on `invoke_subagent` gets the call's id (the id ACP gives it
// too), the conversation that made it, and a result naming the new conversation (checked on 1.5.23).
//
// The hook is in a folder of Tether's own, passed with `--add-dir` to the processes Tether starts, so
// nothing is written to the user's Antigravity config or their project. It drops its input in a
// folder outside every workspace; Tether keeps only the ids and what the call said, and deletes the rest.
// hooks.json is one command with no script beside it: Antigravity guards hooks.json from its own edits,
// and the folder is read-only (installHook).

import { appendFileSync, chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DATA_DIR } from "../../credentials";

/** A subagent, as the call that started it has it. */
export interface ChildInfo {
  nativeId: string;
  /** the conversation that started it: the session, or a subagent of it */
  parent: string;
  /** the call, by ACP's id for it */
  toolId: string;
  prompt: string;
  role?: string;
  type?: string;
  /** when Antigravity started it (ms) */
  at: number;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_EVENT = 4 * 1024 * 1024;

let base = process.env.NODE_ENV === "test" ? join(tmpdir(), `tether-agy-hooks-${process.pid}`) : DATA_DIR;
/** Tests: where it's kept, starting empty. */
export function hooksIn(dir: string) {
  base = dir;
  known = undefined;
}
const hookDir = () => join(base, "antigravity-hooks");
/** The tool gates' hooks (toolGate.ts): a folder of their own, given only to the processes that may use them. */
export const gateHookDir = () => join(base, "antigravity-gates");
const eventDir = () => join(base, "antigravity-events");
const recordFile = () => join(base, "antigravity-subagents.jsonl");

const quoted = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The hook: its input goes, whole, to a file of its own; then "nothing to change". */
export function hooksJson(events: string) {
  const dir = quoted(events);
  const command = `umask 077; f=$(mktemp ${dir}/.in.XXXXXXXXXX) && cat > "$f" && mv "$f" ${dir}/"\${f##*.}".json; echo '{}'`;
  return `${JSON.stringify({ "tether-subagents": { PostToolUse: [{ matcher: "invoke_subagent", hooks: [{ type: "command", command, timeout: 10 }] }] } }, null, 2)}\n`;
}

/**
 * The folder holds hooks.json and nothing else, and can't be written to: an agent may edit files in its
 * workspace without asking, and a plugin or hook added here would run in every other session (checked
 * on 1.5.23: Antigravity refuses to change hooks.json, but not to add files beside it).
 */
export function installHook(dir: string, want: string) {
  const agents = join(dir, ".agents");
  const file = join(agents, "hooks.json");
  const sealed = () => {
    try {
      const plain = (d: string) => lstatSync(d).isDirectory() && (lstatSync(d).mode & 0o222) === 0;
      return plain(dir) && plain(agents) && readdirSync(dir).join() === ".agents" && readdirSync(agents).join() === "hooks.json" && lstatSync(file).isFile() && readFileSync(file, "utf8") === want;
    } catch {
      return false;
    }
  };
  if (sealed()) return;
  // Made anew: whatever was there goes.
  for (const d of [dir, agents]) {
    try {
      if (lstatSync(d).isDirectory()) chmodSync(d, 0o700);
    } catch {}
  }
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(agents, { recursive: true, mode: 0o700 });
  writeFileSync(file, want, { mode: 0o400 });
  chmodSync(agents, 0o500);
  chmodSync(dir, 0o500);
  if (!sealed()) throw new Error("its folder isn't as it should be");
}

/** The flags that give a process the hook; none (so no subagents shown) if it can't be written. */
export function hookArgs(): string[] {
  try {
    mkdirSync(eventDir(), { recursive: true, mode: 0o700 });
    installHook(hookDir(), hooksJson(eventDir()));
    return ["--add-dir", hookDir()];
  } catch (e) {
    console.error(`antigravity: no subagent hook: ${(e as Error)?.message ?? e}`);
    return [];
  }
}

/** The subagents one hook input tells of. */
export function childrenIn(input: any, at = Date.now()): ChildInfo[] {
  const parent = input?.conversationId;
  const call = input?.toolCall;
  if (call?.name !== "invoke_subagent" || typeof call.id !== "string" || !call.id || typeof parent !== "string" || !UUID.test(parent) || typeof input.result !== "string") return [];
  const args = call.args ?? {};
  const ids = new Set([...input.result.matchAll(/"conversationId"\s*:\s*"([^"]*)"/g)].map((m) => m[1]!).filter((id) => UUID.test(id) && id !== parent));
  return [...ids].map((nativeId) => ({
    nativeId,
    parent,
    toolId: call.id,
    prompt: typeof args.Prompt === "string" ? args.Prompt : "",
    ...(typeof args.Role === "string" ? { role: args.Role } : {}),
    ...(typeof args.TypeName === "string" ? { type: args.TypeName } : {}),
    at,
  }));
}

let known: Map<string, ChildInfo> | undefined;

/** Every subagent the hook has told of: those recorded, and those that came since. */
export function hookedChildren(): Map<string, ChildInfo> {
  if (!known) {
    known = new Map();
    let text = "";
    try {
      text = readFileSync(recordFile(), "utf8");
    } catch {}
    for (const line of text.split("\n")) {
      try {
        const c = JSON.parse(line) as ChildInfo;
        if (UUID.test(c.nativeId) && UUID.test(c.parent) && typeof c.toolId === "string" && typeof c.prompt === "string") known.set(c.nativeId, c);
      } catch {}
    }
  }
  let names: string[] = [];
  try {
    names = readdirSync(eventDir()).filter((n) => n.endsWith(".json") && !n.startsWith("."));
  } catch {}
  for (const n of names) {
    const file = join(eventDir(), n);
    let children: ChildInfo[] = [];
    try {
      const s = statSync(file);
      if (s.size <= MAX_EVENT) children = childrenIn(JSON.parse(readFileSync(file, "utf8")), s.mtimeMs);
    } catch {}
    try {
      for (const c of children) {
        if (known.has(c.nativeId)) continue;
        known.set(c.nativeId, c);
        appendFileSync(recordFile(), `${JSON.stringify(c)}\n`, { mode: 0o600 });
      }
      rmSync(file, { force: true });
    } catch (e) {
      console.error(`antigravity: couldn't record a subagent: ${(e as Error)?.message ?? e}`);
    }
  }
  return known;
}
