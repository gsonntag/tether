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

const MARK = "tether-mode";
/** Tools that only read (or only talk to the person): never asked about outside bypass. */
const READS = ["read", "glob", "grep", "list", "lsp", "todowrite", "todoread", "question", "skill", "codesearch"];
const rule = (permission: string, action: OcRule["action"], pattern = "*"): OcRule => ({ permission, pattern, action });

/** The rules that put a session in `mode` (appended after whatever it had). */
export function modeRules(mode: string): OcRule[] {
  const mark = rule(MARK, "deny", mode);
  switch (mode) {
    case "bypassPermissions":
      return [mark, rule("*", "allow")];
    case "acceptEdits":
      return [mark, rule("*", "ask"), ...READS.map((p) => rule(p, "allow")), rule("task", "allow"), rule("edit", "allow")];
    case "plan":
      // The plan agent's prompt does the planning; these keep it from editing whatever it's told.
      return [mark, rule("*", "ask"), ...READS.map((p) => rule(p, "allow")), rule("task", "allow"), rule("edit", "deny")];
    default:
      return [mark, rule("*", "ask"), ...READS.map((p) => rule(p, "allow")), rule("task", "allow")];
  }
}

/** A side chat (SPEC §16a): reading only. No commands, edits, fetches, subagents or MCP tools. */
export function readOnlyRules(): OcRule[] {
  return [rule(MARK, "deny", "readOnly"), rule("*", "deny"), ...READS.filter((p) => p !== "question").map((p) => rule(p, "allow"))];
}

/** The agent a mode runs: plan mode is OpenCode's plan agent, every other its build agent. */
export const agentOf = (mode: string | undefined) => (mode === "plan" ? "plan" : "build");

/** The mode a stored session was left in: the last mode Tether set on it, else its OpenCode config. */
export function modeOf(rules: { permission: string; pattern: string }[] | undefined, agent?: string): string {
  const mark = [...(rules ?? [])].reverse().find((r) => r.permission === MARK)?.pattern;
  if (mark && (MODES as readonly string[]).includes(mark)) return mark;
  if (mark === "readOnly") return "default";
  return agent === "plan" ? "plan" : CONFIG_MODE;
}
