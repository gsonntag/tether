// Typed commands the core answers itself (SPEC §9 Commands); the rest go to the harness as messages.
// Branches only on what the adapter says, never on the harness.

import { randomUUID } from "node:crypto";
import { findMode, needsTerminal, parseCommand, TETHER_NAMES, withTetherCommands, type CommandRoute, type HarnessCommand } from "../../../shared/commands";
import { modelLabel } from "../../../shared/labels";
import type { ModelList, Msg } from "../../../shared/transcript";
import type { Session } from "./session";
import type { SessionCore } from "./sessions";

export interface CommandHost {
  core: SessionCore;
  models(s: Session): Promise<ModelList>;
  setModel(id: string, model: string): Promise<void>;
  setEffort(id: string, effort: string): Promise<void>;
  setPermissionMode(id: string, mode: string): Promise<void>;
  /** /clear, /new: a new session like this one (folder, harness, source, model, effort, mode); its id */
  fresh(s: Session, title?: string): Promise<string>;
  /** a turn's worth of status change, so the queue moves on */
  status(s: Session, status: "running" | "idle"): void;
}

const said = (text: string, level: Msg["level"] = "info"): Msg => ({ id: `n-${randomUUID()}`, role: "notice", level, ts: Date.now(), parts: [{ type: "text", text }] });

export class Commands {
  /** each session's names in the harness's last list for its menu (with no process to ask: lists) */
  private listed = new Map<string, Set<string>>();

  constructor(private h: CommandHost) {}

  async list(id: string): Promise<HarnessCommand[]> {
    const s = await this.h.core.open(id);
    const a = this.h.core.adapter(s.summary.harness);
    if (!a.capabilities.commands || !a.listCommands) return [];
    const list = await a.listCommands(s.summary.projectPath, s.driver);
    this.listed.set(s.id, new Set(list.map((c) => c.name)));
    return a.commandRoute ? withTetherCommands(list, (name, args) => a.commandRoute!(name, args), TETHER_NAMES[s.summary.harness]) : list;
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
    // A TUI-only name the harness itself lists (an OpenCode custom command called /status, an agy
    // workflow called /context) is the harness's: it goes there, never "needs the terminal".
    if (c && route && "terminal" in route && (s.driver?.lists?.(c.name) || this.listed.get(s.id)?.has(c.name))) return undefined;
    return c && route ? { name: c.name, route } : undefined;
  }

  routed(s: Session, text: string) {
    return !!this.route(s, text);
  }

  /**
   * Answers a text that's `routed`: nothing goes to the harness. `then`: a message to send now, as
   * typed after /plan, once Plan mode is on.
   */
  async run(s: Session, text: string): Promise<{ then?: string } | undefined> {
    const r = this.route(s, text);
    if (!r) return;
    const { name, route } = r;
    await this.h.core.load(s);
    // Running while it's answered, so nothing else starts meanwhile; not when background work keeps
    // it running already (its status isn't the command's to end).
    const idle = s.state.status === "idle";
    if (idle) this.h.status(s, "running");
    // The page that sent it (the command's message takes the id below): the one that follows /clear.
    const by = s.clientId ?? "";
    s.apply({ type: "msg", msg: { id: randomUUID(), role: "user", ts: Date.now(), localCommand: true, parts: [{ type: "text", text: text.trim() }] } });
    let then: string | undefined;
    try {
      const out = await this.answer(s, name, route);
      if (out.msg) s.apply({ type: "msg", msg: out.msg });
      if (out.fresh) s.setState({ continuedIn: out.fresh, continuedBy: by });
      then = out.then;
    } catch (e) {
      s.apply({ type: "msg", msg: said((e as Error)?.message ?? String(e), "error") });
    }
    if (idle) this.h.status(s, "idle");
    return then ? { then } : undefined;
  }

  private async answer(s: Session, name: string, route: CommandRoute): Promise<{ msg?: Msg; then?: string; fresh?: string }> {
    if ("terminal" in route) return { msg: said(needsTerminal(name)) };
    if ("plan" in route) return this.plan(s, route.then);
    if ("fresh" in route) {
      // The old session stays as it is; views follow continuedIn to the new one (SessionView).
      const id = await this.h.fresh(s, route.title);
      return { msg: { ...said("Started a new session with the same settings."), link: { sessionId: id, label: "Open it" } }, fresh: id };
    }
    return { msg: await this.setting(s, route.setting, route.value) };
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
