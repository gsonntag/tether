// What Codex offers a session (SPEC §9 Commands). Its skills come from the app-server (skills/list).
// Its commands are the TUI's own: the app-server has no list of them, and a "/word" in a turn is
// only text to the model, so each is a call of its own (driver.ts).

import { TETHER_NAMES, tetherRoute, type CommandRoute, type HarnessCommand } from "../../../../shared/commands";

/** The TUI commands with an app-server call. Codex can't report these. */
export const CODEX_BUILTINS: HarnessCommand[] = [
  { name: "compact", description: "Summarize the conversation to free up context" },
  { name: "goal", description: "Set or view the goal for a long-running task", args: "[<objective> | clear | pause | resume]" },
  { name: "review", description: "Review your current changes", args: "[<instructions>]" },
];

/**
 * TUI commands with no call in the app-server (0.177.4, and names older ones had) and no Tether
 * equivalent. Codex can't report these either; typed, they'd go to the model as text, so Tether
 * answers "needs the terminal". `/init` too (decision 5): the TUI sends a built-in AGENTS.md
 * prompt that Tether doesn't copy.
 */
const TERMINAL_ONLY = new Set([
  "agent", "agents", "apps", "approvals", "approve", "archive", "cd", "config", "daemon", "daybreak", "delete", "exit", "experimental", "feedback",
  "hooks", "ide", "import", "init", "keymap", "mcp", "memories", "mention", "pets", "plugins", "presets", "prompts", "ps", "quit", "raw", "rc",
  "recap", "skills", "statusline", "stop", "subagents", "theme", "title", "tui", "vim", "voice", "warnings", "worktree",
]);

/**
 * Tether's own commands (SPEC §9 Commands): /plan is Tether's Plan mode (collaboration mode plan,
 * modes.ts), /permissions the mode, /new and /clear a fresh session, /fork /resume /copy /diff
 * /export /usage /status /logout /side Tether's equivalents, /pwd the folder. The rest of the TUI's
 * need the terminal.
 */
export function codexCommandRoute(name: string, args: string): CommandRoute | undefined {
  if (name === "pwd") return { folder: true };
  return tetherRoute(name, args, TETHER_NAMES.codex) ?? (TERMINAL_ONLY.has(name) ? { terminal: true } : undefined);
}

export interface CodexSkill {
  name: string;
  path: string;
  description?: string;
  shortDescription?: string;
  interface?: { shortDescription?: string | null } | null;
  enabled?: boolean;
}

/** skills/list's answer for one folder: the skills that are on. */
export const enabledSkills = (r: any): CodexSkill[] => ((r?.data?.[0]?.skills ?? []) as CodexSkill[]).filter((s) => s.enabled !== false);

export function commandList(skills: CodexSkill[]): HarnessCommand[] {
  const taken = new Set(CODEX_BUILTINS.map((c) => c.name));
  return [
    ...CODEX_BUILTINS,
    ...skills.filter((s) => !taken.has(s.name)).map((s) => ({ name: s.name, description: (s.interface?.shortDescription || s.shortDescription || s.description || "").replace(/\s+/g, " ").trim(), skill: true })),
  ];
}
