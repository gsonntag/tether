// What Claude Code offers a session (SPEC §9 Commands). A live session asks its own process;
// otherwise a throwaway process in the session's folder is asked (no prompt, nothing saved).

import { query, type SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import { open } from "node:fs/promises";
import { needsTerminal, parseCommand, TETHER_NAMES, tetherRoute, type CommandRoute, type HarnessCommand } from "../../../../shared/commands";
import { CLAUDE_BIN } from "./bin";
import type { CredentialSnapshot } from "../../credentials";
import { claudeAuthSettings, claudeEnv } from "./credentials";

/**
 * Argument hints Claude Code can't report: it lists /goal's non-interactive form, which has none,
 * though the command takes a condition (2.1.316).
 */
const ARG_HINTS: Record<string, string> = { goal: "[<condition> | clear]" };

/**
 * Commands that change Claude Code's account or global settings, which Tether never runs from the
 * chat. Not reported as such by Claude Code: /config is listed like any other, and the rest aren't
 * listed at all.
 */
const TERMINAL_ONLY = new Set(["config", "settings", "login", "logout", "install", "plugin", "plugins"]);

/**
 * Claude Code's TUI commands its SDK doesn't list (2.1.346): sent from the chat, Claude Code refuses
 * them ("isn't available in this environment"). Typed while a turn runs they wait for it like any
 * command (isTuiCommand), instead of reaching the model as text.
 */
const TUI_ONLY = new Set([
  "access", "add-dir", "autofix-pr", "background", "branch", "btw", "buddy", "bug", "cd", "changelog", "chrome", "claude-in-chrome", "copy",
  "design-login", "diff", "exit", "export", "feedback", "fork", "help", "hooks", "ide", "install-github-app", "install-slack-app", "keybindings",
  "memory", "mobile", "passes", "permissions", "plan", "powerup", "privacy-settings", "quit", "radio", "rate-limit-options", "release-notes",
  "remote-control", "remote-env", "restart", "resume", "rewind", "sandbox", "send-to-project", "ship", "skills", "status", "statusline",
  "steward", "stickers", "subtask", "tasks", "teleport", "terminal-setup", "theme", "tui", "upgrade", "voice", "web-setup", "workflows",
]);

/** A TUI command typed in the chat: Claude Code's own list doesn't have it, but it's a command all the same. */
export function isTuiCommand(text: string, terminal: ReadonlySet<string> = new Set()): boolean {
  const c = parseCommand(text);
  return !!c && (TUI_ONLY.has(c.name) || TERMINAL_ONLY.has(c.name) || terminal.has(c.name));
}

/**
 * Tether's own commands (SPEC §9 Commands); /clear (and Claude Code's /new, /reset) never reach
 * Claude Code, so its conversation never changes under Tether. /usage (its /cost, /stats) is
 * Tether's Usage page, /login and /logout its settings; /ultrareview and /usage-credits are asked
 * about first.
 */
export function claudeCommandRoute(name: string, args: string): CommandRoute | undefined {
  return tetherRoute(name, args, TETHER_NAMES.claude) ?? (TERMINAL_ONLY.has(name) ? { terminal: true } : undefined);
}

export { needsTerminal };

/**
 * The only commands Tether types into Claude Code's box for you (SPEC §9 Commands; you press Enter
 * there): ones that just open a dialog or a list in its TUI, start no model turn, edit no file or
 * setting by themselves, and move nothing. Checked against the installed 2.1.348:
 * - none of them is in the SDK's `supportedCommands()` (48 rows, asked with no turn), which has every
 *   prompt command and skill Claude Code runs without a TUI (compact, context, doctor, init,
 *   security-review, simplify, …): they are its TUI's own local-JSX dialogs;
 * - in the binary's strings their descriptions sit with the other dialogs' ("View hook
 *   configurations for tool events", "Edit CLAUDE.md files and memory settings", "Add a working
 *   directory", "List available skills", "View and manage this session's background work", "Browse
 *   running and completed workflows", "View release notes"), with no progress message ("running
 *   …"), which a prompt command has.
 * /memory opens a picker of CLAUDE.md files (choosing one opens your editor); /add-dir asks for a
 * folder. Not typed, though they only open in the terminal: /doctor, a bundled prompt command
 * (`supportedCommands()` lists it, alias checkup; the binary's "running checkup") whose turn edits
 * settings and memory files; /claude-in-chrome, a bundled skill (the binary has its "When the user
 * wants to interact with web pages … Always invoke BEFORE …"), a model turn.
 */
/**
 * Typing for you is off for now (review round 5 found the screen reader can't tell the folder trust
 * question from other questions, so a type could land after the person answered one). The dialogs
 * verified harmless, for when it's turned back on: add-dir, hooks, memory, release-notes, skills,
 * tasks, workflows. Until then a pick opens the terminal and says what to type there.
 */
export const CLAUDE_TYPE_CANDIDATES = ["add-dir", "hooks", "memory", "release-notes", "skills", "tasks", "workflows"];
const TYPED = new Set<string>();

/** Opens its terminal; typed into its box for you only when on TYPED (its screen is read: never into a question). */
const opens = (name: string, description: string): HarnessCommand => ({ name, description, terminal: "opens", ...(TYPED.has(name) ? { typed: true } : {}) });
const needs = (name: string, description: string): HarnessCommand => ({ name, description, terminal: "needs" });

/**
 * Claude Code's TUI-only commands for the menu (SPEC §9 Commands, commands.md §1 classes C and D,
 * 2.1.346, its own words): "opens" ones open its terminal (typed into its box for you, for you to
 * run with Enter there, only the TYPED ones; the rest you type there); "needs" ones are account,
 * install or global settings, never typed for you (and /chrome, Claude in Chrome's global
 * settings; /cd, which would move the session out of its folder under Tether; /statusline, a turn
 * that writes ~/.claude/settings.json; /autofix-pr, a cloud agent pushing to the PR, spending
 * without a question; /teleport, which swaps the conversation under Tether). Claude Code can't
 * report these as such. Left out as pointless in Tether: background, buddy, color, exit, focus,
 * help, ide, keybindings, mobile, powerup, radio, restart, stickers, terminal-setup, theme, tui,
 * voice; and remote-control, which hands the session to claude.ai.
 */
export const CLAUDE_TERMINAL_COMMANDS: HarnessCommand[] = [
  opens("add-dir", "Add a working directory"),
  needs("chrome", "Open Claude in Chrome settings"),
  opens("claude-in-chrome", "Let Claude browse and interact with pages in your Chrome"),
  opens("doctor", "Health-check your setup and fix issues"),
  opens("hooks", "View hook configurations for tool events"),
  opens("memory", "Edit CLAUDE.md files and memory settings"),
  opens("release-notes", "View release notes"),
  needs("send-to-project", "Send this session's work to a Claude Project"),
  needs("ship", "Open a pull request if there is none, review your change, then watch it"),
  opens("skills", "List available skills"),
  needs("steward", "Watch your open pull request in this session and fix what comes up"),
  needs("subtask", "Send a subagent off with your full context; its result comes back here"),
  opens("tasks", "View and manage this session's background work"),
  opens("workflows", "Browse running and completed workflows"),
  needs("access", "View the verification programs your account is in"),
  needs("bug", "Report a bug or share your session"),
  needs("cd", "Move this session to a new working directory"),
  needs("config", "Open settings"),
  needs("design-login", "Authorize design-system access with your claude.ai account"),
  needs("feedback", "Send feedback to Anthropic or report a bug"),
  needs("install", "Install Claude Code's native build"),
  needs("install-github-app", "Set up Claude GitHub Actions for a repository"),
  needs("install-slack-app", "Install the Claude Slack app"),
  needs("passes", "Share a free week of Claude Code with friends"),
  needs("plugin", "Manage Claude Code plugins"),
  needs("privacy-settings", "View and update your privacy settings"),
  needs("rate-limit-options", "Manage usage limits and upgrade options"),
  needs("remote-env", "Choose the default environment for cloud agents"),
  needs("sandbox", "Configure the sandbox"),
  needs("upgrade", "Upgrade your plan"),
  needs("web-setup", "Set up cloud sessions with your GitHub account"),
  needs("teleport", "Resume a cloud session here"),
  needs("statusline", "Set up the status line"),
  needs("autofix-pr", "Monitor and autofix any issues with the current PR"),
];

/**
 * Listed by Claude Code but no use in Tether's menu: what its init calls terminal-only (a list asked
 * with no turn doesn't say so), the internal ones, and debugging.
 */
const HIDDEN = new Set(["color", "focus", "reload-plugins", "heapdump", "workflow-launch-exec"]);

/** Claude Code's list as the menu shows it. `terminal`: what the init message says only suits a terminal. */
export function commandList(list: SlashCommand[], skills: ReadonlySet<string>, terminal: ReadonlySet<string> = new Set()): HarnessCommand[] {
  const out = new Map<string, HarnessCommand>();
  // A Claude Code that doesn't mark its own (builtin) can't tell custom commands apart either.
  const marks = list.some((c) => c.builtin);
  for (const c of list) {
    if (!c.name || c.name.startsWith("__") || TERMINAL_ONLY.has(c.name) || terminal.has(c.name) || HIDDEN.has(c.name) || c.description.startsWith("(removed)")) continue;
    // Rows can share a name: the marked row is the one /name runs.
    if (out.has(c.name) && !c.builtin) continue;
    const args = c.argumentHint || ARG_HINTS[c.name];
    out.set(c.name, {
      name: c.name,
      description: c.description.replace(/\s+/g, " ").trim(),
      ...(args ? { args } : {}),
      // Not Claude Code's own: the user's, a project's, a plugin's or an MCP server's.
      ...(skills.has(c.name) ? { skill: true } : c.builtin || !marks ? {} : { custom: true }),
      ...(c.aliases?.length ? { aliases: c.aliases } : {}),
    });
  }
  return [...out.values()];
}

const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; list: Promise<HarnessCommand[]> }>();

/**
 * The list for a folder with no live process (a stored session, a draft's listFolderCommands),
 * kept a minute per folder and account. `credential`: a Claude account's own config folder, where
 * its plugins are (its skills, commands and settings are the shared ones).
 */
export function claudeCommands(projectPath: string, credential?: CredentialSnapshot): Promise<HarnessCommand[]> {
  const account = credential?.claudeAccount ? credential : undefined;
  const key = `${account?.claudeAccount?.configDir ?? ""}\u0000${projectPath}`;
  const had = cache.get(key);
  if (had && Date.now() - had.at < CACHE_MS) return had.list;
  const list = fetchCommands(projectPath, account);
  cache.set(key, { at: Date.now(), list });
  list.catch(() => cache.delete(key));
  return list;
}

async function fetchCommands(cwd: string, credential?: CredentialSnapshot): Promise<HarnessCommand[]> {
  async function* idle(): AsyncGenerator<never> {
    await new Promise(() => {});
  }
  const q = query({
    prompt: idle(),
    options: { cwd, persistSession: false, tools: [], settingSources: ["user", "project", "local"], settings: claudeAuthSettings(), systemPrompt: { type: "preset", preset: "claude_code" }, env: claudeEnv(credential), pathToClaudeCodeExecutable: CLAUDE_BIN } as any,
  });
  try {
    const timeout = Bun.sleep(20_000).then(() => Promise.reject(new Error("Claude Code didn't list its commands.")));
    const [list, skills] = await Promise.race([Promise.all([q.supportedCommands(), q.reloadSkills().catch(() => ({ skills: [] }))]), timeout]);
    return commandList(list, new Set(skills.skills.map((s) => s.name)));
  } finally {
    try {
      q.close();
    } catch {}
  }
}

/** How a /goal stands in the session's store: its last evaluation, newest first in the tail. */
export async function lastGoalStatus(file: string | undefined): Promise<{ uuid: string; met: boolean; reason: string } | undefined> {
  if (!file) return undefined;
  const f = await open(file, "r").catch(() => undefined);
  if (!f) return undefined;
  try {
    const { size } = await f.stat();
    const length = Math.min(size, 256 * 1024);
    const { buffer } = await f.read(Buffer.alloc(length), 0, length, size - length);
    for (const line of buffer.toString("utf8").split("\n").reverse()) {
      if (!line.includes('"goal_status"')) continue;
      try {
        const e = JSON.parse(line);
        if (e.attachment?.type === "goal_status" && !e.attachment.sentinel) return { uuid: e.uuid, met: !!e.attachment.met, reason: String(e.attachment.reason ?? "") };
      } catch {}
    }
    return undefined;
  } finally {
    await f.close();
  }
}
