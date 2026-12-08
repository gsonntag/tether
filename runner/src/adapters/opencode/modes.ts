// Tether's permission modes on OpenCode (probed on 1.19.6). OpenCode decides each tool call by
// permission rules (`{ permission, pattern, action: allow | ask | deny }`); a session's own rules
// come after its agent's and config's, and the last matching rule wins. `PATCH /session/:id`
// appends rules, so a mode is a whole ruleset that starts with a catch-all: appended, it overrides
// everything before it. Its first rule names the mode for a permission nothing asks for
// (`tether-mode`), so the stored session says which mode it was left in.
//
// OpenCode's own default asks almost nothing; a session Tether hasn't set a mode on runs with the
// person's OpenCode config ("config").

import type { Choice } from "../../../../shared/transcript";
import { MARK } from "./plugin/childRules.js";

export type OcRule = { permission: string; pattern: string; action: "allow" | "ask" | "deny" };

/** OpenCode's own config decides (a session started outside Tether, or never set). */
export const CONFIG_MODE = "config";
export const MODES = ["default", "acceptEdits", "plan", "bypassPermissions"] as const;
export type OcMode = (typeof MODES)[number];

export const MODE_CHOICES: Choice[] = [
  { id: "default", label: "Ask first", description: "Asks before edits, commands, fetches and MCP tools" },
  { id: "acceptEdits", label: "Accept edits", description: "Edits files; asks before commands" },
  { id: "plan", label: "Plan", description: "OpenCode's plan agent: reads and plans, edits nothing" },
  { id: "bypassPermissions", label: "Bypass permissions", description: "Runs everything without asking" },
  { id: CONFIG_MODE, label: "OpenCode config", description: "Whatever your OpenCode config allows" },
];

export { CHILD_DENIES, childRules } from "./plugin/childRules.js";
/** Tools that only read (or only talk to the person): never asked about outside bypass. */
const READS = ["read", "glob", "grep", "list", "lsp", "todowrite", "todoread", "question", "skill", "codesearch"];
const rule = (permission: string, action: OcRule["action"], pattern = "*"): OcRule => ({ permission, pattern, action });

/**
 * An MCP server's resources are read through `read` too, as `mcp:<server>:<uri>` (OpenCode's
 * `read_mcp_resource` and friends; probed on 1.19.6): that runs the server's code, so it asks like
 * any other MCP tool.
 */
const MCP_READ = rule("read", "ask", "mcp:*");

/**
 * The rules that put a session in `mode` (appended after whatever it had).
 *
 * A subagent's session gets them too: OpenCode itself gives a `task` child only its parent's
 * *deny* rules (probed on 1.19.6: a child of an Ask first session ran bash unasked), so Tether's
 * plugin (plugin/tetherModes.js) makes the child with the parent's whole ruleset before `task`
 * runs. That's why `task` itself can be allowed here.
 */
export function modeRules(mode: string): OcRule[] {
  const mark = rule(MARK, "deny", mode);
  switch (mode) {
    case "bypassPermissions":
      return [mark, rule("*", "allow")];
    case "acceptEdits":
      return [mark, rule("*", "ask"), ...READS.map((p) => rule(p, "allow")), MCP_READ, rule("task", "allow"), rule("edit", "allow")];
    case "plan":
      // The plan agent's prompt does the planning; these keep it from editing whatever it's told.
      return [mark, rule("*", "ask"), ...READS.map((p) => rule(p, "allow")), MCP_READ, rule("task", "allow"), rule("edit", "deny")];
    default:
      return [mark, rule("*", "ask"), ...READS.map((p) => rule(p, "allow")), MCP_READ, rule("task", "allow")];
  }
}

/**
 * A side chat (SPEC §16a): reading only. No commands, edits, fetches, subagents or MCP tools.
 * Probed on 1.19.6: a tool denied for every pattern isn't offered to the model at all (OpenCode
 * drops it from the request, and a call to it anyway fails as unavailable), and an "Always" given
 * for it in another session doesn't bring it back. MCP resources are the exception: their tools
 * (`list_mcp_resources`, `read_mcp_resource`…) ask for `read` with `mcp:<server>:…` patterns, so
 * they're offered while `read` is allowed; that pattern is denied. A pattern deny is where an
 * Always given elsewhere on the same server wins (probed), so side chats run on a server of their
 * own (daemon.ts "side"). `task` is denied, so there's no subagent to escape the rules either.
 */
export function readOnlyRules(): OcRule[] {
  return [rule(MARK, "deny", READ_ONLY), rule("*", "deny"), ...READS.filter((p) => p !== "question").map((p) => rule(p, "allow")), rule("read", "deny", "mcp:*")];
}

/** An approval (`<permission> <pattern>`, as savedAllows gives it) that would let a side chat past its rules: `read` of MCP resources, or anything. */
export function reachesReadOnly(saved: string): boolean {
  const [permission = "", pattern = ""] = saved.split(" ", 2);
  if (permission !== "read" && permission !== "*") return false;
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  return pattern.startsWith("mcp:") || re.test("mcp:x:y") || !pattern;
}

/** The agent a mode runs: plan mode is OpenCode's plan agent, every other its build agent. */
export const agentOf = (mode: string | undefined) => (mode === "plan" ? "plan" : "build");

const READ_ONLY = "readOnly";

/** The last mode Tether put on a session, as written (`readOnly` for a side chat's); undefined when it never did. */
export function lastMark(rules: { permission: string; pattern: string }[] | undefined): string | undefined {
  return [...(Array.isArray(rules) ? rules : [])].reverse().find((r) => r?.permission === MARK)?.pattern;
}

/** Whether the session's rules end in Tether's side-chat ruleset already (it isn't appended again). */
export const isReadOnly = (rules: { permission: string; pattern: string }[] | undefined) => lastMark(rules) === READ_ONLY;

/**
 * The mode a stored session was left in: the last mode Tether set on it, else its OpenCode config
 * (shown as Plan when its agent is OpenCode's plan agent; only shown: nothing of Tether's is on it).
 */
export function modeOf(rules: { permission: string; pattern: string }[] | undefined, agent?: string): string {
  const mark = lastMark(rules);
  if (mark && (MODES as readonly string[]).includes(mark)) return mark;
  if (mark === READ_ONLY) return "default";
  return agent === "plan" ? "plan" : CONFIG_MODE;
}
