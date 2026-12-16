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
  /** one of Tether's own commands (tetherRoute), the same on every harness */
  tether?: boolean;
  /** someone's own command rather than the harness's: the user's, a project's, a plugin's or an MCP server's prompt */
  custom?: boolean;
  /**
   * Only the harness's own terminal UI does it (commands.md classes C and D). "opens": picking it
   * opens that terminal (and, `typed`, types it into its box). "needs": an account or global
   * setting, or one that would act on its own; never typed for you, the menu only says so.
   */
  terminal?: "opens" | "needs";
  /**
   * An "opens" one Tether types into the terminal's box for you once its prompt is up (openTerminal's
   * `type`), never pressing Enter: you do, there. Absent: the terminal only opens (Tether can't read
   * that harness's screen, so it can't tell its prompt from a question), and you type it.
   */
  typed?: boolean;
}

/** The menu's sections, in order: Tether's own, the harness's, skills, then custom commands. */
export type CommandGroup = "tether" | "harness" | "skill" | "custom";
export const COMMAND_GROUPS: CommandGroup[] = ["tether", "harness", "skill", "custom"];
export const groupOf = (c: HarnessCommand): CommandGroup => (c.tether ? "tether" : c.skill ? "skill" : c.custom ? "custom" : "harness");
/** A section's header; the harness's is its name ("Claude Code"). */
export const groupLabel = (g: CommandGroup, harness = "Commands") => (g === "tether" ? "Tether" : g === "skill" ? "Skills" : g === "custom" ? "Custom commands" : harness);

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
/** How well an entry matches a search: lower is better, -1 no match. */
function menuRank(c: HarnessCommand, q: string): number {
  const name = c.name.toLowerCase();
  const others = (c.aliases ?? []).map((n) => n.toLowerCase());
  const hit = name === q ? -1 : !q || name.startsWith(q) ? 0 : others.some((n) => n.startsWith(q)) ? 1 : [name, ...others].some((n) => n.includes(q)) ? 2 : undefined;
  return hit === undefined ? -1 : hit * 2 + 2 + (c.name.includes(":") ? 1 : 0);
}

export function menuMatches(list: HarnessCommand[], query: string): HarnessCommand[] {
  const q = query.toLowerCase();
  return list.map((c) => ({ c, r: menuRank(c, q) })).filter((x) => x.r >= 0).sort((a, b) => a.r - b.r).map((x) => x.c);
}

/**
 * The menu for a search, in sections (COMMAND_GROUPS), each in menuMatches's order. `active`: the
 * entry the box starts on, the best match of all (a whole name typed is picked by Enter even when
 * an earlier section only holds it inside a name). `starts`: where each section begins.
 */
export function menuGroups(list: HarnessCommand[], query: string): { items: HarnessCommand[]; starts: { group: CommandGroup; at: number }[]; active: number } {
  const ranked = menuMatches(list, query);
  const items: HarnessCommand[] = [];
  const starts: { group: CommandGroup; at: number }[] = [];
  for (const g of COMMAND_GROUPS) {
    const in_ = ranked.filter((c) => groupOf(c) === g);
    if (!in_.length) continue;
    starts.push({ group: g, at: items.length });
    items.push(...in_);
  }
  // The first entry, in the menu's order, that matches as well as any.
  const q = query.toLowerCase();
  const best = ranked[0] ? menuRank(ranked[0], q) : 0;
  return { items, starts, active: Math.max(0, items.findIndex((c) => menuRank(c, q) === best)) };
}

/**
 * What picking an entry does: `fill` the box, or `send` it. Enter on a command that takes nothing,
 * or typed in full, sends. A terminal's own command `terminal`: it opens there (class C), or the
 * menu says it needs the terminal (class D, `needs`). Tab only ever fills the box.
 */
export function menuPick(c: HarnessCommand, text: string, key: "Enter" | "Tab" | "tap"): "fill" | "send" | "terminal" | "needs" {
  if (key === "Tab") return "fill";
  if (c.terminal === "needs") return "needs";
  if (c.terminal === "opens") return "terminal";
  if (key === "tap") return "fill";
  return !c.args || text.trim() === `/${c.name}` ? "send" : "fill";
}

/** What the menu says of a terminal's own command that it can't type for you (class D). */
export const needsTerminalHint = (name: string, harness: string) => `/${name} needs the terminal: open ${harness}'s terminal from ⋯ and type it there.`;

/** What the box says once an "opens" one is picked: typed there for you to run, or for you to type. */
export const opensTerminalHint = (c: HarnessCommand, harness: string) => (c.typed ? `/${c.name} is typed in ${harness}'s terminal: press Enter there to run it.` : `Type /${c.name} in ${harness}'s terminal.`);

export const needsTerminal = (name: string) => `/${name} needs the terminal.`;

/**
 * What a notice asks the page to do (SPEC §9 Commands): its button, and what the page that sent the
 * command does at once (Msg.actionFor). Tether's answer to a command the browser carries out.
 */
export type NoticeAction =
  /** open Diff; `turn`: in its Turn scope (/rewind, /undo) */
  | { kind: "diff"; scope?: "turn" }
  /** Settings → Usage */
  | { kind: "usage" }
  /** the session list: the search panel on `query`, else Home on a phone and the search panel elsewhere */
  | { kind: "sessions"; query?: string }
  /** copy a reply: the parts Copy takes from message `msgId` */
  | { kind: "copy"; msgId: string; parts: number[] }
  /** download the transcript as Markdown (exportTranscript) */
  | { kind: "export" }
  /** Settings → Credentials, at the session's harness: signing in and out */
  | { kind: "login" }
  /** a side chat beside the session, asked `question` */
  | { kind: "side"; question?: string }
  /** open the session the notice links to (Msg.link): a fork */
  | { kind: "open" }
  /** a command that costs money, asked first: Run sends `text` to the harness as typed; `answer` once answered */
  | { kind: "confirm"; text: string; answer?: "run" | "cancel" };

/** What the core does itself with a typed command, instead of passing it on (Adapter.commandRoute). */
export type CommandRoute =
  /** one of Tether's own controls; no value: says what it's set to */
  | { setting: "model" | "effort" | "title" | "mode"; value?: string }
  /** Plan mode on (said when it already is); `then`: a message sent once it is */
  | { plan: true; then?: string }
  /** a new session in the same folder with the same settings, opened; the old one stays (`title`: its name) */
  | { fresh: true; title?: string }
  /** a fork of the whole session (its finished turns), opened */
  | { fork: true }
  /** a notice with the session's harness, model, effort, mode, source, folder and context */
  | { status: true }
  /** a notice with the folder */
  | { folder: true }
  /** the browser does it: a notice with the action, done at once by the page that sent the command */
  | { act: "diff" | "turn" | "usage" | "sessions" | "export" | "login" | "side"; arg?: string }
  /** copy the reply that ends the `copy`th finished turn back (1: the last) */
  | { copy: number }
  /** asked first (decision 4): `confirm` says what it costs; Run sends the command to the harness as typed */
  | { confirm: string }
  /** the harness's own call for it (Driver.command), with no turn: OpenCode's /undo and /redo */
  | { harness: "undo" | "redo" }
  /** only the harness's TUI can do it */
  | { terminal: true };

/** A route the core answers at once, even while a turn runs: it neither changes the session nor reaches the harness. */
export const instantRoute = (r: CommandRoute) => "act" in r || "copy" in r || "status" in r || "folder" in r || "confirm" in r;

/**
 * A route that stands in for one of the harness's built-in commands (/status, /diff, /copy, /export,
 * /fork, /resume, /usage, OpenCode's /undo): a custom command or skill of the person's with that
 * name is theirs, and goes to the harness (theirs).
 */
export const standInRoute = (r: CommandRoute) => "act" in r || "copy" in r || "status" in r || "folder" in r || "harness" in r || "fork" in r;

/**
 * Whether a typed name with this route is the harness's after all: a TUI-only name its list has at
 * all (an agy workflow called /context), or a stand-in's name its list has as a custom command or a
 * skill (an OpenCode command called /status). `row`: that name in the harness's list.
 */
export const theirs = (route: CommandRoute, row: HarnessCommand | undefined) => !!row && ("terminal" in route || (standInRoute(route) && !!(row.custom || row.skill)));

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
  /** the session list: /resume, and the harness's names (agy's /switch, OpenCode's /sessions) */
  resume?: string[];
  /** a fork: /fork and /branch, and others */
  fork?: string[];
  /** Diff's Turn scope: /rewind, and /undo where the harness's undo is the files' (agy) */
  turn?: string[];
  /** the Usage page: /usage and /credits, and others (Claude's /cost, /stats) */
  usage?: string[];
  /** commands that cost money, asked first: name → what to say */
  confirm?: Record<string, string>;
  /** names that stay the harness's: Tether doesn't answer them (OpenCode's own /undo) */
  own?: string[];
}

/**
 * Tether's own commands, the same on every harness (SPEC §9 Commands): /model, /effort, /rename,
 * /mode, /plan, /clear, /new, /fork, /resume, /copy, /diff, /rewind, /export, /usage, /status,
 * /login, /logout, /btw.
 */
export function tetherRoute(name: string, args: string, names: TetherNames = {}): CommandRoute | undefined {
  if (names.own?.includes(name)) return undefined;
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
  if (is(["fork", "branch"], names.fork)) return { fork: true };
  if (is(["resume"], names.resume)) return { act: "sessions", ...(args ? { arg: args } : {}) };
  if (name === "copy") return { copy: /^\d+$/.test(args) ? Math.max(1, Number(args)) : 1 };
  if (name === "diff") return { act: "diff" };
  if (is(["rewind"], names.turn)) return { act: "turn" };
  if (name === "export") return { act: "export" };
  if (is(["usage", "credits"], names.usage)) return { act: "usage" };
  if (name === "status") return { status: true };
  if (name === "login" || name === "logout") return { act: "login" };
  if (name === "btw" || name === "side") return { act: "side", ...(args ? { arg: args } : {}) };
  const cost = names.confirm?.[name];
  if (cost) return { confirm: cost };
  return undefined;
}

/** What the commands that cost money cost, asked before they run (decision 4): Claude Code's. */
const CLAUDE_CONFIRM: Record<string, string> = {
  ultrareview: "/ultrareview runs a cloud review that costs about $5–25 on your account.",
  "usage-credits": "/usage-credits manages extra usage, which is billed to your account.",
  "extra-usage": "/extra-usage manages extra usage, which is billed to your account.",
};

/**
 * Each harness's names for Tether's own commands (SPEC §9 Commands, the second table): its
 * adapter's commandRoute, the menu's aliases (withTetherCommands), and a draft's.
 */
export const TETHER_NAMES: Record<HarnessId, TetherNames> = {
  claude: { mode: ["permissions"], plan: true, fresh: ["reset"], usage: ["cost", "stats"], confirm: CLAUDE_CONFIRM },
  codex: { mode: ["permissions"], plan: true },
  // Not /plan: agy's own planning workflow, which it runs.
  antigravity: { mode: ["permissions"], resume: ["switch"], turn: ["undo"], usage: ["quota"] },
  opencode: { model: ["models", "mo"], effort: ["variants"], mode: ["agents"], plan: true, resume: ["sessions", "continue"] },
};

/** A menu row's other names: the shared ones that have no row of their own, and which TetherNames list holds the harness's. */
const ALIASES_OF: Record<string, [keyof TetherNames | undefined, string[]]> = {
  model: ["model", []],
  effort: ["effort", []],
  mode: ["mode", []],
  clear: ["fresh", []],
  fork: ["fork", ["branch"]],
  resume: ["resume", []],
  rewind: ["turn", []],
  usage: ["usage", ["credits"]],
  login: [undefined, ["logout"]],
};

/** Tether's own commands as the menu shows them, where the harness's route makes them Tether's. */
const TETHER_COMMANDS: HarnessCommand[] = [
  { name: "model", description: "Switch the model; bare, say which it is", args: "[model]" },
  { name: "effort", description: "Switch the effort; bare, say which it is", args: "[level]" },
  { name: "mode", description: "Switch the permission mode; bare, say which it is", args: "[mode]" },
  { name: "plan", description: "Plan mode; with a message, sent in Plan mode", args: "[message]" },
  { name: "rename", description: "Rename the session", args: "<title>" },
  { name: "clear", description: "A new session here with the same settings (this one stays)", args: "[name]" },
  { name: "new", description: "A new session here with the same settings (this one stays)", args: "[name]" },
  { name: "fork", description: "Fork this session and open the fork" },
  { name: "status", description: "Harness, model, effort, mode, source, folder and context" },
  { name: "diff", description: "Open Diff" },
  { name: "rewind", description: "Diff's Turn scope: restore files to before a turn" },
  { name: "undo", description: "Undo the last turn: its files and messages (/redo brings them back)" },
  { name: "redo", description: "Bring back what /undo took" },
  { name: "copy", description: "Copy the last reply; /copy 2, the one before", args: "[n]" },
  { name: "export", description: "Download the transcript as Markdown" },
  { name: "resume", description: "Find another session", args: "[words]" },
  { name: "usage", description: "Open Usage" },
  { name: "login", description: "Sign in or out in Tether's settings" },
];

/**
 * The menu: Tether's own commands first (those `route` makes Tether's), then the harness's list
 * without the rows they replace (Claude Code's own /clear, say, which Tether no longer sends).
 */
export function withTetherCommands(list: HarnessCommand[], route: (name: string, args: string) => CommandRoute | undefined, names: TetherNames = {}): HarnessCommand[] {
  // A custom command or skill with a stand-in's name is the person's (theirs): its row stays, and Tether's goes.
  const listed = new Map(list.map((c) => [c.name, c]));
  // Asked first, it's still the harness's command: its row stays.
  const own = (name: string) => {
    const r = route(name, "x");
    return !!r && !("terminal" in r) && !("confirm" in r) && !theirs(r, listed.get(name));
  };
  // A row for what its name does here: /undo and /redo are rows only where they're the harness's
  // own undo (OpenCode's); agy's /undo is Diff's Turn scope, an alias of /rewind.
  const fits = (name: string) => {
    if (!own(name)) return false;
    return name === "undo" || name === "redo" ? "harness" in route(name, "x")! : true;
  };
  const rows = new Set(TETHER_COMMANDS.filter((c) => fits(c.name)).map((c) => c.name));
  // The harness's own names for them (/permissions, /models, /reset), as the menu searches aliases.
  const aliases = (name: string) => {
    const [key, base] = ALIASES_OF[name] ?? [undefined, []];
    const more = [...base, ...((key ? (names[key] as string[] | undefined) : undefined) ?? [])].filter((n) => !rows.has(n) && own(n));
    return more.length ? { aliases: more } : {};
  };
  const ours = TETHER_COMMANDS.filter((c) => rows.has(c.name)).map((c) => ({ ...c, tether: true, ...aliases(c.name) }));
  const taken = new Set(ours.map((c) => c.name));
  return [...ours, ...list.filter((c) => !taken.has(c.name) && !own(c.name)).map((c) => (c.aliases?.some(own) ? { ...c, aliases: c.aliases.filter((n) => !own(n)) } : c))];
}

/**
 * The whole menu (SPEC §9 Commands): Tether's own first (withTetherCommands), the harness's list,
 * and the harness's terminal-only commands (`terminal`, classes C and D) its list leaves out. One of
 * those the list has too is marked as the terminal's (`terminal`, and `typed` as the terminal's list says).
 */
export function commandMenu(list: HarnessCommand[], route: ((name: string, args: string) => CommandRoute | undefined) | undefined, terminal: HarnessCommand[] = [], names: TetherNames = {}): HarnessCommand[] {
  const byName = new Map(terminal.map((c) => [c.name, c]));
  const marked = list.map((c) => {
    const t = byName.get(c.name);
    if (!t) return c;
    // The terminal's marks, both: where it goes and whether Tether types it there.
    const { typed: _typed, ...row } = c;
    return { ...row, terminal: t.terminal, ...(t.typed ? { typed: true } : {}) };
  });
  const have = new Set(list.map((c) => c.name));
  const all = [...marked, ...terminal.filter((c) => !have.has(c.name))];
  return route ? withTetherCommands(all, route, names) : all;
}

/** A mode as typed (`/mode accept edits`, `/mode acceptEdits`): its id or its name, case, spaces and dashes aside. */
export function findMode<T extends { id: string; label: string }>(modes: T[], typed: string): T | undefined {
  const key = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
  const k = key(typed);
  return k ? (modes.find((m) => key(m.id) === k) ?? modes.find((m) => key(m.label) === k)) : undefined;
}
