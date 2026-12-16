// Typed commands the core answers itself (SPEC §9 Commands); the rest go to the harness as messages.
// Branches only on what the adapter says, never on the harness.

import { randomUUID } from "node:crypto";
import { commandMenu, findMode, instantRoute, needsTerminal, parseCommand, TETHER_NAMES, theirs, type CommandRoute, type HarnessCommand, type NoticeAction } from "../../../shared/commands";
import { replyBack } from "../../../shared/copyReply";
import { modelLabel } from "../../../shared/labels";
import type { BillingSource } from "../../../shared/credentials";
import { HARNESS_LABELS, type HarnessId, type ModelList, type Msg } from "../../../shared/transcript";
import type { CredentialSnapshot } from "../credentials";
import type { Adapter, Driver } from "./adapter";
import type { Session } from "./session";
import { checkFolder, type SessionCore } from "./sessions";

export interface CommandHost {
  core: SessionCore;
  models(s: Session): Promise<ModelList>;
  setModel(id: string, model: string): Promise<void>;
  setEffort(id: string, effort: string): Promise<void>;
  setPermissionMode(id: string, mode: string): Promise<void>;
  /** /clear, /new: a new session like this one (folder, harness, source, model, effort, mode); its id */
  fresh(s: Session, title?: string): Promise<string>;
  /** answered: the queue moves on (no turn ran, so no turn's end says so) */
  settled(s: Session): void;
  /** /fork: a fork of the whole session (the fork module's); its id */
  fork(s: Session): Promise<string>;
  /** the session's process, started if it isn't (a `harness` route's call) */
  driver(s: Session): Promise<Driver>;
  /** /status: the source it runs on, as the header names it, and the harness's version */
  source(s: Session): string;
  version?(s: Session): Promise<string | undefined>;
  /** listFolderCommands: a source's credential where it changes the list (a Claude account's config folder); else undefined */
  credential?(harness: HarnessId, source: BillingSource): CredentialSnapshot | undefined;
}

const said = (text: string, level: Msg["level"] = "info"): Msg => ({ id: `n-${randomUUID()}`, role: "notice", level, ts: Date.now(), parts: [{ type: "text", text }] });
/** How long Run on a question stays good (decision 4): after that, or once a turn came after it, it's asked again. */
export const CONFIRM_TTL_MS = 15 * 60_000;
const acting = (text: string, action: NoticeAction): Msg => ({ ...said(text), action });
/** 12345 → "12k", 1000000 → "1M" */
const kilo = (n: number) => (n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

export class Commands {
  /** each session's harness's last list for its menu, by name (with no process to ask: lists) */
  private listed = new Map<string, Map<string, HarnessCommand>>();

  constructor(private h: CommandHost) {}

  async list(id: string): Promise<HarnessCommand[]> {
    const s = await this.h.core.open(id);
    const a = this.h.core.adapter(s.summary.harness);
    if (!a.capabilities.commands || !a.listCommands) return [];
    const list = await a.listCommands(s.summary.projectPath, s.driver);
    this.listed.set(s.id, new Map(list.map((c) => [c.name, c])));
    return this.menu(a, list);
  }

  /**
   * The menu for a folder with no session (a draft's, listFolderCommands): the harness's list for it,
   * asked without starting anything that stays. A folder that isn't there has none ("~": the home
   * folder, No folder). `source`: the one picked, for a Claude account's own plugins.
   */
  async folder(harness: HarnessId, projectPath: string, source?: BillingSource): Promise<HarnessCommand[]> {
    const a = this.h.core.adapter(harness);
    if (!a.capabilities.commands || !a.listCommands) return [];
    const f = checkFolder(projectPath);
    if (f.state !== "exists") return [];
    const credential = source ? this.h.credential?.(harness, source) : undefined;
    return this.menu(a, await a.listCommands(f.path, undefined, credential));
  }

  /** Tether's own first (with the harness's names for them), then the harness's, its terminal-only commands marked (commandMenu). */
  private menu(a: Adapter, list: HarnessCommand[]): HarnessCommand[] {
    return commandMenu(list, a.commandRoute ? (name, args) => a.commandRoute!(name, args) : undefined, a.terminalCommands, TETHER_NAMES[a.id]);
  }

  /** Text that waits for the turn instead of steering it. */
  async isCommand(s: Session, text: string): Promise<boolean> {
    if (!this.h.core.adapter(s.summary.harness).capabilities.commands) return false;
    return this.routed(s, text) || !!(await s.driver?.isCommand?.(text));
  }

  /** What the core does with this text, if anything (no await: a send checks and claims the session at once). */
  private route(s: Session, text: string) {
    const c = parseCommand(text);
    const a = this.h.core.adapter(s.summary.harness);
    const route = c && a.capabilities.commands ? a.commandRoute?.(c.name, c.args) : undefined;
    if (!c || !route) return undefined;
    // A TUI-only name the harness itself lists (an agy workflow called /context) is the harness's:
    // it goes there, never "needs the terminal". So is a custom command or skill with the name of
    // one Tether stands in for (an OpenCode command called /status): theirs.
    if (theirs(route, s.driver?.lists?.(c.name) ?? this.listed.get(s.id)?.get(c.name))) return undefined;
    return { name: c.name, route };
  }

  routed(s: Session, text: string) {
    return !!this.route(s, text);
  }

  /** A command asked about first (it costs money): its name. */
  costly(s: Session, text: string): string | undefined {
    const r = this.route(s, text);
    return r && "confirm" in r.route ? r.name : undefined;
  }

  /**
   * Attachments with a command Tether answers itself would be lost: refused, said why. Only /plan's
   * message takes them (it goes on as a message).
   */
  refuseAttachments(s: Session, text: string, count: number) {
    const r = count ? this.route(s, text) : undefined;
    if (r && !("plan" in r.route && r.route.then)) throw new Error(`Tether answers /${r.name} itself, so it takes no attachments. Send them in a message of their own.`);
  }

  /** Answered at once, even while a turn runs (instantRoute): it changes nothing and reaches no harness. */
  instant(s: Session, text: string) {
    const r = this.route(s, text);
    return !!r && instantRoute(r.route);
  }

  /**
   * Answers a text that's `routed`: nothing goes to the harness. `then`: a message to send now, as
   * typed after /plan, once Plan mode is on.
   */
  async run(s: Session, text: string, o: { clientId?: string } = {}): Promise<{ then?: string } | undefined> {
    const r = this.route(s, text);
    if (!r) return;
    const { name, route } = r;
    // The page that sent it does the notice's action at once (Msg.actionFor). Only this send's: the
    // session's clientId is a turn's.
    const sender = o.clientId;
    // No turn: the session's status stays as it is (a turn may be running, for an instant one),
    // and no turn is counted (Diff's Turn scope has none for it). A fork forks finished turns only.
    await this.h.core.load(s);
    // The page that sent it: the one that follows /clear (continuedBy).
    const by = sender ?? "";
    // Only Tether has it (an "n-" id): kept with its notices, so it stays where it was on a reload
    // (Session.apply, notices.ts withOverlay), its answer right after it.
    const cmd: Msg = { id: `n-cmd-${randomUUID()}`, role: "user", ts: Date.now(), localCommand: true, tetherCommand: true, parts: [{ type: "text", text: text.trim() }], ...(sender ? { clientId: sender } : {}) };
    s.apply({ type: "msg", msg: cmd });
    let then: string | undefined;
    try {
      const out = await this.answer(s, name, route, text.trim());
      if (out.msg) s.apply({ type: "msg", msg: { ...out.msg, answers: cmd.id, ...(out.msg.action && sender && out.msg.action.kind !== "confirm" ? { actionFor: sender } : {}) } });
      if (out.fresh) s.setState({ continuedIn: out.fresh, continuedBy: by });
      then = out.then;
    } catch (e) {
      s.apply({ type: "msg", msg: { ...said((e as Error)?.message ?? String(e), "error"), answers: cmd.id } });
    }
    this.h.settled(s);
    return then ? { then } : undefined;
  }

  private async answer(s: Session, name: string, route: CommandRoute, text: string): Promise<{ msg?: Msg; then?: string; fresh?: string }> {
    if ("terminal" in route) return { msg: said(needsTerminal(name)) };
    if ("act" in route) return { msg: this.act(s, route.act, route.arg) };
    if ("copy" in route) {
      const hit = replyBack(s.transcript?.messages as Msg[] ?? [], route.copy, s.state.status !== "idle");
      if (!hit) return { msg: said(route.copy > 1 ? `There aren't ${route.copy} finished replies to copy.` : "No finished reply to copy yet.", "warning") };
      return { msg: acting(route.copy > 1 ? `Copying the reply ${route.copy} turns back.` : "Copying the last reply.", { kind: "copy", ...hit }) };
    }
    if ("status" in route) return { msg: await this.status(s) };
    if ("folder" in route) return { msg: said(`Folder: ${s.summary.projectPath}`) };
    if ("confirm" in route) return { msg: acting(`${route.confirm} Run it?`, { kind: "confirm", text }) };
    if ("fork" in route) {
      const id = await this.h.fork(s);
      return { msg: { ...acting("Forked into a new session.", { kind: "open" }), link: { sessionId: id, label: "Open it" } } };
    }
    if ("harness" in route) {
      const d = await this.h.driver(s);
      if (!d.command) return { msg: said(needsTerminal(name)) };
      return { msg: said(await d.command(route.harness, parseCommand(text)?.args ?? "")) };
    }
    if ("plan" in route) return this.plan(s, route.then);
    if ("fresh" in route) {
      // The old session stays as it is; views follow continuedIn to the new one (SessionView).
      const id = await this.h.fresh(s, route.title);
      return { msg: { ...said("Started a new session with the same settings."), link: { sessionId: id, label: "Open it" } }, fresh: id };
    }
    return { msg: await this.setting(s, route.setting, route.value) };
  }

  /** A notice whose action the browser carries out (SPEC §9 Commands). */
  private act(s: Session, what: Extract<CommandRoute, { act: string }>["act"], arg?: string): Msg {
    switch (what) {
      case "diff":
        return acting("Opening Diff.", { kind: "diff" });
      case "turn":
        return acting("Opening Diff's Turn scope: restore the files to before a turn there.", { kind: "diff", scope: "turn" });
      case "usage":
        return acting("Opening Usage.", { kind: "usage" });
      case "sessions":
        return acting(arg ? `Searching the sessions for “${arg}”.` : "Opening the sessions.", { kind: "sessions", ...(arg ? { query: arg } : {}) });
      case "export":
        return acting("The transcript, as Markdown.", { kind: "export" });
      case "login":
        return acting(`Signing in and out is in Tether's settings: Credentials, ${HARNESS_LABELS[s.summary.harness]}.`, { kind: "login" });
      case "side":
        return acting("Opening a side chat.", { kind: "side", ...(arg ? { question: arg } : {}) });
    }
  }

  /** /status: what the session runs with, a line each. */
  private async status(s: Session): Promise<Msg> {
    const list = await this.h.models(s).catch(() => undefined);
    const label = (opts: { id: string; label: string }[] | undefined, id?: string) => (id ? (opts?.find((o) => o.id === id)?.label ?? id) : "Default");
    const version = await this.h.version?.(s).catch(() => undefined);
    const st = s.state;
    const ctx = st.context && st.context.total > 0 ? `${kilo(st.context.used)} of ${kilo(st.context.total)} tokens (${Math.round((st.context.used / st.context.total) * 100)}%)` : "not known yet";
    const lines = [
      `Harness: ${HARNESS_LABELS[s.summary.harness]}${version ? ` ${version}` : ""}`,
      `Model: ${modelLabel(st.model, list?.models, st.modelResolved)}`,
      `Effort: ${label(list?.efforts, st.effort)}`,
      `Mode: ${label(list?.permissionModes, st.permissionMode)}`,
      `Source: ${this.h.source(s)}`,
      `Folder: \`${s.summary.projectPath}\``,
      `Context: ${ctx}`,
    ];
    return said(`**Status**\n\n${lines.map((l) => `- ${l}`).join("\n")}`);
  }

  /** /plan: Plan mode on; bare and already on, it says so. With text, the text goes once it's on. */
  private async plan(s: Session, then?: string): Promise<{ msg?: Msg; then?: string }> {
    const plan = (await this.h.models(s)).permissionModes.find((m) => m.id === "plan");
    if (!plan) return { msg: said("There's no Plan mode here.", "warning") };
    if (s.state.permissionMode === plan.id) return then ? { then } : { msg: said(`Already in ${plan.label} mode.`) };
    await this.h.setPermissionMode(s.id, plan.id);
    return { msg: said(`Mode: ${plan.label}`), then };
  }

  private async setting(s: Session, what: "model" | "effort" | "title" | "mode", value?: string): Promise<Msg> {
    if (what === "title") {
      this.h.core.o.prefs.set(s.id, { title: value });
      this.h.core.o.prefs.flush();
      this.h.core.touch(s, { title: value });
      return said(`Renamed to ${value}`);
    }
    const list = await this.h.models(s);
    const same = (x?: string) => x?.toLowerCase() === value?.toLowerCase();
    if (what === "mode") {
      const modes = list.permissionModes;
      const label = (id?: string) => modes.find((m) => m.id === id)?.label ?? id ?? "Default";
      const choices = () => `The modes: ${modes.map((m) => m.label).join(", ")}.`;
      if (!value) return said(`Mode: ${label(s.state.permissionMode)}`);
      const hit = findMode(modes, value);
      if (!hit) return said(modes.length ? `No mode ${value}. ${choices()}` : "There are no modes to pick from here.", "warning");
      await this.h.setPermissionMode(s.id, hit.id);
      return said(`Mode: ${hit.label}`);
    }
    if (what === "model") {
      if (!value) return said(`Model: ${modelLabel(s.state.model, list.models, s.state.modelResolved)}`);
      const hit = list.models.find((m) => same(m.id) || same(m.label) || same(m.resolved));
      if (!hit) return said(`No model ${value}.`, "warning");
      await this.h.setModel(s.id, hit.id);
      return said(`Model: ${hit.label}`);
    }
    const label = (id?: string) => list.efforts.find((e) => e.id === id)?.label ?? id ?? "Default";
    if (!value) return said(`Effort: ${label(s.state.effort)}`);
    const hit = list.efforts.find((e) => same(e.id) || same(e.label));
    if (!hit) return said(`No effort ${value}.`, "warning");
    await this.h.setEffort(s.id, hit.id);
    return said(`Effort: ${hit.label}`);
  }
}
