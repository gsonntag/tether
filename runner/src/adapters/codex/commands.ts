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

const opens = (name: string, description: string): HarnessCommand => ({ name, description, terminal: "opens" });
const needs = (name: string, description: string): HarnessCommand => ({ name, description, terminal: "needs" });

/**
 * Codex's TUI-only commands for the menu (SPEC §9 Commands, commands.md §2 classes C and D, 0.177.4,
 * its own words): "opens" ones open its terminal beside Tether (shared), where you type them
 * (Tether can't read Codex's screen, so it types nothing). "needs" ones are never typed for you:
 * account and global settings, the ones that would take the thread from under Tether (/archive,
 * /delete, /worktree, /cd), and the ones that act at once (/approve retries a denied call, /recap
 * runs a turn, /stop ends background terminals, /presets runs saved prompts). Left out as pointless in
 * Tether: exit, ide, keymap, mention, pets, raw, statusline, theme, title, tui, vim, voice, warnings.
 */
export const CODEX_TERMINAL_COMMANDS: HarnessCommand[] = [
  opens("agents", "Open the agent command center"),
  opens("hooks", "View and manage lifecycle hooks"),
  needs("init", "Create an AGENTS.md file with instructions for Codex"),
  opens("mcp", "List MCP tools"),
  opens("memories", "Configure memory use and generation"),
  opens("ps", "List background terminals"),
  opens("skills", "Use skills to improve how Codex performs specific tasks"),
  needs("archive", "Archive this session"),
  needs("cd", "Change the current working directory"),
  needs("config", "Configure Codex preferences"),
  needs("daemon", "Manage the local background server"),
  needs("daybreak", "Learn about broader access for cybersecurity work"),
  needs("delete", "Permanently delete this session"),
  needs("experimental", "Toggle experimental features"),
  needs("feedback", "Send logs to maintainers or save a ZIP"),
  needs("import", "Import setup, this project, and recent chats from Claude Code"),
  needs("plugins", "Browse plugins"),
  needs("rc", "Manage remote control for the local background server"),
  needs("worktree", "Start or continue a conversation in a new worktree"),
  needs("stop", "Stop all background terminals"),
  needs("recap", "Summarize the current conversation now"),
  needs("presets", "Run or save reusable prompts and slash commands"),
  needs("approve", "Approve one retry of a recent auto-review denial"),
];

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
