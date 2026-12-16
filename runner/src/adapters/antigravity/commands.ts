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

/** What agy's ACP advertises that is its own (its workflows and /usage), not a skill (1.5.30). */
const AGY_OWN = new Set(["goal", "compact", "schedule", "browser", "plan", "grill-me", "teamwork", "learn", "boost", "usage"]);

/** agy's advertised list as the menu shows it: its own commands, the rest skills. */
export const agyCommandList = (list: { name: string; description?: string }[]): HarnessCommand[] =>
  list.map((c) => ({ name: c.name, description: c.description ?? "", ...(AGY_OWN.has(c.name) ? {} : { skill: true }) }));
