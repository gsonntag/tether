// Slash commands and skills (SPEC §9 Commands): what a harness reports for a session, and how the
// text in the message box reads as one. Pure, for the runner and the page alike.

import type { HarnessId } from "./transcript";

/** One entry of a session's menu. */
export interface HarnessCommand {
  /** without the slash */
  name: string;
  description: string;
  /** what it takes, as the harness words it ("<file>"): picking it waits for them */
  args?: string;
  /** a skill rather than a command */
  skill?: boolean;
  aliases?: string[];
}

/** "/name args" as a command: a path ("/tmp/x") or a word with other punctuation isn't one. */
export function parseCommand(text: string): { name: string; args: string } | undefined {
  const m = text.trim().match(/^\/([A-Za-z0-9_][\w:.-]*)(?:\s+([\s\S]*))?$/);
  return m ? { name: m[1]!, args: (m[2] ?? "").trim() } : undefined;
}

/** What the box is searching the menu for: only "/" and the name so far, at the very start. */
export function menuQuery(text: string): string | undefined {
  return text.match(/^\/([\w:.-]*)$/)?.[1];
}

/** The entries for a search: names starting with it, then names holding it; a plugin's after the session's own. */
export function menuMatches(list: HarnessCommand[], query: string): HarnessCommand[] {
  const q = query.toLowerCase();
  const rank = (c: HarnessCommand) => {
    const name = c.name.toLowerCase();
    const others = (c.aliases ?? []).map((n) => n.toLowerCase());
    const hit = name === q ? -1 : !q || name.startsWith(q) ? 0 : others.some((n) => n.startsWith(q)) ? 1 : [name, ...others].some((n) => n.includes(q)) ? 2 : undefined;
    return hit === undefined ? -1 : hit * 2 + 2 + (c.name.includes(":") ? 1 : 0);
  };
  return list.map((c) => ({ c, r: rank(c) })).filter((x) => x.r >= 0).sort((a, b) => a.r - b.r).map((x) => x.c);
}

/** What picking an entry does: `fill` the box, or `send` it. Enter on a command that takes nothing, or typed in full, sends. */
export function menuPick(c: HarnessCommand, text: string, key: "Enter" | "Tab" | "tap"): "fill" | "send" {
  if (key === "Tab" || key === "tap") return "fill";
  return !c.args || text.trim() === `/${c.name}` ? "send" : "fill";
}

export const needsTerminal = (name: string) => `/${name} needs the terminal.`;

/** What the core does itself with a typed command, instead of passing it on (Adapter.commandRoute). */
export type CommandRoute =
  /** one of Tether's own controls; no value: says what it's set to */
  | { setting: "model" | "effort" | "title" | "mode"; value?: string }
  /** Plan mode on (said when it already is); `then`: a message sent once it is */
  | { plan: true; then?: string }
  /** a new session in the same folder with the same settings, opened; the old one stays (`title`: its name) */
  | { fresh: true; title?: string }
  /** only the harness's TUI can do it */
  | { terminal: true };

/** The names a harness gives Tether's own commands beside the shared ones (OpenCode's /models is /model). */
export interface TetherNames {
  model?: string[];
  effort?: string[];
  /** the permission mode: /mode, and /permissions where the harness has it */
  mode?: string[];
  /** a fresh session: /clear and /new, and the harness's other names for them */
  fresh?: string[];
  /** /plan is Plan mode. Not where /plan is the harness's own (Antigravity's planning workflow). */
  plan?: boolean;
}

/** Tether's own commands, the same on every harness (SPEC §9 Commands): /model, /effort, /rename, /mode, /plan, /clear, /new. */
export function tetherRoute(name: string, args: string, names: TetherNames = {}): CommandRoute | undefined {
  const is = (base: string[], more: string[] = []) => base.includes(name) || more.includes(name);
  const word = args ? { value: args.split(/\s+/)[0] } : {};
  if (is(["model"], names.model)) return { setting: "model", ...word };
  if (is(["effort"], names.effort)) return { setting: "effort", ...word };
  if (name === "rename" && args) return { setting: "title", value: args };
  if (is(["mode"], names.mode)) return { setting: "mode", ...(args ? { value: args } : {}) };
  if (names.plan && name === "plan") return { plan: true, ...(args ? { then: args } : {}) };
  // The name is the argument's first line.
  const title = args.split(/\r?\n/)[0]!.trim();
  if (is(["clear", "new"], names.fresh)) return { fresh: true, ...(title ? { title } : {}) };
  return undefined;
}

/**
 * Each harness's names for Tether's own commands (SPEC §9 Commands, the second table): its
 * adapter's commandRoute, the menu's aliases (withTetherCommands), and a draft's.
 */
export const TETHER_NAMES: Record<HarnessId, TetherNames> = {
  claude: { mode: ["permissions"], plan: true, fresh: ["reset"] },
  codex: { mode: ["permissions"], plan: true },
  // Not /plan: agy's own planning workflow, which it runs.
  antigravity: { mode: ["permissions"] },
  opencode: { model: ["models", "mo"], effort: ["variants"], mode: ["agents"], plan: true },
};

/** Which TetherNames list holds a menu row's other names. */
const ALIASES_OF: Record<string, keyof TetherNames> = { model: "model", effort: "effort", mode: "mode", clear: "fresh" };

/** Tether's own commands as the menu shows them, where the harness's route makes them Tether's. */
const TETHER_COMMANDS: HarnessCommand[] = [
  { name: "model", description: "Switch the model; bare, say which it is", args: "[model]" },
  { name: "effort", description: "Switch the effort; bare, say which it is", args: "[level]" },
  { name: "mode", description: "Switch the permission mode; bare, say which it is", args: "[mode]" },
  { name: "plan", description: "Plan mode; with a message, sent in Plan mode", args: "[message]" },
  { name: "rename", description: "Rename the session", args: "<title>" },
  { name: "clear", description: "A new session here with the same settings (this one stays)", args: "[name]" },
  { name: "new", description: "A new session here with the same settings (this one stays)", args: "[name]" },
];

/**
 * The menu: Tether's own commands first (those `route` makes Tether's), then the harness's list
 * without the rows they replace (Claude Code's own /clear, say, which Tether no longer sends).
 */
export function withTetherCommands(list: HarnessCommand[], route: (name: string, args: string) => CommandRoute | undefined, names: TetherNames = {}): HarnessCommand[] {
  const own = (name: string) => {
    const r = route(name, "x");
    return !!r && !("terminal" in r);
  };
  const rows = new Set(TETHER_COMMANDS.map((c) => c.name));
  // The harness's own names for them (/permissions, /models, /reset), as the menu searches aliases.
  const aliases = (name: string) => {
    const key = ALIASES_OF[name];
    const more = key ? ((names[key] as string[] | undefined) ?? []).filter((n) => !rows.has(n) && own(n)) : [];
    return more.length ? { aliases: more } : {};
  };
  const ours = TETHER_COMMANDS.filter((c) => own(c.name)).map((c) => ({ ...c, ...aliases(c.name) }));
  const taken = new Set(ours.map((c) => c.name));
  return [...ours, ...list.filter((c) => !taken.has(c.name) && !own(c.name)).map((c) => (c.aliases?.some(own) ? { ...c, aliases: c.aliases.filter((n) => !own(n)) } : c))];
}

/** A mode as typed (`/mode accept edits`, `/mode acceptEdits`): its id or its name, case, spaces and dashes aside. */
export function findMode<T extends { id: string; label: string }>(modes: T[], typed: string): T | undefined {
  const key = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
  const k = key(typed);
  return k ? (modes.find((m) => key(m.id) === k) ?? modes.find((m) => key(m.label) === k)) : undefined;
}
