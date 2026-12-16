// Antigravity's commands (SPEC §9 Commands): the list is what agy advertises over ACP
// (availableCommands: its workflows, /usage and skills), which go to agy as typed. Its other TUI
// commands aren't advertised, and Tether answers the ones it has itself.

import { tetherRoute, type CommandRoute } from "../../../../shared/commands";

/** /model, /effort, /rename, /mode (and agy's /permissions), /clear and /new. Not /plan: agy's own planning workflow, which it runs. */
export function agyCommandRoute(name: string, args: string): CommandRoute | undefined {
  return tetherRoute(name, args, { mode: ["permissions"] });
}
