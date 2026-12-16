// Antigravity's commands (SPEC §9 Commands): the list is what agy advertises over ACP
// (availableCommands: its workflows, /usage and skills), which go to agy as typed. Its other TUI
// commands aren't advertised, and Tether answers the ones it has itself.

import { TETHER_NAMES, tetherRoute, type CommandRoute } from "../../../../shared/commands";

/**
 * agy's TUI commands (1.5.30) that its ACP doesn't advertise, aliases too. Typed in the chat they'd
 * reach the model as text, so they're answered "needs the terminal", and typed while a turn runs
 * they wait for it like any command. Not /usage, which ACP advertises.
 */
const TUI_ONLY = new Set([
  "add-dir", "agents", "artifact", "branch", "btw", "changelog", "config", "context", "copy", "credits", "diff", "exit", "feedback", "fork", "help",
  "hooks", "keybindings", "logout", "mcp", "open", "plugin", "projects", "quit", "record", "remote-control", "resume", "rewind", "settings",
  "skills", "statusline", "switch", "tasks", "theme", "thinking", "title", "undo", "voice",
]);

/** /model, /effort, /rename, /mode (and agy's /permissions), /clear and /new. Not /plan: agy's own planning workflow, which it runs. */
export function agyCommandRoute(name: string, args: string): CommandRoute | undefined {
  return tetherRoute(name, args, TETHER_NAMES.antigravity) ?? (TUI_ONLY.has(name) ? { terminal: true } : undefined);
}
