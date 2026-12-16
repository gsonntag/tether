// Antigravity's commands (SPEC §9 Commands): the list is what agy advertises over ACP
// (availableCommands: its workflows, /usage and skills), which go to agy as typed. Its other TUI
// commands aren't advertised, and Tether answers the ones it has itself.

import { TETHER_NAMES, tetherRoute, type CommandRoute, type HarnessCommand } from "../../../../shared/commands";

/**
 * agy's TUI commands (1.5.30) that its ACP doesn't advertise and Tether has no equivalent for,
 * aliases too. Typed in the chat they'd reach the model as text, so they're answered "needs the
 * terminal", and typed while a turn runs they wait for it like any command.
 */
const TUI_ONLY = new Set([
  "add-dir", "agents", "artifact", "changelog", "config", "context", "exit", "feedback", "help", "hooks", "keybindings", "mcp", "open", "plugin",
  "projects", "quit", "record", "remote-control", "settings", "skills", "statusline", "tasks", "theme", "thinking", "title", "voice",
]);

/**
 * Tether's own commands (SPEC §9 Commands), by agy's names too: /mode (its /permissions), /resume
 * (its /switch), /fork (its /branch), /rewind (its /undo: Diff's Turn scope), /usage (its /quota,
 * /credits). Not /plan: agy's own planning workflow, which it runs.
 */
export function agyCommandRoute(name: string, args: string): CommandRoute | undefined {
  return tetherRoute(name, args, TETHER_NAMES.antigravity) ?? (TUI_ONLY.has(name) ? { terminal: true } : undefined);
}

/**
 * The only commands Tether types into agy's box for you (SPEC §9 Commands; you press Enter there):
 * ones that just show a panel, start no turn, change nothing by themselves. Checked against the
 * installed agy 1.5.32's binary strings, beside each one's description: /context ("Visualize
 * current context usage", its "context %s ... ~%s (%s summary)" readout), /hooks ("No hooks
 * configured"), /skills ("No skills found.", "Workspace skills"), /tasks ("No background tasks.",
 * "%d task(s)"). None of them is in its ACP `availableCommands` (1.5.30: workflows, /usage and
 * skills only).
 * Not typed: /add-dir (adds a folder to the workspace), /agents (switches the agent), /artifact
 * (its review is sent to the agent), /mcp (manages servers), /open (opens your editor), /projects
 * (creates projects): you type those there.
 */
/** Typing for you is off for now (see claude/commands.ts). Verified harmless dialogs, for later: context, hooks, skills, tasks. */
export const AGY_TYPE_CANDIDATES = ["context", "hooks", "skills", "tasks"];
const TYPED = new Set<string>();

/** Opens its terminal; typed into its box for you only when on TYPED (its screen is read: never into a question). */
const opens = (name: string, description: string): HarnessCommand => ({ name, description, terminal: "opens", ...(TYPED.has(name) ? { typed: true } : {}) });
const needs = (name: string, description: string): HarnessCommand => ({ name, description, terminal: "needs" });

/**
 * agy's TUI-only commands for the menu (SPEC §9 Commands, commands.md §3 classes C and D, 1.5.30,
 * its own words): "opens" ones hand the session to its terminal (typed there for you only the
 * TYPED ones); "needs" ones are settings and feedback, never typed for you. Left out as pointless
 * in Tether: changelog, exit, help, keybindings, record, statusline, theme, thinking, title, voice;
 * and remote-control.
 */
export const AGY_TERMINAL_COMMANDS: HarnessCommand[] = [
  opens("add-dir", "Add a directory to the workspace"),
  opens("agents", "List available custom agents"),
  opens("artifact", "View and review artifacts"),
  opens("context", "Visualize current context usage"),
  opens("hooks", "Manage hook configurations for tool events"),
  opens("mcp", "Manage MCP servers"),
  opens("open", "Open a file or view opened/edited files"),
  opens("projects", "Create and edit projects"),
  opens("skills", "List available skills"),
  opens("tasks", "View background tasks"),
  needs("config", "Open settings panel"),
  needs("feedback", "Submit qualitative feedback to improve the agent"),
  needs("plugin", "Manage, discover, install, uninstall, enable, and disable plugins"),
];

/** What agy's ACP advertises that is its own (its workflows and /usage), not a skill (1.5.30). */
const AGY_OWN = new Set(["goal", "compact", "schedule", "browser", "plan", "grill-me", "teamwork", "learn", "boost", "usage"]);

/** agy's advertised list as the menu shows it: its own commands, the rest skills. */
export const agyCommandList = (list: { name: string; description?: string }[]): HarnessCommand[] =>
  list.map((c) => ({ name: c.name, description: c.description ?? "", ...(AGY_OWN.has(c.name) ? {} : { skill: true }) }));
