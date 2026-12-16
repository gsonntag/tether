import type { SessionCost } from "../../../shared/costs";
import { isAccountSource, isSubscriptionSource } from "../../../shared/credentials";
// Terminal mode (SPEC §8): the harness's own TUI in tmux, mirrored to browsers, and the project's
// plain shells beside it.
//
// Handoff (capabilities.terminal = "handoff", Claude): two processes can't drive one session, so
// control moves. Opening the terminal stops the turn if asked to (the UI asks first), closes the
// driver (the harness flushes its store), cancels open requests (the TUI asks again), holds queued
// messages, and starts the TUI on the same session in tmux. The mode becomes `terminal`: the TUI
// drives and Tether doesn't follow its turns (no Working or idle, no turn pushes): the transcript is
// tailed from the store (read-only), messages sent meanwhile wait in Tether's queue for Back to
// Tether, and the one thing tracked is "Needs you", best-effort and add-only: set by Claude's hooks
// (PermissionRequest, Elicitation, Notification), cleared only on evidence (the TUI's screen shows
// its prompt again for a few seconds, no dialog) or by leaving the terminal. Back to Tether (the UI
// asks first) quits the TUI (/exit at an empty prompt, else Esc and Ctrl-C; killed after 5 s) and
// resumes the driver on the same session from the store: the mode becomes `live`. If the TUI exits
// by itself, `stored`.
//
// Shared (capabilities.terminal = "shared", Codex): the TUI joins the live thread beside Tether.
// The session goes live first if it isn't (Tether stays attached, so requests, status and the
// transcript keep working), nothing changes mode, and both can type; closing just detaches, and
// Back to Tether only quits the TUI.
//
// Every terminal is its own tmux session (tmux.ts), so it survives a runner restart: at start the
// runner lists them and readopts the TUIs. Each attached browser gets its own PTY (attach.ts).

import { existsSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { parseSessionId, sessionId as makeId } from "../../../shared/ids";
import { decodeChunk } from "../../../shared/wire";
import { parseCommand } from "../../../shared/commands";
import { TERMINAL_BUSY, TERMINAL_CLOSED, TERMINAL_TEXT_MAX, type RunnerToServer, type ShellInfo } from "../../../shared/protocol";
import { agentOf, type LiveState, type Msg } from "../../../shared/transcript";
import type { QuitStep, ScreenRead, TerminalLaunch, TerminalOpts } from "../core/adapter";
import type { LiveControl } from "../core/live";
import type { Session } from "../core/session";
import type { SessionCore } from "../core/sessions";
import { MessageQueue } from "../core/queue";
import { Transcript } from "../core/transcript";
import { Attaches, type AttachSink, type SpawnPty } from "./attach";
import { PRIMARY } from "../core/upstreams";
import { HookServer, type HookReport } from "./hooks";
import { tailBytes } from "../../../shared/shellRun";
import { cleanEnv, forProgram, LEAVE_KEY, projectKey, shellName, swipeKeys, Tmux, tuiName } from "./tmux";

/** How many times the box is read after typing (typePollMs apart) for it to hold just the command. */
const TYPE_CHECKS = 8;
/** The longest openTerminal `typeId` taken (a page's random id is far shorter). */
const TYPE_ID_MAX = 100;

export interface TerminalOptions {
  core: SessionCore;
  live: LiveControl;
  tmux: Tmux;
  /** sends to the app; false when disconnected (every attach's, unless `sinkFor`) */
  send?: (m: RunnerToServer) => boolean;
  /** bytes waiting in the connection's send buffer */
  buffered?: () => number;
  /** each server's own sink (core/upstreams.ts): an attach's frames go to the server that opened it */
  sinkFor?: (upstream: string) => AttachSink;
  /** the Unix socket hooks report to (null: no hooks, e.g. tests) */
  hookSocket: string | null;
  spawn?: SpawnPty;
  /** how often tmux is checked for TUIs that exited */
  pollMs?: number;
  /** how long a TUI gets to quit before it is killed */
  quitTimeoutMs?: number;
  /** the shell a project shell runs */
  shell?: string;
  /** the pause before a screen that is neither at the prompt nor asking is looked at again */
  screenRetryMs?: number;
  /** how long the TUI's screen must show its prompt (no dialog) before Needs you clears */
  clearAfterMs?: number;
  /** openTerminal's `type`: how long to wait for the TUI's prompt, and how often to look */
  typeTimeoutMs?: number;
  typePollMs?: number;
  log?: (line: string) => void;
}

/** Notification types that mean Claude waits on the person. */
const NEEDS_YOU = new Set(["permission_prompt", "elicitation_dialog"]);

/** A question on a readopted TUI's screen, before any hook says what it is. */
export const ASKING_THERE = "Claude needs you in the terminal.";
export const HANDING_OFF = "The session is moving to the terminal.";

export function askingMessage(s: Session): string {
  return `${agentOf(s.id)} needs you in the terminal.`;
}

/** What a PermissionRequest (or Elicitation) hook says Claude waits for. */
function askingFor(r: HookReport): string {
  if (r.event === "Elicitation") return "Claude needs you in the terminal.";
  if (r.toolName === "AskUserQuestion") return "Claude is asking you something.";
  if (r.toolName === "ExitPlanMode") return "Claude has a plan ready for you.";
  return r.toolName ? `Claude needs your permission to use ${r.toolName}` : "Claude needs your permission.";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The newest answer that says which of the harness's models gave it. */
const lastAnswer = (msgs: readonly Msg[], own: (model: string) => boolean) => msgs.findLast((m) => m.role === "assistant" && m.model && own(m.model));

/** The model family of a model id or alias ("claude-haiku-5-5" -> "haiku"). */
const family = (m?: string) => m?.match(/opus|sonnet|haiku|fable/i)?.[0].toLowerCase();

/** Permission modes, tightest first; `default` is what's left when the mode can't be established. */
const TIGHTEST_FIRST = ["plan", "default", "dontAsk", "acceptEdits", "auto", "bypassPermissions"];
const looseness = (m: string) => (TIGHTEST_FIRST.indexOf(m) < 0 ? TIGHTEST_FIRST.length : TIGHTEST_FIRST.indexOf(m));
const tighter = (a: string, b: string) => (looseness(a) <= looseness(b) ? a : b);

/** A terminal lease's cost report id: the TUI (its tmux name) and the lease. */
export const terminalCostId = (tui: string, lease: string) => `terminal:${tui}#${lease}`;
/** Where one TUI's provider costs go: the session it's on now, its leases, and sessions they may still sit on. */
interface CostRoute { session: string; leases: Set<string>; drop?: ReturnType<typeof setTimeout> }
/** How long a TUI's cost route outlives it: its launcher's last report comes as it exits. */
const COST_ROUTE_MS = 120_000;

export class TerminalControl {
  readonly attaches: Attaches;
  private hooks?: HookServer;
  /** Each TUI's cost route (terminalCost), by its tmux name. */
  private costRoutes = new Map<string, CostRoute>();
  /** sessions whose TUI runs in tmux, and its tmux session (a TUI moved on by /clear keeps its name) */
  private tuis = new Map<string, string>();
  /** Back to Tether under way, until the driver is live again */
  private returning = new Map<string, Promise<void>>();
  /** a TUI's launch session -> the session it is on now (after /clear or /resume; hooks name the launch) */
  private moved = new Map<string, string>();
  /** new shells are numbered one at a time */
  private shellLock: Promise<unknown> = Promise.resolve();
  private entering = new Map<string, Promise<void>>();
  /** sessions with Needs you whose TUI shows its prompt (no dialog), since when */
  private promptSince = new Map<string, number>();
  /** consecutive checks where the TUI's screen showed an asking state */
  private askingChecks = new Map<string, number>();
  /** sessions whose TUI has shown its permission mode since it started (status line or a hook) */
  private modeShown = new Set<string>();
  /** how each harness reads its TUI's screen */
  private readers = new Map<string, TerminalLaunch["screen"]>();
  /** the mode entries a session's store had when its TUI started: only later ones are this TUI's (saved too: prefs `tui`) */
  private modeEntries = new Map<string, number>();
  /** the last answer in a session when its TUI opened: a newer one was given in the TUI */
  private lastAnswer = new Map<string, string | undefined>();
  private poll?: ReturnType<typeof setInterval>;
  private polling = false;
  private readonly log: (line: string) => void;

  constructor(private o: TerminalOptions) {
    this.log = o.log ?? ((l) => console.log(l));
    this.attaches = new Attaches(o.sinkFor ?? { send: o.send ?? (() => false), buffered: o.buffered ?? (() => 0) }, { spawn: o.spawn, onExit: (target) => void this.attachExited(target) });
    o.live.terminal = {
      startIn: (s) => this.enter(s, { fresh: true }),
      settled: (s) => this.settled(s),
      blocked: (s) => this.blocked(s),
    };
    // That server's relay forgot every attach with the connection: their PTYs have nobody to draw for.
    // Other servers' attaches stay.
    o.core.o.bus.on("disconnected", ({ upstream }) => this.attaches.closeAll(upstream));
  }

  private nameOf(id: string) {
    return this.tuis.get(id) ?? tuiName(id);
  }

  /** A handoff or Back to Tether under way finishes (it may fail: the caller looks at the mode). */
  settled(s: Session): Promise<void> | undefined {
    const a = this.entering.get(s.id);
    const b = this.returning.get(s.id);
    if (!a && !b) return undefined;
    return (async () => {
      await a?.catch(() => {});
      await b?.catch(() => {});
      // Back to Tether may have started while the handoff finished.
      await this.settled(s);
    })();
  }

  /** Why the SDK may not drive this session now: its TUI drives, or is about to. */
  blocked(s: Session): string | undefined {
    if (s.capabilities.terminal !== "handoff") return undefined;
    if (this.entering.has(s.id)) return HANDING_OFF;
    if (this.tuis.has(s.id)) return "The session is in the terminal. Go back to Tether first.";
    return undefined;
  }

  get tmux() {
    return this.o.tmux;
  }

  async start() {
    if (this.o.hookSocket) {
      try {
        this.hooks = new HookServer(this.o.hookSocket, (r) => this.report(r), this.log, (r) => this.terminalCost(r));
        this.hooks.start();
      } catch (e: any) {
        this.log(`terminal hooks are off: can't listen on ${this.o.hookSocket}: ${e?.message ?? e}`);
        this.hooks = undefined;
      }
    }
    await this.readopt().catch((e) => this.log(`couldn't readopt terminals: ${e?.message ?? e}`));
  }

  /** The runner stops: browsers' PTYs close; the tmux sessions go on without it. */
  stop() {
    clearInterval(this.poll);
    this.poll = undefined;
    this.attaches.closeAll();
    this.hooks?.stop();
  }

  // ---------------- ops ----------------

  /** `upstream`: the server it's opened through (core/upstreams.ts), whose it is from then on. */
  async open(a: { sessionId?: string; shellId?: string; attachId: string; cols: number; rows: number; stop?: boolean; reattach?: boolean; type?: string; typeId?: string; upstream?: string }): Promise<{ attachId: string; target: string }> {
    let target: string;
    let typing: { s: Session; text: string } | undefined;
    if (a.shellId) {
      const sh = (await this.o.tmux.list()).find((t) => t.kind === "shell" && t.name === a.shellId);
      if (!sh) throw new Error(TERMINAL_CLOSED);
      target = sh.name;
    } else if (a.sessionId) {
      const opened = await this.o.core.open(a.sessionId);
      // A new session whose id can't start again: its views follow on, panel and all (SessionView).
      const s = await this.o.live.current(opened);
      if (s !== opened) opened.setState({ continuedIn: s.id });
      if (s.summary.parentSessionId) throw new Error("A subagent runs inside its main session. Open the main session's terminal.");
      const held = this.o.live.heldWhy(s.id);
      if (held) throw new Error(held);
      // Its TUI would take no read-only gate (SPEC §16a).
      if (s.summary.sideOf) throw new Error("A side chat is read-only: it has no terminal. Open the session's.");
      // A command is typed on a terminal's first attach only: a reattach (the link back) never types.
      if (a.reattach && a.type !== undefined) throw new Error("Tether types a command on a terminal's first attach only.");
      if (a.reattach && (!this.tuis.has(s.id) || this.returning.has(s.id))) throw new Error(TERMINAL_CLOSED);
      // Checked before anything is handed over: a command it may not type opens nothing. A request
      // seen before (the same `typeId`: a page showing the terminal again) opens it, types nothing.
      if (a.type !== undefined) {
        const text = this.typable(s, a.type);
        if (!a.typeId) throw new Error("A command to type needs its request id.");
        if (a.typeId.length > TYPE_ID_MAX) throw new Error("A command to type needs a shorter request id.");
        const seen = this.typeIds.get(s.id) ?? new Set<string>();
        if (!seen.has(a.typeId)) typing = { s, text };
        seen.add(a.typeId);
        this.typeIds.set(s.id, seen);
      }
      if (s.retry?.phase === "waiting") await this.o.live.cancelRetry(s.id);
      await this.enter(s, { stop: a.stop, cols: a.cols, rows: a.rows });
      // Typed only on the first attach of a TUI this runner just started: one that was up already
      // (another device's, or one that outlived a runner restart) may be in use. Taken at once, so
      // of two requests at the same time only one can type.
      const first = this.unattached.delete(s.id);
      if (typing && !first) {
        this.log(`${s.id}: ${typing.text} wasn't typed: its terminal was open already, and someone may be using it`);
        typing = undefined;
      }
      target = this.nameOf(s.id);
    } else throw new Error("Say which terminal to open.");
    // A tmux server older than this runner gets today's settings before anyone types.
    await this.o.tmux.ensureServer().catch((e) => this.log(`tmux: ${e?.message ?? e}`));
    this.attaches.open(a.attachId, target, this.o.tmux.argv("attach-session", "-t", `=${target}`), a.cols, a.rows, { ...cleanEnv(), TERM: "xterm-256color" }, a.upstream ?? PRIMARY);
    if (typing) this.typeWhenUp(typing.s, typing.text);
    return { attachId: a.attachId, target };
  }

  /** each session's openTerminal `type` requests taken (their `typeId`s), for its TUI's lifetime: one is typed once at most. */
  private typeIds = new Map<string, Set<string>>();
  /** sessions whose TUI this runner started and nobody has attached to yet: the first attach may type */
  private unattached = new Set<string>();
  /** each session's type under way: `done` once it has stopped looking; `sent` once it typed */
  private typing = new Map<string, { done: Promise<void>; sent: boolean }>();

  /**
   * openTerminal's `type` (SPEC §9 Commands): only a bare `/name` the harness's terminalCommands
   * open and Tether types (class C, `typed`). Never an account or global one (class D), never
   * anything with arguments.
   */
  private typable(s: Session, text: string): string {
    const c = parseCommand(text);
    const own = c && !c.args ? this.o.core.adapter(s.summary.harness).terminalCommands?.find((t) => t.name === c.name && t.terminal === "opens" && t.typed) : undefined;
    if (!own) throw new Error(`Tether doesn't type ${text.trim().split(/\s/)[0] || "that"} in the terminal.`);
    return `/${own.name}`;
  }

  /**
   * Types a command into the TUI's box at the first prompt it reaches: its screen read as idle at an
   * empty, plain prompt. Never Enter: the person runs it there (SPEC §9 Commands). Before that, a
   * question (the folder trust one) is waited for, up to a minute, since the person answers it
   * there; anything that says the person is using the TUI ends it with nothing typed: text in its
   * box, a turn running, a picker, another prompt mode (shell, history, vim). After typing, the box
   * is read again for a couple of seconds and what it shows is logged; nothing is cleared, since by
   * then the box may hold the person's own keys. A TUI that quits, goes back to Tether or gets
   * started again meanwhile gets nothing. A harness whose screen Tether can't read (Codex, OpenCode)
   * never gets it typed: a steady screen may be a trust or startup question.
   */
  private typeWhenUp(s: Session, text: string) {
    const name = this.nameOf(s.id);
    const h = s.summary.harness;
    try {
      if (!this.readers.has(h)) this.readers.set(h, this.launch(s).screen);
    } catch (e: any) {
      return this.log(`${s.id}: couldn't type ${text}: ${e?.message ?? e}`);
    }
    if (!this.readers.get(h)) {
      this.log(`${s.id}: ${text} wasn't typed: Tether can't read this harness's screen, so it can't tell its prompt from a question`);
      return;
    }
    const t = { done: Promise.resolve(), sent: false };
    this.typing.set(s.id, t);
    t.done = this.typeAtPrompt(s, name, text, t)
      .catch((e) => this.log(`${s.id}: couldn't type ${text}: ${e?.message ?? e}`))
      .finally(() => {
        if (this.typing.get(s.id) === t) this.typing.delete(s.id);
      });
  }

  private async typeAtPrompt(s: Session, name: string, text: string, t: { sent: boolean }) {
    // Over: back to Tether took it (quit), the TUI is gone, or another one runs under its name.
    const over = () => this.typing.get(s.id) !== t || this.returning.has(s.id) || this.tuis.get(s.id) !== name;
    const stopped = () => this.log(`${s.id}: stopped typing ${text}${t.sent ? " (typed already)" : ""}: its terminal closed or went back to Tether`);
    const until = Date.now() + (this.o.typeTimeoutMs ?? 60_000);
    let read: ScreenRead | undefined;
    while (Date.now() < until) {
      if (over() || !(await this.o.tmux.has(name))) return stopped();
      const seen = await this.readScreen(s, name, 1);
      if (over()) return stopped();
      read = seen ?? read;
      // A screen it couldn't read this time, a question (trust), one still drawing: looked at again.
      if (seen) {
        const used = seen.input?.trim() ? "there's text in its box" : seen.state === "busy" ? "a turn runs there" : seen.state === "picker" ? "a picker is open there" : seen.state === "idle" && (seen.prompt ?? "normal") !== "normal" ? `its prompt is in ${seen.prompt} mode` : undefined;
        if (used) return this.log(`${s.id}: ${text} wasn't typed: ${used}, so the terminal is in use`);
        if (seen.state === "idle") {
          t.sent = true;
          await this.o.tmux.type(name, text);
          // The box redraws as the text lands (and its list of commands opens under it).
          let after: ScreenRead | undefined;
          for (let i = 0; i < TYPE_CHECKS; i++) {
            await Bun.sleep(this.o.typePollMs ?? 250);
            if (over()) return stopped();
            after = await this.readScreen(s, name, 1);
            if (after?.state === "idle" && (after.prompt ?? "normal") === "normal" && after.input?.trim() === text) return this.log(`${s.id}: typed ${text} in its terminal, for the person to run`);
          }
          return this.log(`${s.id}: typed ${text} in its terminal, but its box then read ${after ? `${after.state}${after.input ? ` ${JSON.stringify(after.input.trim())}` : ""}` : "unreadable"}; left as it is`);
        }
      }
      await Bun.sleep(this.o.typePollMs ?? 500);
    }
    this.log(`${s.id}: ${text} wasn't typed: the terminal's prompt didn't come up${read ? ` (last read: ${read.state}, prompt ${read.prompt ?? "?"})` : ""}`);
  }

  /**
   * What an attached terminal shows, scrollback included, as text (the panel's Copy): the newest
   * TERMINAL_TEXT_MAX bytes, so the answer always fits a frame.
   */
  async text(attachId: string, upstream: string = PRIMARY): Promise<{ text: string; cut: boolean }> {
    const target = this.attaches.targetOf(attachId, upstream);
    if (!target) throw new Error(TERMINAL_CLOSED);
    const all = (await this.o.tmux.history(target)).replace(/\s+$/, "") + "\n";
    const text = tailBytes(all, TERMINAL_TEXT_MAX);
    // Cut here, or tmux itself let older lines go (it keeps history-limit rows).
    const full = await this.o.tmux.historyFull(target).catch(() => false);
    return { text, cut: text.length < all.length || full };
  }

  /**
   * Keys from a browser. What's meant for the program leaves copy mode first (scrolled back, tmux
   * would swallow it), in the same write, so nothing can come between: `leave` says so for keys that
   * can't be told by their bytes (the phone's key bar). `swipe`: wheel notches that move one line.
   */
  input(attachId: string, data: string, o: { leave?: boolean; swipe?: boolean } = {}, upstream: string = PRIMARY) {
    const bytes = decodeChunk(data);
    if (o.swipe) return this.attaches.input(attachId, new TextEncoder().encode(swipeKeys(new TextDecoder().decode(bytes))), upstream);
    if (!(o.leave ?? forProgram(bytes))) return this.attaches.input(attachId, bytes, upstream);
    const lead = new TextEncoder().encode(LEAVE_KEY);
    const all = new Uint8Array(lead.length + bytes.length);
    all.set(lead);
    all.set(bytes, lead.length);
    this.attaches.input(attachId, all, upstream);
  }

  resize(attachId: string, cols: number, rows: number, upstream: string = PRIMARY) {
    this.attaches.resize(attachId, cols, rows, upstream);
  }

  /** The browser closed the panel (closeTerminal) or went away (detach): server `upstream`'s attaches only. */
  detach(attachIds: string[], upstream: string = PRIMARY) {
    for (const id of attachIds) this.attaches.close(id, upstream);
  }

  /**
   * Back to Tether (SPEC §8): the UI has asked first ("…that turn stops and anything in its own input
   * queue is lost"). The TUI quits, the session resumes in Tether from the store.
   */
  async end(sessionId: string) {
    const s = await this.o.core.open(sessionId);
    const term = s.state.terminal;
    if (!this.tuis.has(s.id) || !term) {
      // Nothing runs any more (it exited a moment ago): a handoff session just goes live.
      if (s.state.mode === "terminal" && !this.returning.has(s.id)) await this.backLive(s);
      return;
    }
    const going = this.returning.get(s.id);
    if (going) return going;
    const p = this.quit(s).finally(() => this.returning.delete(s.id));
    this.returning.set(s.id, p);
    return p;
  }

  private async quit(s: Session) {
    s.setState({ terminal: { ...s.state.terminal!, returning: true } });
    const name = this.nameOf(s.id);
    // A command being typed for the person stops first, and what it typed is let land before the
    // screen is read: else /exit could go in after it (and Enter run both).
    const typing = this.typing.get(s.id);
    this.typing.delete(s.id);
    if (typing) {
      await typing.done;
      if (typing.sent) await Bun.sleep(2 * (this.o.typePollMs ?? 250));
    }
    try {
      // Scrolled back in the terminal (tmux's copy mode): keys go to the TUI again.
      await this.o.tmux.leaveCopyMode(name);
      // A clean exit where the TUI sits at its plain, empty prompt (/exit); else its keys to quit.
      const launch = this.launch(s);
      const seen = await this.readScreen(s, name, 1);
      if (seen?.mode) this.seenMode(s, seen.mode);
      const atPrompt = seen?.state === "idle" && seen.prompt === "normal" && !seen.input;
      const clean = atPrompt && launch.quitAtPrompt ? await this.runSteps(name, launch.quitAtPrompt, (typed) => this.boxHolds(s, name, typed)) : false;
      // Its box didn't hold just /exit before Enter (something else came in): its keys to quit instead.
      if (!clean) await this.runSteps(name, launch.quit ?? []);
      const until = Date.now() + (this.o.quitTimeoutMs ?? 5000);
      while (Date.now() < until && (await this.o.tmux.has(name))) await Bun.sleep(150);
      if (await this.o.tmux.has(name)) {
        this.log(`${s.id}: the TUI didn't quit; killing it`);
        await this.o.tmux.kill(name);
      }
    } catch (e: any) {
      this.log(`${s.id}: quitting the TUI failed (${e?.message ?? e}); killing it`);
      await this.o.tmux.kill(name).catch(() => {});
    }
    await this.gone(s.id, true);
  }

  async listShells(projectPath: string): Promise<ShellInfo[]> {
    const path = this.o.core.folder(projectPath);
    return (await this.o.tmux.list())
      .filter((t) => t.kind === "shell" && t.projectPath === path)
      .map((t) => ({ id: t.name, projectPath: t.projectPath, n: t.n ?? 0, ...(t.command ? { command: t.command } : {}) }))
      .sort((a, b) => a.n - b.n);
  }

  /** A new shell, numbered after the project's others (one at a time; a name taken meanwhile, e.g. by another runner process, moves on). */
  newShell(projectPath: string, cols?: number, rows?: number): Promise<ShellInfo> {
    const p = this.shellLock.then(async () => {
      const path = this.o.core.folder(projectPath);
      const shell = this.o.shell ?? process.env.SHELL ?? "/bin/bash";
      for (let attempt = 0; ; attempt++) {
        const have = await this.listShells(path);
        const n = Math.max(0, ...have.map((s) => s.n)) + 1 + attempt;
        const name = shellName(projectKey(path), n);
        try {
          await this.o.tmux.create({ name, cwd: path, argv: [shell], cols, rows, tags: { kind: "shell", project: path, n: String(n) } });
          return { id: name, projectPath: path, n };
        } catch (e: any) {
          if (attempt < 4 && /duplicate session/i.test(e?.message ?? "")) continue;
          throw e;
        }
      }
    });
    this.shellLock = p.catch(() => {});
    return p;
  }

  async closeShell(shellId: string) {
    const sh = (await this.o.tmux.list()).find((t) => t.kind === "shell" && t.name === shellId);
    if (!sh) return;
    await this.o.tmux.kill(sh.name);
    this.attaches.endTarget(sh.name, "exited");
  }

  // ---------------- handoff ----------------

  /** Puts a session's TUI in tmux, handing the session over when the harness needs that. */
  enter(s: Session, o: { stop?: boolean; cols?: number; rows?: number; fresh?: boolean }): Promise<void> {
    if (this.tuis.has(s.id) && !this.returning.has(s.id)) return Promise.resolve();
    let p = this.entering.get(s.id);
    if (!p) {
      this.o.core.pin(s);
      p = this.doEnter(s, o).finally(() => {
        this.entering.delete(s.id);
        this.o.core.unpin(s);
      });
      this.entering.set(s.id, p);
    }
    return p;
  }

  private async doEnter(s: Session, o: { stop?: boolean; cols?: number; rows?: number; fresh?: boolean }) {
    if (this.returning.has(s.id)) throw new Error("The terminal is closing. Try again in a moment.");
    // Already there (another device opened it, or it outlived a runner restart): found by its tag,
    // since a TUI that /clear moved on keeps its old name.
    const all = await this.o.tmux.list();
    const mine = all.find((t) => t.kind === "tui" && t.sessionId === s.id);
    if (mine) return this.adopt(s, mine.name);
    // Its usual name may belong to the TUI another session moved on to.
    let name = tuiName(s.id);
    // Nor a name whose last TUI is still being seen out (its cost route, its late reports).
    if (all.some((t) => t.name === name) || [...this.tuis.values()].includes(name) || this.costRoutes.has(name)) name = `${name}-${randomUUID().slice(0, 4)}`;
    // Checked before anything is handed over: tmux would start the TUI elsewhere.
    if (!existsSync(s.summary.projectPath)) throw new Error(`The session's folder ${s.summary.projectPath} doesn't exist any more.`);
    const handoff = s.capabilities.terminal === "handoff";
    // A Stop below holds the queue as any Stop does; for a handoff that hold is the terminal's.
    const heldBefore = !!s.state.queueHeld;
    if (handoff && !o.fresh) {
      const busy = s.state.status !== "idle" || !!s.sending;
      if (busy && !o.stop) throw new Error(TERMINAL_BUSY);
      if (busy) {
        await this.o.live.interrupt(s.id).catch(() => {});
        const until = Date.now() + 10_000;
        // Background work stops with the process, on release.
        while (s.state.status !== "idle" && !s.driver?.onlyBackground?.() && Date.now() < until) await Bun.sleep(100);
      }
      await this.o.live.release(s);
    }
    if (!handoff) {
      // Shared: Tether stays on the thread beside the TUI (requests, status and the transcript keep
      // coming through it), so it is live first; the harness gets the thread ready to be joined.
      const d = await this.o.live.resumeLive(s);
      await d.beforeTerminal?.();
    }
    // A new session that has nothing in the store yet starts under its id; anything else resumes.
    if (s.fresh && (await this.stored(s))) s.fresh = false;
    if (handoff) await this.markEntries(s);
    this.lastAnswer.set(s.id, lastAnswer(s.transcript?.messages ?? [], this.o.core.adapter(s.summary.harness).ownModel ?? (() => true))?.id);
    const terminalOpts: TerminalOpts = { ...(await this.o.live.startOpts(s)), fresh: s.fresh, report: handoff && this.hooks ? { socketPath: this.hooks.socketPath, sessionId: s.id, tui: name } : undefined };
    const adapter = this.o.core.adapter(s.summary.harness);
    const confirmedBilling = await adapter.prepareTerminal?.(s.summary.nativeId, s.summary.projectPath, terminalOpts);
    const launch = adapter.terminalCommand(s.summary.nativeId, s.summary.projectPath, terminalOpts);
    if (confirmedBilling) launch.billing = confirmedBilling;
    try {
      await this.o.tmux.create({ name, cwd: s.summary.projectPath, argv: launch.argv, env: launch.env, cols: o.cols, rows: o.rows, tags: { kind: "tui", session: s.id, project: s.summary.projectPath } });
    } catch (e: any) {
      const error = `Couldn't open the terminal: ${e?.message ?? e}`;
      // No launcher will read its cost token.
      const tokenFile = launch.env?.TETHER_TERMINAL_COST_TOKEN_FILE;
      if (tokenFile) try { unlinkSync(tokenFile); } catch {}
      // Handed off already: it stays stored rather than pretending to be live.
      if (handoff && !s.live && s.state.mode === "live") this.o.live.setMode(s, "stored", { status: "idle", error });
      this.o.core.o.prefs.set(s.id, { tui: undefined });
      throw new Error(error);
    }
    this.log(`${s.id}: started its TUI in tmux (${name})`);
    this.unattached.add(s.id);
    this.routeCosts(name, s.id);
    if (launch.billing) { s.setState({ billing: launch.billing }); this.o.core.touch(s); }
    if (handoff && (launch.billing?.kind === "apiKey" || launch.billing?.kind === "provider") && this.o.core.o.costs) {
      // The handoff TUI has no dollar-report stream. Its unobserved spend must not masquerade as
      // a complete session total when the SDK rejoins later.
      try { s.setState({ cost: this.o.core.o.costs.markUnknown(s.id, "terminal") }); this.o.core.o.prefs.set(s.id, { metered: true }); }
      catch { s.setState({ cost: { estimated: true, complete: false, reasons: ["unsaved"] } }); this.log("Couldn't persist API cost coverage for this terminal; its total is unknown."); }
      this.o.core.touch(s);
    }
    this.adopt(s, name);
    // What waits in the queue waits for Back to Tether (SPEC §8).
    if (handoff) this.o.live.queue.hold(s, "terminal", { over: !heldBefore });
  }

  /** The session's TUI runs in tmux: its state says so. */
  private adopt(s: Session, name: string) {
    this.tuis.set(s.id, name);
    if (s.capabilities.terminal === "handoff") {
      // One state while the TUI drives: "Driving in the terminal" (idle, as far as Tether goes).
      this.o.live.setMode(s, "terminal", { status: "idle", terminal: { kind: "handoff" }, error: undefined, continuedIn: undefined });
      // The read-only transcript, tailed from the store while someone watches (SPEC §8).
      this.o.core.tail(s);
    } else {
      s.setState({ terminal: { kind: "shared" } });
      this.o.core.touch(s);
      // Readopted after a runner restart: Tether joins the thread again too.
      if (!s.driver && !s.starting) void this.o.live.resumeLive(s).catch((e) => this.log(`${s.id}: couldn't rejoin beside its terminal: ${e?.message ?? e}`));
    }
    this.startPoll();
  }

  private launch(s: Session, opts: TerminalOpts = {}) {
    return this.o.core.adapter(s.summary.harness).terminalCommand(s.summary.nativeId, s.summary.projectPath, opts);
  }

  /**
   * From here on the store's mode entries are this TUI's. Saved at once, with the mark that it runs:
   * a TUI that quits while no runner is there leaves nothing else behind (settleMissed).
   */
  private async markEntries(s: Session) {
    const seen = await this.o.core.adapter(s.summary.harness).storedMode?.(s.summary.nativeId, s.summary.projectPath).catch(() => undefined);
    this.modeShown.delete(s.id);
    if (seen) this.modeEntries.set(s.id, seen.entries);
    this.o.core.o.prefs.set(s.id, { tui: { ...(seen ? { entries: seen.entries } : {}) } });
    this.o.core.o.prefs.flush();
  }

  /** Its id is taken in the harness's store, listed or not (only local commands: /hooks). */
  private stored(s: Session) {
    return this.o.core.idTaken(s);
  }

  /** Its store holds no conversation, only local commands (a TUI nobody used, then /exit or /clear). */
  private async neverStarted(s: Session) {
    return !!(await this.o.core.adapter(s.summary.harness).neverStarted?.(s.summary.nativeId, s.summary.projectPath).catch(() => false));
  }

  /**
   * A new session's TUI is gone. Fresh only while its store doesn't have it (a prompt typed there
   * needn't have reached it): once it does, even with only local commands in it, the harness
   * refuses its id for a new session and anything sent resumes. True: nothing was ever typed.
   */
  private async settleFresh(s: Session) {
    // Fresh cleared on reopening (live.ts current) because a store appeared: whether it holds a conversation is still open.
    if (!s.fresh) return s.freshTaken ? this.neverStarted(s) : false;
    if (!(await this.stored(s))) return true;
    s.fresh = false;
    const never = await this.neverStarted(s);
    // A conversation is stored now: no longer a new session's prefs (sessions.ts make, discover).
    // Only local commands (/hooks): it stays blank, as no list shows its store, so it can be opened
    // again after leaving memory (and resumes then: current, idTaken). The first real send clears it.
    if (!never) this.o.core.o.prefs.set(s.id, { blank: undefined });
    return never;
  }

  /** A session's TUI is gone from tmux (quit, exited, killed); `back`: Back to Tether quit it. */
  private async gone(id: string, back = false) {
    const name = this.tuis.get(id);
    if (!name) return;
    this.typeIds.delete(id);
    // Nothing typed into a TUI that's gone carries over to the next one (it may get the same name).
    this.typing.delete(id);
    this.unattached.delete(id);
    const route = this.costRoutes.get(name);
    if (route) this.dropRouteLater(name, route);
    this.tuis.delete(id);
    this.promptSince.delete(id);
    this.askingChecks.delete(id);
    this.attaches.endTarget(name, "exited");
    const s = this.o.core.sessions.get(id);
    if (!s) return;
    if (s.capabilities.terminal === "shared") {
      s.setState({ terminal: undefined });
      this.o.core.touch(s);
      return;
    }
    await this.carryMode(s);
    this.o.core.o.prefs.set(s.id, { tui: undefined });
    const unused = await this.settleFresh(s);
    if (back) return this.backLive(s);
    // It exited by itself (/exit): stored (SPEC §8).
    await this.o.core.syncFromStore(s);
    await this.carrySettings(s);
    this.o.live.setMode(s, "stored", { status: "idle", terminal: undefined });
    if (unused) {
      // Messages wait in its queue: it stays, to go on when you send.
      if (s.state.queue.length) return;
      // A terminal's API costs it holds (claimed after /clear) go back where the TUI came from.
      await this.handBackCosts(s, name);
      this.o.core.o.prefs.set(s.id, { clearedFrom: undefined });
      // Nothing was ever typed: nothing of it is in any store, or only local commands (/exit). One
      // still holding a terminal's costs (nowhere to hand them back) keeps its row (dropFresh).
      this.o.core.dropFresh(s);
      return;
    }
    this.o.core.o.prefs.set(s.id, { clearedFrom: undefined });
    this.o.core.tail(s);
    this.o.core.scheduleEvict(s);
  }

  /** Back to Tether: the driver resumes on the same session (a new one that never got a message starts). */
  private async backLive(s: Session) {
    await this.o.core.syncFromStore(s);
    await this.carrySettings(s);
    // Still going back: every view says so, with no buttons, until the mode changes (setMode).
    s.setState({ terminal: { kind: "handoff", returning: true }, status: "idle" });
    // On failure startDriver has made it stored with the error in its state and transcript, and what
    // waited for the terminal is paused, with Resume.
    await this.o.live.resumeLive(s).catch(() => {});
    if (s.state.mode === "terminal") this.o.live.setMode(s, s.driver ? "live" : "stored", { status: "idle" });
  }

  /** What the TUI shows now (status line or a hook): the mode as last seen, and kept. */
  private seenMode(s: Session, mode: string) {
    this.modeShown.add(s.id);
    this.setMode(s, mode);
  }

  private setMode(s: Session, mode: string) {
    if (mode === s.state.permissionMode) return;
    s.setState({ permissionMode: mode });
    this.o.core.o.prefs.set(s.id, { projectPath: s.summary.projectPath, permissionMode: mode });
    this.o.core.touch(s);
  }

  /**
   * The mode a TUI that's gone leaves the session in: never looser than it last showed. Shift+Tab
   * fires no hook and reaches the store only when Claude exits, so a killed TUI may never write it.
   * The screen and the store agreeing is the usual case; if they differ, the tighter (a hung TUI's
   * entry is older than its screen). With neither, it can't be established: at most `default`.
   */
  private async carryMode(s: Session) {
    const shown = this.modeShown.delete(s.id) ? s.state.permissionMode : undefined;
    const before = this.modeEntries.get(s.id);
    this.modeEntries.delete(s.id);
    const stored = await this.o.core.adapter(s.summary.harness).storedMode?.(s.summary.nativeId, s.summary.projectPath).catch(() => undefined);
    const entry = stored?.mode && before !== undefined && stored.entries > before ? stored.mode : undefined;
    const mode = shown && entry ? tighter(shown, entry) : (shown ?? entry);
    if (mode) return this.setMode(s, mode);
    this.log(`${s.id}: couldn't tell the mode the TUI ended in`);
    this.setMode(s, tighter(s.state.permissionMode ?? "default", "default"));
  }

  /**
   * A TUI that was gone when the runner came back: it may have quit tighter than last seen (Shift+Tab
   * to manual, /exit), and nothing but the store says so. Never looser than the store's newest
   * entry; with none from that TUI the mode can't be established: at most `default` too.
   */
  private async settleMissed(id: string, tui: { entries?: number }) {
    const prefs = this.o.core.o.prefs;
    const s = await this.o.core.open(id).catch(() => undefined);
    if (!s) {
      // Not in any store: nothing ran, but it may be started later, under what is saved here.
      const m = prefs.get(id).permissionMode;
      prefs.set(id, { tui: undefined, ...(m ? { permissionMode: tighter(m, "default") } : {}) });
      return;
    }
    const stored = await this.o.core.adapter(s.summary.harness).storedMode?.(s.summary.nativeId, s.summary.projectPath).catch(() => undefined);
    const ours = !!stored?.mode && tui.entries !== undefined && stored.entries > tui.entries;
    let mode = tighter(s.state.permissionMode ?? "default", stored?.mode ?? "default");
    if (!ours) mode = tighter(mode, "default");
    this.setMode(s, mode);
    // Pinned even when it's what was shown: a resume mustn't go by what the store last kept.
    prefs.set(s.id, { projectPath: s.summary.projectPath, permissionMode: mode, tui: undefined });
    await this.carrySettings(s);
    this.log(`${s.id}: its TUI went while the runner was away; going on in ${mode}${ours ? "" : " (it left no mode)"}`);
  }

  /**
   * A model or effort picked in the TUI (/model, /effort) goes on with the session: the last answer's
   * model, when it's not what Tether had (another family, or another full id), and its effort. With
   * no answer in the TUI, what's set here stands: the store's last one is older than that.
   */
  private async carrySettings(s: Session) {
    const a = this.o.core.adapter(s.summary.harness);
    const before = this.lastAnswer.get(s.id);
    this.lastAnswer.delete(s.id);
    const msgs = await a.readHistory(s.summary.nativeId, s.summary.projectPath).catch(() => [] as Msg[]);
    const own = a.ownModel ?? (() => true);
    const last = lastAnswer(msgs, own);
    if (!last?.model || last.id === before) return;
    const used = last.model;
    const prefs = this.o.core.o.prefs;
    const cur = s.state.modelResolved ?? s.state.model;
    const differs = family(cur) ? family(cur) !== family(used) : !!cur && cur !== "default" && cur !== used;
    if (differs && cur !== used) {
      this.log(`${s.id}: the TUI used ${used}; the session goes on with it`);
      s.setState({ model: used, modelResolved: undefined });
      prefs.set(s.id, { projectPath: s.summary.projectPath, model: used });
    }
    if (!a.unset) return;
    const effort = (await a.defaults(s.summary.projectPath, s.summary.nativeId).catch(() => undefined))?.effort;
    if (!effort || effort === s.state.effort) return;
    s.setState({ effort });
    prefs.set(s.id, { projectPath: s.summary.projectPath, effort });
  }

  /**
   * Runs quit steps. `check`: before an Enter that follows typed text, the box must hold exactly
   * that text, else nothing more is pressed and it answers false.
   */
  private async runSteps(name: string, steps: QuitStep[], check?: (typed: string) => Promise<boolean>): Promise<boolean> {
    let typed: string | undefined;
    for (const [i, st] of steps.entries()) {
      // Quit already: the rest would go nowhere.
      if (i > 0 && !("waitMs" in st) && !(await this.o.tmux.has(name))) return true;
      if ("waitMs" in st && !st.waitMs) continue;
      if ("waitMs" in st) await Bun.sleep(st.waitMs);
      else if ("keys" in st) {
        if (check && typed !== undefined && st.keys.includes("Enter") && !(await check(typed))) return false;
        await this.o.tmux.keys(name, ...st.keys);
      } else {
        await this.o.tmux.type(name, st.text);
        typed = st.text;
      }
    }
    return true;
  }

  /** Whether the TUI's box holds exactly `text` at its plain prompt (read again while it redraws, a couple of seconds at most). */
  private async boxHolds(s: Session, name: string, text: string): Promise<boolean> {
    for (let i = 0; i < TYPE_CHECKS; i++) {
      const seen = await this.readScreen(s, name, 1);
      if (!seen) return false;
      if (seen.state === "idle" && (seen.prompt ?? "normal") === "normal" && seen.input?.trim() === text) return true;
      await Bun.sleep(this.o.typePollMs ?? 250);
    }
    this.log(`${s.id}: its box didn't hold just ${text}; quitting with its keys instead`);
    return false;
  }

  /**
   * The TUI's screen as its harness reads it (undefined: the harness can't tell). A screen that isn't
   * at the prompt nor asking is looked at again for a moment (a redraw, a dialog closing).
   */
  private async readScreen(s: Session, name: string, tries = 4): Promise<ScreenRead | undefined> {
    const h = s.summary.harness;
    if (!this.readers.has(h)) this.readers.set(h, this.launch(s).screen);
    const read = this.readers.get(h);
    if (!read) return undefined;
    let r: ScreenRead = { state: "unknown" };
    for (let i = 0; i < tries; i++) {
      if (i) await Bun.sleep(this.o.screenRetryMs ?? 400);
      r = read(await this.o.tmux.capture(name).catch(() => ""));
      if (r.state !== "unknown") return r;
    }
    return r;
  }

  // ---------------- hooks: Needs you in terminal mode ----------------

  /**
   * What a terminal's private gateway (Azure, Bedrock) spent, as the launcher's lease totals it. Each
   * lease's running total is one report, `terminal:<tui>#<lease>` (unique to that launch), and the
   * ledger is what's true: before each report, whichever sessions hold that id give it up to the
   * session the TUI is on now (claimReport), so a total is in one session whatever happened before (a
   * move that failed, a report routed before a restart's readopt, a tag that wasn't written). The
   * route per TUI (its tmux name) is only where it goes: set at launch, moved by /clear and /resume
   * (which move that TUI's lease reports along), kept a while after it ends, restored from its tmux
   * tags on readopt. The terminal's mark stays, since reports sent while the runner was away are lost.
   */
  terminalCost(r: { sessionId: string; tui: string; lease: string; cost: unknown }) {
    const costs = this.o.core.o.costs;
    if (!costs) return;
    // No route (it ended long ago, or a restarted runner hasn't readopted it yet): the session the
    // launch was for; readopt or the next report puts it right.
    let route = this.costRoutes.get(r.tui);
    if (!route) { route = this.routeCosts(r.tui, r.sessionId); this.dropRouteLater(r.tui, route); }
    if (!route.leases.has(r.lease)) {
      route.leases.add(r.lease);
      void this.o.tmux.tag(r.tui, "costs", [...route.leases].join(",")).catch(() => {});
    }
    const key = terminalCostId(r.tui, r.lease);
    const moved = costs.claimReport(route.session, key);
    const total = costs.report(route.session, key, r.cost as SessionCost);
    if (moved) for (const s of this.o.core.sessions.values()) if (s.id !== route.session && s.state.cost) s.setState({ cost: costs.get(s.id) });
    const s = this.o.core.sessions.get(route.session);
    if (s) { s.setState({ cost: total }); this.o.core.touch(s); }
  }

  /**
   * A TUI's route: new at its launch; at readopt, merged with one a report made meanwhile (the
   * leases joined), pointing where the TUI is now.
   */
  private routeCosts(tui: string, session: string, leases: string[] = [], merge = false): CostRoute {
    const had = this.costRoutes.get(tui);
    if (had?.drop) clearTimeout(had.drop);
    const route: CostRoute = { session, leases: new Set([...(merge ? had?.leases ?? [] : []), ...leases]) };
    this.costRoutes.set(tui, route);
    return route;
  }

  private dropRouteLater(tui: string, route: CostRoute) {
    if (route.drop) return;
    route.drop = setTimeout(() => { if (this.costRoutes.get(tui) === route) this.costRoutes.delete(tui); }, COST_ROUTE_MS);
    route.drop.unref?.();
  }

  /**
   * Before an unused session the TUI was cleared into is dropped: the terminal cost reports it holds
   * go to the session it was cleared from (saved in prefs, so a restart doesn't lose it), or the one
   * before that if that one never had a message either. Whether it holds none now.
   */
  private async handBackCosts(s: Session, tui: string): Promise<boolean> {
    const costs = this.o.core.o.costs;
    const terminal = (id: string) => id.startsWith("terminal:");
    if (!costs?.holds(s.id, terminal)) return true;
    const prefs = this.o.core.o.prefs;
    const listed = new Set(this.o.core.book.all().sessions.map((r) => r.id));
    let home = prefs.get(s.id).clearedFrom;
    for (let i = 0; i < 100 && home && home !== s.id; i++) {
      if (listed.has(home)) break;
      // Not listed: one with a store (or a message) takes them; a new one never used doesn't.
      const opened = await this.o.core.open(home).catch(() => undefined);
      if (opened && !opened.fresh) break;
      home = prefs.get(home).clearedFrom;
    }
    if (!home || home === s.id) return false;
    try { costs.moveReports(s.id, home, terminal); } catch { return false; }
    const route = this.costRoutes.get(tui);
    if (route?.session === s.id) route.session = home;
    this.o.core.sessions.get(home)?.setState({ cost: costs.get(home) });
    return true;
  }

  /** At /clear or /resume: the TUI's lease reports go where it went (a failure is put right at the next report). */
  private moveCosts(tui: string, route: CostRoute) {
    const costs = this.o.core.o.costs;
    if (!costs) return;
    for (const lease of route.leases) {
      try { if (costs.claimReport(route.session, terminalCostId(tui, lease))) for (const s of this.o.core.sessions.values()) s.setState({ cost: costs.has(s.id) ? costs.get(s.id) : s.state.cost }); }
      catch { this.log(`${route.session}: couldn't move a terminal's API costs here; its next cost report tries again`); }
    }
  }

  report(r: HookReport) {
    // Hooks keep the URL of the launch; the payload says which session the TUI is on now (it moves
    // with /clear and /resume).
    let id: string | undefined;
    if (r.tui) {
      // The TUI says which it is: whatever session it is on now (after /clear too), and only that.
      id = [...this.tuis].find(([, name]) => name === r.tui)?.[0];
      if (!id) return;
    } else {
      // TUIs started before hooks named their tmux session: by the launch, followed where it moved.
      const p = parseSessionId(r.sessionId);
      const now = p && r.nativeId ? makeId(p.harness, r.nativeId) : r.sessionId;
      id = r.sessionId;
      for (let i = 0; i < 100 && this.moved.has(id); i++) id = this.moved.get(id)!;
      if (this.tuis.has(now) && this.tuis.get(now) === this.tuis.get(id)) id = now;
    }
    const s = this.o.core.sessions.get(id);
    if (!s || !this.tuis.has(s.id) || s.state.mode !== "terminal" || !s.state.terminal) return;
    const term = s.state.terminal;
    // The mode the TUI runs in now (Shift+Tab there changes it): shown, and kept for Back to Tether.
    // (A subagent's hook carries the subagent's own mode.)
    if (r.permissionMode && !r.agentId) this.seenMode(s, r.permissionMode);
    // Only a real session id moves the terminal (it becomes a Tether session id and a file name).
    if (r.event === "SessionStart" && r.nativeId && r.nativeId !== s.summary.nativeId && UUID.test(r.nativeId)) {
      void this.rebind(s, r.nativeId, r.source).catch((e) => this.log(`${s.id}: couldn't follow the TUI to ${r.nativeId}: ${e?.message ?? e}`));
      return;
    }
    // Tether doesn't follow the TUI's turns (SPEC §8): only Needs you, set here and never cleared by
    // a hook (a subagent's hooks come while the main agent's question is still open).
    switch (r.event) {
      case "PermissionRequest":
      case "Elicitation":
        // The prompt or question shows now (Notification says so seconds later).
        this.needsYou(s, term, askingFor(r));
        break;
      case "Notification":
        if (!NEEDS_YOU.has(r.notificationType ?? "") && !(r.notificationType === undefined && /permission|approv/i.test(r.message ?? ""))) break;
        // PermissionRequest said it first, and more precisely ("…asking you something"): kept.
        if (term.attention) break;
        this.needsYou(s, term, r.message ?? "Claude needs you in the terminal.");
        break;
    }
  }

  /** Whether the harness reports terminal attention via hooks. */
  private hasAttentionHooks(s: Session): boolean {
    return s.capabilities.terminalHooks ?? (s.summary.harness === "claude");
  }

  /** A question on the TUI's screen is Needs you. */
  private screenAttention(s: Session, push = true) {
    const term = s.state.terminal;
    if (term) this.needsYou(s, term, askingMessage(s), push);
  }

  /** The agent waits on the person: Needs you (announced once, however many hooks say so). */
  private needsYou(s: Session, term: NonNullable<LiveState["terminal"]>, message: string, push = true) {
    const already = !!term.attention;
    this.promptSince.delete(s.id);
    s.setState({ status: "waiting", terminal: { ...term, attention: message } });
    this.o.core.touch(s, { updatedAt: this.o.core.now() });
    if (!already && push) this.o.core.o.bus.emit("attention", { sessionId: s.id, message });
  }

  /** Needs you is over: the TUI showed its prompt (no dialog) for a while, or it is being left. */
  private answered(s: Session) {
    const term = s.state.terminal;
    this.promptSince.delete(s.id);
    this.askingChecks.delete(s.id);
    if (!term?.attention && s.state.status !== "waiting") return;
    s.setState({ status: "idle", terminal: { ...term!, attention: undefined } });
    this.o.core.touch(s);
  }

  /**
   * The TUI moved to another session (/clear starts one, /resume opens one): the terminal, Tether's
   * view and Back to Tether follow it. The old session is left stored with a notice pointing on.
   */
  private async rebind(old: Session, nativeId: string, source?: string) {
    const name = this.nameOf(old.id);
    const core = this.o.core;
    const newId = makeId(old.summary.harness, nativeId);
    if (this.tuis.has(newId)) return;
    this.log(`${old.id}: the TUI moved to ${newId}${source ? ` (${source})` : ""}`);
    let n = await core.open(newId).catch(() => undefined);
    if (!n) {
      // /clear: nothing of it is stored until something is typed.
      n = core.create(old.summary.harness, nativeId, old.summary.projectPath, { model: old.state.model, effort: old.state.effort, permissionMode: old.state.permissionMode });
      n.transcript = new Transcript();
      const kept = this.o.live.keptPrefs(old);
      const billingSource = this.o.live.sourceOf(old);
      core.o.prefs.set(n.id, { source: billingSource, ...kept });
      if (!isSubscriptionSource(billingSource)) n.setState({ retryThrottled: !!kept.retryThrottled });
    }
    core.pin(n);
    try {
      // What waits there waits for Back to Tether, as in any handoff (held first: the driver's end
      // would send it).
      this.o.live.queue.hold(n, "terminal");
      if (n.driver || n.starting) await this.o.live.release(n);
      // The TUI goes on with the model and mode it runs in, on any session it moves to.
      const { model, effort, permissionMode, modelResolved } = old.state;
      // Whatever session the TUI opens, it runs on the source it was started with, and says so.
      const terminalSource = this.o.live.sourceOf(old);
      const targetSource = this.o.live.sourceOf(n);
      if (terminalSource !== targetSource && (isAccountSource(terminalSource) || isAccountSource(targetSource))) {
        core.o.prefs.set(n.id, { source: terminalSource, nextBilling: undefined, sourceSwitchFailed: undefined });
        core.o.prefs.flush();
        n.setState({ plan: core.planFor(n.summary.harness, terminalSource), nextBilling: undefined, sourceSwitchFailed: undefined });
      }
      n.setState({ model, effort, permissionMode, modelResolved, ...(old.state.billing ? { billing: old.state.billing } : {}) });
      await this.markEntries(n);
      if (this.modeShown.delete(old.id)) this.modeShown.add(n.id);
      this.modeEntries.delete(old.id);
      core.o.prefs.set(old.id, { tui: undefined });
      core.o.prefs.set(n.id, { projectPath: n.summary.projectPath, model, effort, permissionMode });
      this.tuis.delete(old.id);
      this.promptSince.delete(old.id);
      this.askingChecks.delete(old.id);
      // Its hooks go on naming the session it was launched for: remember where that is now.
      const launch = [...this.moved].find(([, v]) => v === old.id)?.[0] ?? old.id;
      this.moved.set(launch, newId);
      if (launch !== old.id) this.moved.delete(old.id);
      // The launcher's lease totals follow the TUI, one copy each (terminalCost).
      const route = this.costRoutes.get(name);
      if (route) { route.session = newId; this.moveCosts(name, route); }
      core.o.prefs.set(newId, { clearedFrom: old.id });
      await this.o.tmux.tag(name, "launch", launch).catch(() => {});
      await this.o.tmux.tag(name, "session", newId).catch(() => {});
      this.adopt(n, name);
      // Queued meanwhile, before the mode said terminal.
      this.o.live.queue.hold(n, "terminal");
    } finally {
      core.unpin(n);
    }
    await core.load(old).catch(() => {});
    const why = source === "clear" ? "after /clear" : source === "resume" ? "with /resume" : "";
    old.apply({ type: "msg", msg: { id: `n-${randomUUID()}`, role: "notice", level: "info", ts: core.now(), parts: [{ type: "text", text: `The terminal continued in another session${why ? ` ${why}` : ""}.` }], link: { sessionId: newId, label: "Open it" } } });
    this.o.live.setMode(old, "stored", { status: "idle", terminal: undefined, continuedIn: newId });
    // A TUI nobody used, then /clear: the old session never started (views follow continuedIn).
    if ((await this.settleFresh(old)) && !old.state.queue.length) {
      core.dropFresh(old);
      return;
    }
    core.tail(old);
    core.scheduleEvict(old);
  }

  // ---------------- tmux ----------------

  /** At start: TUIs that outlived the last runner are this runner's again (SPEC §8). */
  async readopt() {
    for (const t of await this.o.tmux.list()) {
      if (t.kind !== "tui" || !t.sessionId) continue;
      let s = await this.o.core.open(t.sessionId).catch(() => undefined);
      if (!s) {
        // A new session nothing was typed into yet: the store doesn't know it.
        const p = parseSessionId(t.sessionId);
        if (!p) continue;
        try {
          const prefs = this.o.core.o.prefs.get(t.sessionId);
          s = this.o.core.create(p.harness, p.nativeId, t.projectPath, { model: prefs.model, effort: prefs.effort, permissionMode: prefs.permissionMode });
          s.transcript = new Transcript();
          // What waited for this terminal is still waiting.
          s.setState(MessageQueue.saved(prefs));
        } catch {
          continue;
        }
      }
      if (t.launchedFor && t.launchedFor !== s.id) this.moved.set(t.launchedFor, s.id);
      this.moveCosts(t.name, this.routeCosts(t.name, s.id, t.costLeases, true));
      this.adopt(s, t.name);
      // The baseline from its start stands: what it wrote since is its own.
      const saved = this.o.core.o.prefs.get(s.id).tui?.entries;
      if (saved !== undefined) this.modeEntries.set(s.id, saved);
      else if (s.capabilities.terminal === "handoff") await this.markEntries(s);
      this.log(`readopted the terminal of ${s.id}`);
      // No status is inferred; a question on its screen is Needs you (no push: it was announced).
      if (s.capabilities.terminal === "handoff" && (await this.readScreen(s, t.name))?.state === "asking") {
        this.screenAttention(s, false);
      }
    }
    for (const [id, tui] of this.o.core.o.prefs.inTerminal()) if (!this.tuis.has(id)) await this.settleMissed(id, tui);
    this.o.core.o.prefs.flush();
  }

  private startPoll() {
    if (this.poll) return;
    this.poll = setInterval(() => void this.check(), this.o.pollMs ?? 1000);
    this.poll.unref?.();
  }

  /** Looks for TUIs that are gone, and for Needs you whose dialog is gone. */
  private async check() {
    if (this.polling) return;
    this.polling = true;
    try {
      if (!this.tuis.size) {
        clearInterval(this.poll);
        this.poll = undefined;
        return;
      }
      const live = new Set((await this.o.tmux.list()).map((t) => t.name));
      for (const [id, name] of [...this.tuis]) if (!live.has(name) && !this.returning.has(id)) await this.gone(id);
      for (const [id, name] of [...this.tuis]) if (live.has(name)) await this.checkScreen(id, name);
    } finally {
      this.polling = false;
    }
  }

  /**
   * What the TUI's screen says each round: the mode and background shells on its status line (Shift+Tab
   * fires no hook), and Needs you clearing, only on evidence: the screen shows its prompt box (no
   * dialog, which would replace it) on every check for a while. Hooks never clear it.
   */
  private async checkScreen(id: string, name: string) {
    const s = this.o.core.sessions.get(id);
    if (!s || s.state.mode !== "terminal" || !s.state.terminal || this.returning.has(id)) {
      this.askingChecks.delete(id);
      return void this.promptSince.delete(id);
    }
    const seen = await this.readScreen(s, name, 1);
    // Asked or moved on meanwhile: what was read isn't this session's any more.
    if (this.tuis.get(id) !== name || this.returning.has(id) || !s.state.terminal) return;
    if (seen?.mode) this.seenMode(s, seen.mode);
    if (seen && seen.state !== "unknown" && seen.state !== "picker" && seen.state !== "asking" && !!seen.background !== !!s.state.terminal.background) s.setState({ terminal: { ...s.state.terminal, background: seen.background } });
    if (seen?.state === "asking") {
      this.promptSince.delete(id);
      const count = (this.askingChecks.get(id) ?? 0) + 1;
      this.askingChecks.set(id, count);
      if (!this.hasAttentionHooks(s) && count >= 2 && !s.state.terminal.attention) {
        this.screenAttention(s, true);
      }
      return;
    }
    this.askingChecks.delete(id);
    if (!s.state.terminal.attention) return void this.promptSince.delete(id);
    if (!seen || (seen.state !== "idle" && seen.state !== "busy")) return void this.promptSince.delete(id);
    const since = this.promptSince.get(id) ?? this.o.core.now();
    this.promptSince.set(id, since);
    if (this.o.core.now() - since >= (this.o.clearAfterMs ?? 3000)) {
      this.log(`${s.id}: its question was answered in the terminal`);
      this.answered(s);
    }
  }

  /** An attach's PTY ended by itself: its tmux session may be gone. */
  private async attachExited(target: string) {
    if (await this.o.tmux.has(target)) return;
    const id = [...this.tuis].find(([, name]) => name === target)?.[0];
    if (id && !this.returning.has(id)) await this.gone(id);
  }
}
