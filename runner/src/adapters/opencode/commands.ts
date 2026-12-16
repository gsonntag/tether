// OpenCode's commands (SPEC §9 Commands): the list is the server's (GET /command: init, review,
// custom commands, MCP prompts and skills), which run through POST /session/:id/command. Its TUI's
// own commands aren't on the server, and Tether answers the ones it has itself.

import { parseCommand, TETHER_NAMES, tetherRoute, type CommandRoute, type HarnessCommand } from "../../../../shared/commands";

/**
 * OpenCode's TUI commands and their aliases (1.19.6), which its server doesn't list. Typed while a
 * turn runs they wait for it like any command (isCommand), instead of reaching the model as text.
 */
const TUI_ONLY = new Set([
  "agents", "clear", "compact", "connect", "continue", "copy", "debug", "diff", "editor", "exit", "export", "fork", "help", "mcps", "mo", "models",
  "move", "new", "org", "orgs", "q", "quit", "redo", "rename", "resume", "sessions", "skills", "status", "summarize", "switch-org", "themes",
  "thinking", "timeline", "timestamps", "toggle-thinking", "toggle-timestamps", "undo", "update", "variants", "warp", "workspaces",
]);

export const isTuiCommand = (text: string) => TUI_ONLY.has(parseCommand(text)?.name ?? "");

/**
 * Tether's own commands (SPEC §9 Commands), by OpenCode's names too: /model (its /models, /mo),
 * /effort (its /variants: a model's variant is Tether's effort), /mode (its /agents: Tether's modes
 * are agents), /plan (its plan agent), /resume (its /sessions, /continue), and the rest every
 * harness shares. Its own /undo and /redo are its server's revert and unrevert; /compact
 * (/summarize) goes to the driver, which runs its server's summarize as a turn. Its other TUI
 * commands have no server call Tether makes: "needs the terminal", never prompt text.
 */
export function opencodeCommandRoute(name: string, args: string): CommandRoute | undefined {
  if (name === "undo" || name === "redo") return { harness: name };
  if (name === "compact" || name === "summarize") return undefined;
  return tetherRoute(name, args, TETHER_NAMES.opencode) ?? (TUI_ONLY.has(name) ? { terminal: true } : undefined);
}

/** /compact, as OpenCode's TUI names it too: its server's summarize (OcDriver.send). */
export const isCompact = (name: string | undefined) => name === "compact" || name === "summarize";

const opens = (name: string, description: string): HarnessCommand => ({ name, description, terminal: "opens" });
const needs = (name: string, description: string): HarnessCommand => ({ name, description, terminal: "needs" });

/**
 * OpenCode's TUI-only commands for the menu (SPEC §9 Commands, commands.md §4 classes C and D,
 * 1.19.6, its own words): "opens" ones open its terminal beside Tether (shared), where you type
 * them (Tether can't read OpenCode's screen, so it types nothing); "needs" ones are providers, organizations, updates, and moving the session to another
 * folder or workspace, never typed for you. Left out as pointless in Tether: debug, editor, exit,
 * help, themes, thinking, timeline, timestamps.
 */
export const OPENCODE_TERMINAL_COMMANDS: HarnessCommand[] = [
  opens("mcps", "Toggle MCP servers"),
  opens("skills", "Skills"),
  needs("connect", "Connect provider"),
  needs("move", "Move to another project dir"),
  needs("org", "Switch organization"),
  needs("update", "Update OpenCode"),
  needs("warp", "Move to another workspace"),
  needs("workspaces", "Switch workspace"),
];
