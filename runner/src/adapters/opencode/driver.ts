// A live OpenCode session (SPEC §6) on the shared `opencode serve` (daemon.ts). Every prompt goes
// with the model, agent and variant shown in Tether (`prompt_async`: they stick to the session), so
// a turn runs what's shown; the permission mode is a ruleset on the session (modes.ts). What the
// session does streams in on the server's event stream (client.ts) and becomes transcript events
// (stream.ts); permission and question requests go to the broker. A message sent while a turn runs
// joins that turn at its next step (OpenCode queues it into the running loop): that's steering.
// The server outlives the runner: a runner that starts again joins a running turn and watches it.

import { isCompact, isTuiCommand } from "./commands";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { MODES_PLUGIN, PLUGIN } from "./paths";
import type { Attachment } from "../../../../shared/attachments";
import { needsTerminal, type HarnessCommand } from "../../../../shared/commands";
import { tetherOrigin } from "../../../../shared/fromTether";
import type { Billing, Part, RequestQuestion } from "../../../../shared/transcript";
import { nativeImages } from "../../core/attachments";
import { movedDir } from "../../core/moved";
import { RESOLVED_ELSEWHERE, SendCancelled, type Decision, type Driver, type RequestAsk, type SendHooks, type Sink, type StartOpts } from "../../core/adapter";
import { classifyTool } from "../toolKind";
import { stepWanted } from "../../../../shared/checkpoints";
import { ocId, type OcClient, type OcEvent } from "./client";
import { daemon, dropDaemon, liveFolders } from "./daemon";
import { ensureHost, existingHost, hostCost, hostOf, hostRevision, providerOf, retireHost, type HostRef } from "./sources";
import { hostProvider, sourceBilling } from "./hostConfig";
import { contextWindow } from "./db";
import { agentOf, childRules, CONFIG_MODE, isReadOnly, lastMark, modeOf, modeRules, reachesReadOnly, readOnlyRules } from "./modes";
import { fetchModels, type OcProvider } from "./models";
import { modelKey, splitModel, usedTokens, type OcMessage, type OcPart } from "./parts";
import { OcStream } from "./stream";
import { OcChildren } from "./subagents";
import { registerGate, type GateRequest } from "./toolGate";
import { isTetherTool, toolServer } from "./tools";
import { savedAllows } from "./db";

/** What a session on the person's own OpenCode config draws from: whatever that config uses. */
export const OWN_CONFIG: Billing = { kind: "unknown", label: "OpenCode config" };

const sourceLabel = (s: string | undefined) => (s === "openai" || s === "azure" || s === "anthropic" || s === "bedrock" ? sourceBilling(s).label : "OpenCode config");

/**
 * The server a session runs on: its private host (a Tether-managed source), started on the
 * session's credential, or joined as it is to watch a turn; else the person's own OpenCode server.
 * A session never changes server: another source is a carry (a new session), refused here.
 */
async function clientFor(projectPath: string, host: HostRef | undefined, opts: StartOpts): Promise<OcClient> {
  const asked = opts.credential?.source;
  if (!host) {
    if (asked && asked !== "subscription") throw new Error(`This OpenCode session is on OpenCode config, not ${sourceLabel(asked)}. Nothing was sent.`);
    // A side chat runs on the side server, where no approval given in a live session reaches it (daemon.ts).
    return daemon(opts.readOnly ? "side" : "main");
  }
  if (opts.observe) {
    const c = await existingHost(host.id);
    if (!c) throw new Error("This session's private OpenCode host isn't running.");
    return c;
  }
  if (!opts.credential || asked !== host.source) throw new Error(`This OpenCode session is on ${sourceLabel(host.source)}, not ${sourceLabel(asked)}. Nothing was sent.`);
  return ensureHost(host, opts.credential, opts.model, projectPath);
}

/**
 * Billing confirmation for a key's host (SPEC, Credentials and billing safety): its OpenCode must
 * offer exactly Tether's provider for the source, at the loopback gateway; anything else and
 * nothing goes out (never a quiet fallback to some other provider or key).
 */
export async function confirmHost(c: OcClient, host: HostRef, directory: string): Promise<Billing> {
  return (await confirmedHost(c, host, directory)).billing;
}

async function confirmedHost(c: OcClient, host: HostRef, directory: string) {
  const [r, config] = await Promise.all([
    c.req<{ providers?: (OcProvider & { options?: { baseURL?: string } })[] }>("GET", "/config/providers", { directory }).catch(() => undefined),
    c.req<{ plugin?: unknown; mcp?: Record<string, unknown> }>("GET", "/config", { directory }).catch(() => undefined),
  ]);
  const ids = (r?.providers ?? []).map((p) => p.id);
  const want = hostProvider(host.source).id;
  const at = (r?.providers ?? []).every((p) => p.options?.baseURL === undefined || /^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(p.options.baseURL));
  if (ids.length !== 1 || ids[0] !== want || !at) throw new Error(`OpenCode didn't confirm ${sourceLabel(host.source)} as its only provider. Nothing was sent.`);
  // Nothing else of anyone's loaded: only Tether's plugin, and no MCP server but Tether's.
  if (!config) throw new Error(`OpenCode didn't show its config for ${sourceLabel(host.source)}. Nothing was sent.`);
  const plugins = Array.isArray(config.plugin) ? config.plugin : [];
  const servers = Object.keys(config.mcp ?? {});
  const tools = toolServer()?.name;
  const ours = [pathToFileURL(PLUGIN).href, pathToFileURL(MODES_PLUGIN).href];
  if (plugins.some((p) => typeof p !== "string" || !ours.includes(p)) || servers.some((s) => s !== tools)) {
    throw new Error(`OpenCode for ${sourceLabel(host.source)} loaded plugins or MCP servers that aren't Tether's (${[...plugins, ...servers].join(", ")}). Nothing was sent.`);
  }
  return { billing: sourceBilling(host.source), models: r?.providers?.[0]?.models };
}

/** "/name args" → the command and its arguments. */
export function parseCommand(text: string): { name: string; args: string } | undefined {
  const m = /^\/([\w:.-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return m ? { name: m[1]!, args: (m[2] ?? "").trim() } : undefined;
}

/** OpenCode's own server commands (1.19.6); the rest of its "command" source is the config's. */
const OC_OWN = new Set(["init", "review"]);

/**
 * OpenCode's commands (and skills) for a folder, for the message box's menu: its own, skills
 * (`source` "skill"), and custom commands (the config's commands, MCP prompts).
 */
export async function listCommands(c: OcClient, directory: string): Promise<HarnessCommand[]> {
  const list = await c.req<{ name?: string; description?: string; source?: string }[]>("GET", "/command", { directory });
  return (Array.isArray(list) ? list : [])
    .filter((x) => typeof x?.name === "string" && x.name)
    .map((x) => ({ name: x.name!, description: x.description ?? "", ...(x.source === "skill" ? { skill: true } : x.source === "mcp" || (x.source === "command" && !OC_OWN.has(x.name!)) ? { custom: true } : {}) }));
}

interface Settings {
  model?: string;
  effort?: string;
  permissionMode?: string;
}

/** How many times (25 ms apart) a tool gate looks for its call's part before going on without it. */
const PART_WAITS = 12;

export class OcDriver implements Driver {
  readonly pinsSettings = true;
  private stream = new OcStream();
  private unsubscribe?: () => void;
  private closed = false;
  private busyNow = false;
  /** a turn another client started (found on joining, or the TUI's) */
  private foreign = false;
  /** when Tether last sent a prompt: an idle right after it is the previous turn's */
  private sentAt = 0;
  private stopping = false;
  /** when OpenCode last said this session was busy */
  private sawBusy = 0;
  private lastError?: { message: string; status?: number };
  private settings: Settings = {};
  private confirmedModels?: OcProvider["models"];
  private readOnly = false;
  private asks = new Map<string, AbortController>();
  /** what the server last listed (commands, skills, MCP prompts), by name */
  private listed = new Map<string, HarnessCommand>();
  /** the session each open ask is from */
  private askFrom = new Map<string, string>();
  /** this session's subagents (child sessions) */
  private kids: OcChildren;
  /** what each prompt tells the agent of Tether's tools (none in a side chat) */
  private instructions?: string;
  /** the mode Tether's rules on the session say (their last mark), as written; undefined: none */
  private marked?: string;
  /** a session.status event came while a snapshot was being fetched: newer than the snapshot's status */
  private statusSeen = false;
  /** a resync running (one at a time; another gap meanwhile runs it again) */
  private resyncing?: Promise<void>;
  private resyncAgain = false;
  /** this session's subagents and theirs, by id: their requests ask here */
  readonly children = new Set<string>();
  /** stops this session's tool gates (toolGate.ts) */
  private ungate?: () => void;
  onExit?: (error?: string) => void;
  /** The credential revision its private host runs with (a source session's): the core restarts it when it changes. */
  readonly credentialRevision?: string;

  private constructor(
    readonly nativeId: string,
    private projectPath: string,
    private sink: Sink,
    private c: OcClient,
    /** a Tether-managed source's private host (sources.ts); none: the person's own OpenCode config */
    private host?: HostRef,
  ) {
    this.kids = new OcChildren(nativeId, () => this.sink, () => this.sink.mainChanged?.());
    if (host) this.credentialRevision = hostRevision(host.id);
  }

  static async open(nativeId: string, projectPath: string, opts: StartOpts, sink: Sink): Promise<OcDriver> {
    if (!existsSync(projectPath)) throw new Error(`The session's folder ${projectPath} doesn't exist any more.`);
    const host = hostOf(nativeId);
    const c = await clientFor(projectPath, host, opts);
    const d = new OcDriver(nativeId, projectPath, sink, c, host);
    try {
      await d.start(opts);
    } catch (e) {
      d.unsubscribe?.();
      d.ungate?.();
      throw e;
    }
    // Its list known early: a TUI name it lists (a custom command, a skill) stays its (lists).
    void d.commands().catch(() => {});
    return d;
  }

  /** The session's folder (OpenCode's own, once it answered). */
  get folder() {
    return this.projectPath;
  }

  private get dir() {
    return { directory: this.projectPath };
  }

  private async start(opts: StartOpts) {
    this.readOnly = !!opts.readOnly;
    if (this.readOnly) {
      // An approval saved as "always" in OpenCode's store outlives any rule Tether puts on the
      // session. (1.19.6 keeps a new Always only in its server's memory, and writes none here: the
      // real protection is that side chats run on a server of their own, daemon.ts "side". This
      // check covers stores another version or client wrote to.) Only one that reaches what a side chat may call matters: a tool it denies outright
      // isn't offered at all (modes.ts), but `read` is, and an approval can open MCP resources to it.
      const saved = savedAllows(this.nativeId).filter(reachesReadOnly);
      if (saved.length) throw new Error(`OpenCode has saved "always" approvals for this project that a read-only side chat can't rule out (${saved.slice(0, 3).join(", ")}${saved.length > 3 ? ", …" : ""}).`);
    }
    this.instructions = this.readOnly ? undefined : toolServer()?.instructions?.();
    // Listening first: nothing the session does from here on is missed.
    this.unsubscribe = this.c.subscribe({ event: (e) => this.event(e), resync: () => void this.resync(), lost: (why) => this.lost(why) });
    if (!await this.c.ready()) throw new Error("OpenCode's event stream didn't connect. Try again.");
    // Checkpoints' steps (SPEC §10): Tether's plugin asks before each call (none in a read-only side chat).
    if (!this.readOnly) this.ungate = registerGate({ owns: (sid) => !this.closed && (sid === this.nativeId || this.children.has(sid)), gate: (g) => this.toolGate(g) });
    const info: any = await this.c.req("GET", `/session/${this.nativeId}`, this.dir).catch((e) => {
      throw new Error(`OpenCode has no session ${this.nativeId}: ${(e as Error).message}`);
    });
    if (typeof info?.directory === "string" && info.directory) this.projectPath = info.directory;
    liveFolders[this.readOnly ? "side" : "main"].add(this.projectPath);
    // Known before the subagents are loaded: each is checked against it.
    this.marked = lastMark(info?.permission);
    const [, , confirmed] = await Promise.all([
      this.loadChildren(),
      this.snapshot(false),
      this.host ? confirmedHost(this.c, this.host, this.projectPath) : undefined,
    ]);
    this.confirmedModels = confirmed?.models;
    const stored = modeOf(info?.permission, info?.agent);
    const own = info?.model ? { model: this.shownModel(info.model.providerID, info.model.id), effort: info.model.variant && info.model.variant !== "default" ? info.model.variant : undefined } : {};
    // A rejoined turn is only watched; otherwise the session takes what Tether shows. Never
    // "OpenCode config" over a ruleset of Tether's: its rules are what the session runs.
    let mode = this.readOnly ? "default" : opts.observe ? stored : (opts.permissionMode ?? stored);
    if (mode === CONFIG_MODE && this.marked) mode = stored === CONFIG_MODE ? "default" : stored;
    if (this.readOnly) {
      if (!isReadOnly(info?.permission)) await this.patchRules(readOnlyRules(), "readOnly");
    } else if (!opts.observe && mode !== CONFIG_MODE && this.marked !== mode) {
      // Plan shown for OpenCode's plan agent isn't Tether's Plan until its rules are on the session.
      await this.patchRules(modeRules(mode), mode);
    }
    this.settings = {
      model: opts.observe ? own.model : (opts.model ?? own.model),
      effort: opts.observe ? own.effort : (opts.effort ?? own.effort),
      permissionMode: mode,
    };
    const last = this.stream.lastAssistant();
    const context = this.contextOf(last);
    this.sink.state({ ...this.settings, billing: confirmed?.billing ?? OWN_CONFIG, ...(context ? { context } : {}), ...(this.busyNow ? { status: "running" } : {}) });
    if (this.host) this.sink.cost?.(hostCost(this.host.id));
    await this.reconcileRequests();
    // Context windows of config-defined models come with the model list.
    void fetchModels(this.c, this.projectPath, false, this.host ? providerOf(this.host.source) : undefined).catch(() => {});
  }

  /**
   * A new subagent must carry the session's mode (the plugin gives it; OpenCode alone gives a
   * child only its parent's denies). One in an older mode (switched meanwhile) is brought up to
   * date. One with no mode of Tether's means the plugin isn't working: it's given the mode and
   * stopped, and the session says so (fail closed).
   */
  private async checkChild(id: string, permission: unknown) {
    // What the session's own rules say (mid-switch, the shown setting can run ahead of them).
    const mode = this.marked;
    if (this.readOnly || !mode || mode === CONFIG_MODE || mode === "readOnly") return;
    const rules = Array.isArray(permission) ? permission : [];
    const mark = lastMark(rules);
    if (mark === mode) return;
    try {
      await this.patchRules(childRules(modeRules(mode)), mode, id);
    } catch (e) {
      console.warn("opencode: a subagent's mode didn't apply:", (e as Error)?.message ?? e);
      if (mark) return void (await this.c.req("POST", `/session/${id}/abort`, this.dir).catch(() => {}));
    }
    if (mark) return;
    await this.c.req("POST", `/session/${id}/abort`, this.dir).catch(() => {});
    this.sink.state({ error: "OpenCode started a subagent without this session's permissions (Tether's plugin isn't loaded), so Tether stopped it." });
  }

  private async patchRules(rules: unknown[], mark: string, session = this.nativeId) {
    await this.c.req("PATCH", `/session/${session}`, { ...this.dir, body: { permission: rules } });
    if (session === this.nativeId) this.marked = mark;
  }

  /**
   * The latest messages and the status as the server has them: silently on start, as
   * replacements after a gap. Events keep coming meanwhile; what they change is newer than the
   * snapshot and isn't overwritten (OcStream.watch), and a status event wins over the fetched one.
   */
  private async snapshot(emit: boolean) {
    this.stream.watch();
    this.kids.watch();
    this.statusSeen = false;
    const [list, status] = await Promise.all([
      this.c.req<{ info: OcMessage; parts: OcPart[] }[]>("GET", `/session/${this.nativeId}/message`, { ...this.dir, query: { limit: "30" } }).catch(() => undefined),
      this.c.req<Record<string, { type: string }>>("GET", "/session/status", this.dir).catch(() => undefined),
    ]);
    this.stream.seed(Array.isArray(list) ? list : [], emit);
    this.flush();
    if (status && typeof status === "object" && !this.statusSeen) {
      const t = status[this.nativeId]?.type;
      // Only busy sessions are listed: absent is idle.
      if (t && t !== "idle") {
        if (!emit) this.busyNow = this.foreign = true;
        else this.running();
      } else if (emit) this.ended();
    }
    // Subagents too: one whose idle came during the gap has ended (a background one would stay running).
    if (status && typeof status === "object" && emit) this.kids.reconcile(new Set(Object.entries(status).filter(([, v]) => v?.type && v.type !== "idle").map(([id]) => id)));
  }

  /** This session's subagents (and theirs) as the server has them, for their requests. */
  private async loadChildren() {
    const queue = [this.nativeId];
    for (let n = 0; queue.length && n < 200; n++) {
      const id = queue.shift()!;
      const kids = await this.c.req<{ id?: string; permission?: unknown }[]>("GET", `/session/${id}/children`, this.dir).catch(() => []);
      for (const k of Array.isArray(kids) ? kids : [])
        if (typeof k?.id === "string" && !this.children.has(k.id)) {
          this.children.add(k.id);
          queue.push(k.id);
          // One that appeared while Tether wasn't listening gets the same check as one seen live.
          void this.checkChild(k.id, k.permission);
        }
    }
  }

  /**
   * Permission and question requests as the server has them pending, for this session and its
   * subagents: one asked while Tether wasn't listening is asked now; one Tether still shows that's
   * no longer pending (answered in the TUI meanwhile) is closed.
   */
  private async reconcileRequests() {
    if (this.closed) return;
    const [perms, questions] = await Promise.all([
      this.c.req<any[]>("GET", "/permission", this.dir).catch(() => undefined),
      this.c.req<any[]>("GET", "/question", this.dir).catch(() => undefined),
    ]);
    const mine = (r: any) => typeof r?.id === "string" && (r.sessionID === this.nativeId || this.children.has(r.sessionID));
    const pending = new Set<string>();
    // A direct subagent's asks in its own session once it has one, as its live requests do.
    const sinkOf = (sid: string) => this.kids.sinkOf(sid) ?? this.sink;
    for (const p of Array.isArray(perms) ? perms.filter(mine) : []) pending.add(p.id), void this.permission(p, sinkOf(p.sessionID), this.kids.get(p.sessionID)?.stream);
    for (const q of Array.isArray(questions) ? questions.filter(mine) : []) pending.add(q.id), void this.question(q, sinkOf(q.sessionID), this.kids.get(q.sessionID)?.stream);
    // Closed only when both lists came: an unknown one says nothing.
    if (!Array.isArray(perms) || !Array.isArray(questions)) return;
    for (const id of [...this.asks.keys()]) if (!pending.has(id)) this.answeredElsewhere(id);
  }

  private resync(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.resyncing) {
      this.resyncAgain = true;
      return this.resyncing;
    }
    this.resyncing = (async () => {
      do {
        this.resyncAgain = false;
        await this.loadChildren();
        await this.snapshot(true);
        await this.reconcileRequests();
      } while (this.resyncAgain && !this.closed);
    })().finally(() => (this.resyncing = undefined));
    return this.resyncing;
  }

  /**
   * A call the plugin reported (toolGate.ts): to the sink of the session it's in, under its tool
   * part's id. OpenCode may report the part a moment after the plugin asks: waited for, briefly.
   */
  private async toolGate(g: GateRequest) {
    const args = g.args && typeof g.args === "object" ? g.args : {};
    const kind = classifyTool(g.tool, args).kind;
    // A call that changes no files (a read, a search) gets no point: answered at once, no part waited for.
    if (!stepWanted({ name: g.tool, kind })) return;
    const main = g.sessionID === this.nativeId;
    const sink = main ? this.sink : (this.kids.sinkOf(g.sessionID) ?? this.sink);
    const stream = main ? this.stream : this.kids.get(g.sessionID)?.stream;
    let part = stream && g.callID ? stream.toolByCall(g.callID) : undefined;
    for (let i = 0; !part && stream && g.callID && g.phase === "before" && i < PART_WAITS; i++) {
      await Bun.sleep(25);
      part = stream.toolByCall(g.callID);
    }
    // When the plugin asked (before the part wait and the trip here): a point done later than the wait from then is late.
    // callID keys the call among the running ones even when its part never showed (two calls of one tool at once).
    const gate = { ...(part ? { toolId: part.id } : {}), ...(g.callID ? { callId: g.callID } : {}), name: g.tool, kind, input: args, ...(g.phase === "before" && g.at !== undefined ? { startedAt: g.at } : {}) };
    if (g.phase === "before") await sink.beforeTool?.(gate);
    else sink.afterTool?.({ ...gate, ok: !g.error });
  }

  private lost(why: string) {
    if (this.closed) return;
    this.ungate?.();
    this.closed = true;
    this.abortAsks();
    this.unsubscribe?.();
    if (!this.host) dropDaemon(this.c);
    this.onExit?.(why);
  }

  private flush() {
    for (const e of this.stream.drain()) this.sink.event(e);
  }

  private contextOf(m: OcMessage | undefined) {
    const used = usedTokens(m?.tokens);
    const total = contextWindow(m?.providerID, m?.modelID);
    return used && total ? { used, total } : undefined;
  }

  // ---------- events ----------

  private event(e: OcEvent) {
    if (this.closed) return;
    const p = e.properties ?? {};
    const sid: string | undefined = p.sessionID ?? p.info?.sessionID ?? p.part?.sessionID;
    if (e.type === "session.created" && typeof p.info?.id === "string" && (p.info.parentID === this.nativeId || this.children.has(p.info.parentID)) && !this.children.has(p.info.id)) {
      // Its mode is the session's already (plugin/tetherModes.js made it so); its requests ask here.
      if (p.info.parentID === this.nativeId) this.kids.created(p.info.id);
      this.children.add(p.info.id);
      void this.checkChild(p.info.id, p.info.permission);
    }
    if (sid && sid !== this.nativeId) {
      if (this.kids.has(sid)) this.childEvent(sid, e);
      // A subagent's subagent: its requests ask here.
      else if (this.children.has(sid)) {
        if (e.type === "permission.asked") void this.permission(p, this.sink);
        else if (e.type === "question.asked") void this.question(p, this.sink);
        else if (e.type === "permission.replied" || e.type === "question.replied" || e.type === "question.rejected") this.answeredElsewhere(p.requestID);
      }
      return;
    }
    switch (e.type) {
      case "message.updated":
        this.stream.message(p.info);
        if (p.info?.role === "assistant" && p.info.time?.completed) {
          const context = this.contextOf(p.info);
          if (context) this.sink.state({ context });
        }
        break;
      case "message.part.updated":
        if (p.part) this.stream.part(p.part);
        this.flush();
        if (p.part?.tool === "task") this.kids.taskPart(p.part);
        break;
      case "message.part.delta":
        this.stream.delta(p.messageID, p.partID, p.field, p.delta);
        break;
      case "message.removed":
        this.stream.removed(p.messageID);
        break;
      case "message.part.removed":
        this.stream.removed(p.messageID, p.partID);
        break;
      case "session.status":
        this.statusSeen = true;
        if (p.status?.type === "busy" || p.status?.type === "retry") this.running();
        else if (p.status?.type === "idle") this.ended();
        break;
      case "session.idle":
        this.statusSeen = true;
        this.ended();
        break;
      case "session.error":
        if (p.error?.name !== "MessageAbortedError") this.lastError = { message: p.error?.data?.message || p.error?.name || "OpenCode failed", status: p.error?.data?.statusCode };
        break;
      case "session.updated":
        this.noteInfo(p.info);
        break;
      case "permission.asked":
        void this.permission(p, this.sink);
        break;
      case "question.asked":
        void this.question(p, this.sink);
        break;
      case "permission.replied":
      case "question.replied":
      case "question.rejected":
        this.answeredElsewhere(p.requestID);
        break;
    }
    this.flush();
  }

  /** A subagent's event: its transcript and status go to its own sink, its requests ask in its session. */
  private childEvent(sid: string, e: OcEvent) {
    const p = e.properties ?? {};
    const sink = this.kids.sinkOf(sid) ?? this.sink;
    if (e.type === "permission.asked") void this.permission(p, sink, this.kids.get(sid)?.stream);
    else if (e.type === "question.asked") void this.question(p, sink, this.kids.get(sid)?.stream);
    else if (e.type === "permission.replied" || e.type === "question.replied" || e.type === "question.rejected") this.answeredElsewhere(p.requestID);
    else this.kids.event(sid, e);
  }

  /** The model or effort changed elsewhere (the TUI): shown. */
  private noteInfo(info: any) {
    const model = info?.model ? this.shownModel(info.model.providerID, info.model.id) : undefined;
    const variant = info?.model?.variant;
    const patch: Settings = {};
    if (model && model !== this.settings.model && !(this.settings.model === "default" && Date.now() - this.sentAt < 10_000)) patch.model = model;
    if (variant && variant !== "default" && variant !== this.settings.effort) patch.effort = variant;
    if (!Object.keys(patch).length || this.settings.model === "default") return;
    this.settings = { ...this.settings, ...patch };
    this.sink.state(patch);
  }

  private running() {
    this.sawBusy = Date.now();
    if (this.busyNow) return;
    this.busyNow = true;
    // Not sent by Tether: the TUI's turn.
    if (Date.now() - this.sentAt > 30_000) this.foreign = true;
    this.sink.state({ status: "running", error: undefined });
  }

  private ended() {
    if (!this.busyNow) return;
    this.busyNow = false;
    this.foreign = false;
    this.stopping = false;
    this.abortAsks(true);
    this.kids.endAll();
    const err = this.lastError;
    this.lastError = undefined;
    if (err && err.status === 429) this.sink.rateLimited?.({});
    this.sink.state({ status: "idle", ...(err ? { error: `OpenCode: ${err.message}` } : { error: undefined }) });
    if (this.host) this.sink.cost?.(hostCost(this.host.id));
  }

  /** A model as Tether shows it: `<provider>/<model>`, but on a key's host its own provider's models bare (a deployment's name). */
  private shownModel(providerID: string | undefined, modelID: string | undefined) {
    if (this.host && providerID === providerOf(this.host.source)) return modelID;
    return modelKey(providerID, modelID);
  }

  /** A model as OpenCode takes it: a bare one is the host's provider's. */
  private modelRef(model: string | undefined): { providerID: string; modelID: string } | undefined {
    if (!model || model === "default") return undefined;
    const split = splitModel(model);
    if (this.host) return split?.providerID === providerOf(this.host.source) ? split : { providerID: providerOf(this.host.source), modelID: model };
    return split;
  }

  // ---------- requests (SPEC §7) ----------

  /** Closes open asks; `turnEnded`: only those not from a subagent still running in the background (it outlives the turn). */
  private abortAsks(turnEnded = false) {
    for (const [id, a] of [...this.asks]) {
      const from = this.askFrom.get(id);
      if (turnEnded && from && from !== this.nativeId && this.kids.get(from)?.background && this.kids.get(from)?.running) continue;
      a.abort();
      this.asks.delete(id);
    }
  }

  private answeredElsewhere(requestID: string | undefined) {
    const a = requestID ? this.asks.get(requestID) : undefined;
    if (!a) return;
    this.asks.delete(requestID!);
    a.abort(RESOLVED_ELSEWHERE);
  }

  private async decide(id: string, ask: RequestAsk, sink: Sink, from?: string): Promise<Decision | undefined> {
    const abort = new AbortController();
    this.asks.set(id, abort);
    if (from) this.askFrom.set(id, from);
    try {
      const d = await sink.request(ask, abort.signal);
      return abort.signal.aborted ? undefined : d;
    } finally {
      if (this.asks.get(id) === abort) this.asks.delete(id), this.askFrom.delete(id);
    }
  }

  private async permission(p: any, sink: Sink, stream = this.stream) {
    const id: string = p?.id;
    if (!id || this.asks.has(id)) return;
    const reply = (body: { reply: "once" | "always" | "reject"; message?: string }) => this.c.req("POST", `/permission/${id}/reply`, { ...this.dir, body }).catch((e) => console.warn("opencode: permission reply failed:", e?.message ?? e));
    // A side chat changes nothing: refused without asking anyone (its rules deny it already).
    if (this.readOnly) return void reply({ reply: "reject", message: "This is a read-only side chat." });
    if (this.autoApprove(p)) return void reply({ reply: "once" });
    const part = stream.toolOf(p.tool?.messageID, p.tool?.callID);
    const name: string = part?.tool ?? p.permission ?? "tool";
    const input = part?.state?.input && Object.keys(part.state.input).length ? part.state.input : (p.metadata ?? {});
    const tags = classifyTool(name, input);
    const title = Array.isArray(p.patterns) && p.patterns.length ? p.patterns.join(", ") : undefined;
    const ask: RequestAsk = {
      kind: "approval",
      tool: name,
      input,
      toolKind: tags.kind,
      ...(tags.command ? { command: tags.command } : {}),
      ...(tags.path ? { path: tags.path } : {}),
      ...(part ? { toolId: part.id } : {}),
      ...(title ? { title } : {}),
      ...(p.permission && p.permission !== name ? { reason: `OpenCode asks for “${p.permission}”` } : {}),
    };
    const d = await this.decide(id, ask, sink, typeof p?.sessionID === "string" ? p.sessionID : undefined);
    if (!d) return;
    if (d.allow) {
      if (d.mode) await this.setPermissionMode(d.mode).catch(() => {});
      return void reply({ reply: "once" });
    }
    // A plain Deny stops the turn, as declining in OpenCode's own UI does; a reason goes to the model.
    void reply(d.interrupt || !d.reason ? { reply: "reject" } : { reply: "reject", message: d.reason });
  }

  /**
   * Tether's own tools run without asking, as on the other harnesses; so does reading the history a
   * move brought (SPEC §15), which is outside the project (`external_directory`).
   */
  private autoApprove(p: any): boolean {
    if (isTetherTool(p?.permission)) return true;
    if (p?.permission === "external_directory" && Array.isArray(p.patterns) && p.patterns.length) {
      const moved = movedDir(`opencode:${this.nativeId}`);
      return p.patterns.every((x: unknown) => typeof x === "string" && !x.includes("..") && (x === moved || x.startsWith(`${moved}/`)));
    }
    return false;
  }

  private async question(p: any, sink: Sink, stream = this.stream) {
    const id: string = p?.id;
    if (!id || this.asks.has(id)) return;
    const qs: any[] = Array.isArray(p.questions) ? p.questions : [];
    if (this.readOnly) return void this.c.req("POST", `/question/${id}/reject`, this.dir).catch(() => {});
    const questions: RequestQuestion[] = qs.map((q) => ({
      question: String(q?.question ?? ""),
      ...(typeof q?.header === "string" ? { header: q.header } : {}),
      options: (Array.isArray(q?.options) ? q.options : []).map((o: any) => ({ label: String(o?.label ?? ""), ...(typeof o?.description === "string" ? { description: o.description } : {}) })),
      ...(q?.multiple ? { multiSelect: true } : {}),
    }));
    const part = stream.toolOf(p.tool?.messageID, p.tool?.callID);
    const ask: RequestAsk = {
      kind: "question",
      tool: "question",
      question: questions[0]?.question ?? "OpenCode asks",
      options: questions[0]?.options.map((o) => o.label) ?? [],
      questions,
      ...(part ? { toolId: part.id } : {}),
    };
    const d = await this.decide(id, ask, sink, typeof p?.sessionID === "string" ? p.sessionID : undefined);
    if (!d) return;
    if (!d.allow) return void this.c.req("POST", `/question/${id}/reject`, this.dir).catch(() => {});
    const answers = questions.map((q, i) => {
      const a = d.answers?.[i] ?? "";
      return q.multiSelect ? a.split(", ").filter(Boolean) : a ? [a] : [];
    });
    await this.c.req("POST", `/question/${id}/reply`, { ...this.dir, body: { answers } }).catch((e) => console.warn("opencode: question reply failed:", e?.message ?? e));
  }

  // ---------- turns ----------

  turnRunning() {
    return this.busyNow && this.foreign;
  }

  /** What a prompt carries: the agent for the mode, and the model and variant shown. */
  private pins(shown: Settings) {
    const s = { ...this.settings, ...Object.fromEntries(Object.entries(shown).filter(([, v]) => v !== undefined)) } as Settings;
    const model = this.modelRef(s.model);
    return { agent: agentOf(s.permissionMode), ...(model ? { model } : {}), ...(s.effort ? { variant: s.effort } : {}), ...(this.instructions ? { system: this.instructions } : {}), mode: s.permissionMode };
  }

  private parts(text: string, attachments: Attachment[]) {
    const images = nativeImages(attachments);
    const send = [{ type: "text", text }, ...images.map((i) => ({ type: "file", mime: i.mimeType, filename: i.attachment.name, url: `data:${i.mimeType};base64,${i.data}` }))];
    const tether = tetherOrigin(text);
    const shown: Part[] = [{ type: "text", text: tether?.text ?? text }, ...images.map((i) => ({ type: "image" as const, mimeType: i.mimeType, data: i.data }))];
    return { send, shown, origin: tether?.origin };
  }

  async send(text: string, attachments: Attachment[] = [], shown: StartOpts = {}, hooks?: SendHooks) {
    if (this.closed) throw new Error("OpenCode's server isn't connected.");
    if (this.busyNow && this.foreign) throw new Error("OpenCode is working on a turn started elsewhere. Stop it first, or wait for it to finish.");
    const pin = this.pins({ model: shown.model, effort: shown.effort, permissionMode: this.readOnly ? undefined : shown.permissionMode });
    if (!this.readOnly && pin.mode && (pin.mode !== this.settings.permissionMode || (pin.mode !== CONFIG_MODE && this.marked !== pin.mode))) await this.setPermissionMode(pin.mode);
    if (this.host && pin.model) this.assertHostModel(pin.model.modelID, pin.variant);
    const command = this.readOnly ? undefined : parseCommand(text);
    const isCmd = command ? await this.serverCommand(text) : false;
    // /compact (/summarize): the server's summarize, a turn of its own (SPEC §9 Commands).
    const compact = !!command && !isCmd && isCompact(command.name);
    // One of the TUI's own (the core answers these): never prompt text for the model.
    if (command && !isCmd && !compact && isTuiCommand(text)) throw new Error(needsTerminal(command.name));
    const compactWith = compact ? await this.compactModel(pin.model) : undefined;
    if (compact && !compactWith) throw new Error("OpenCode has no model to compact with. Pick a model first.");
    if (hooks?.beforeEnqueue && !hooks.beforeEnqueue()) throw new SendCancelled();
    const messageID = ocId("msg");
    const { send, shown: parts, origin } = this.parts(text, attachments);
    this.stream.prompt(messageID, parts, origin, isCmd || compact);
    this.flush();
    this.sentAt = Date.now();
    this.stopping = false;
    this.busyNow = true;
    this.sink.state({ status: "running", error: undefined });
    const { mode: _m, ...pins } = pin;
    try {
      if (compactWith) {
        // It answers once the summary is written: the turn's events show it meanwhile.
        void this.c.req("POST", `/session/${this.nativeId}/summarize`, { ...this.dir, body: { providerID: compactWith.providerID, modelID: compactWith.modelID }, timeoutMs: 0 }).catch((e) => this.failed(e));
      } else if (isCmd && command) {
        // A command runs as OpenCode's own (its template, its agent); its model as "<provider>/<model>".
        void this.c
          .req("POST", `/session/${this.nativeId}/command`, { ...this.dir, body: { messageID, command: command.name, arguments: command.args, agent: pins.agent, ...(pins.model ? { model: `${pins.model.providerID}/${pins.model.modelID}` } : {}), ...(pins.variant ? { variant: pins.variant } : {}), ...(send.length > 1 ? { parts: send.slice(1) } : {}) }, timeoutMs: 0 })
          .catch((e) => this.failed(e));
      } else {
        await this.c.req("POST", `/session/${this.nativeId}/prompt_async`, { ...this.dir, body: { messageID, parts: send, ...pins } });
      }
    } catch (e: any) {
      this.busyNow = false;
      this.sink.state({ status: "idle" });
      throw new Error(`OpenCode didn't take the message: ${e?.message ?? e}`);
    }
    hooks?.onEnqueued?.();
    this.watchStart(messageID);
  }

  /** The model /compact summarizes with: the one pinned, else the session's last, else OpenCode's default. */
  private async compactModel(pinned?: { providerID: string; modelID: string }): Promise<{ providerID: string; modelID: string } | undefined> {
    if (pinned) return pinned;
    const info = await this.c.req<any>("GET", `/session/${this.nativeId}`, this.dir).catch(() => undefined);
    if (typeof info?.model?.providerID === "string" && typeof info.model.id === "string") return { providerID: info.model.providerID, modelID: info.model.id };
    const def = (await fetchModels(this.c, this.projectPath).catch(() => undefined))?.defaultModel;
    return def ? splitModel(def) : undefined;
  }

  /**
   * /undo and /redo (SPEC §9 Commands), as OpenCode's TUI does them: undo reverts to before the last
   * prompt not yet undone (its files, through OpenCode's snapshots, and the conversation after it);
   * redo moves that point forward a prompt, and past the last one takes the revert back. The
   * messages undone stay until the next prompt, which drops them for good.
   */
  async command(name: "undo" | "redo"): Promise<string> {
    if (this.busyNow) throw new Error("OpenCode is working. Wait for the turn to end.");
    const sid = this.nativeId;
    const info = await this.c.req<any>("GET", `/session/${sid}`, this.dir);
    const list = await this.c.req<{ info: { id: string; role: string }; parts?: OcPart[] }[]>("GET", `/session/${sid}/message`, this.dir);
    // Your prompts, not a compaction's own marker.
    const prompts = (Array.isArray(list) ? list : []).filter((m) => m?.info?.role === "user" && typeof m.info.id === "string" && !(m.parts ?? []).some((p) => p?.type === "compaction"));
    const at: string | undefined = info?.revert?.messageID;
    const quote = (m: (typeof prompts)[number]) => {
      const t = (m.parts ?? []).flatMap((p) => (p?.type === "text" && !(p as any).synthetic && typeof (p as any).text === "string" ? [(p as any).text as string] : [])).join(" ").replace(/\s+/g, " ").trim();
      return t ? `“${t.length > 60 ? `${t.slice(0, 59).trimEnd()}…` : t}”` : "that message";
    };
    if (name === "undo") {
      const m = prompts.findLast((x) => !at || x.info.id < at);
      if (!m) return "Nothing to undo.";
      await this.c.req("POST", `/session/${sid}/revert`, { ...this.dir, body: { messageID: m.info.id } });
      return `Undid back to before ${quote(m)}: its file changes and the conversation from there. /redo brings them back; your next message makes it final.`;
    }
    if (!at) return "Nothing to redo.";
    const next = prompts.find((x) => x.info.id > at);
    if (!next) {
      await this.c.req("POST", `/session/${sid}/unrevert`, this.dir);
      return "Redid everything that was undone.";
    }
    await this.c.req("POST", `/session/${sid}/revert`, { ...this.dir, body: { messageID: next.info.id } });
    return `Redid up to before ${quote(next)}. /redo again for the rest.`;
  }

  /** A key's host offers only its provider's models: another is refused before anything goes out. */
  private assertHostModel(model: string, variant?: string) {
    if (!this.confirmedModels) return;
    const info = this.confirmedModels[model];
    if (!info || info.status === "deprecated") throw new Error(`${model} isn't one of ${sourceBilling(this.host!.source).label}'s models in OpenCode. Pick another model. Nothing was sent.`);
    if (variant && variant !== "default" && this.host?.source === "azure" && info.variants && !Object.hasOwn(info.variants, variant)) {
      throw new Error(`${model} doesn't offer ${variant} effort in OpenCode. Pick an available effort or the default. Nothing was sent.`);
    }
  }

  /**
   * OpenCode takes a prompt (204) before it checks it: one it can't run (a model it doesn't have)
   * is only logged, and the session never gets busy. Checked a while after: no busy and no message
   * of ours in the store means it never started.
   */
  private watchStart(messageID: string) {
    const sent = this.sentAt;
    setTimeout(async () => {
      if (this.closed || !this.busyNow || this.sawBusy >= sent || this.sentAt !== sent) return;
      const list = await this.c.req<{ info: { id: string } }[]>("GET", `/session/${this.nativeId}/message`, { ...this.dir, query: { limit: "5" }, timeoutMs: 2000 }).catch(() => undefined);
      if (!list || this.closed || !this.busyNow || this.sentAt !== sent || this.sawBusy >= sent || list.some((m) => m.info?.id === messageID)) return;
      this.lastError = { message: "it didn't start the turn (check the model, its provider, and any attachments)" };
      this.ended();
    }, 8000).unref?.();
  }

  private failed(e: any) {
    if (this.closed || e?.name === "TimeoutError") return;
    this.lastError = { message: e?.message ?? String(e) };
    this.ended();
  }

  async steer(text: string, attachments: Attachment[] = []) {
    if (this.closed) throw new Error("OpenCode's server isn't connected.");
    const pin = this.pins({});
    const messageID = ocId("msg");
    const { send, shown, origin } = this.parts(text, attachments);
    this.stream.prompt(messageID, shown, origin);
    this.flush();
    // Tether's own: a turn it starts (one that just ended) isn't another client's.
    this.sentAt = Date.now();
    const { mode: _m, ...pins } = pin;
    await this.c.req("POST", `/session/${this.nativeId}/prompt_async`, { ...this.dir, body: { messageID, parts: send, ...pins } });
  }

  async interrupt() {
    this.stopping = true;
    this.abortAsks();
    await this.c.req("POST", `/session/${this.nativeId}/abort`, this.dir).catch(() => {});
    // Nothing was running (an idle we missed): Tether shows idle anyway.
    setTimeout(() => {
      if (this.stopping && this.busyNow) void this.resync();
    }, 3000).unref?.();
  }

  async setModel(model: string) {
    if (model !== "default" && !this.host && !splitModel(model)) throw new Error("An OpenCode model is <provider>/<model>.");
    this.settings.model = model;
    this.sink.state({ model });
  }

  async setEffort(effort: string) {
    this.settings.effort = effort || undefined;
    this.sink.state({ effort: effort || undefined });
  }

  async setPermissionMode(mode: string) {
    if (this.readOnly) throw new Error("A side chat stays read-only.");
    if (mode === CONFIG_MODE) {
      if (this.marked) throw new Error("Once Tether has set this session's permissions, OpenCode's own config can't take over again. Pick one of Tether's modes.");
    } else if (this.marked !== mode) {
      // Appended only when the session's rules don't already end in this mode.
      await this.patchRules(modeRules(mode), mode);
      // Its subagents too (a running one would keep the old mode), with what a child is denied.
      // One that can't take it is stopped rather than left in the old mode.
      for (const id of this.children)
        await this.patchRules(childRules(modeRules(mode)), mode, id).catch(async (e) => {
          console.warn("opencode: a subagent's mode didn't change:", e?.message ?? e);
          await this.c.req("POST", `/session/${id}/abort`, this.dir).catch(() => {});
        });
    }
    if (mode === this.settings.permissionMode) return;
    this.settings.permissionMode = mode;
    this.sink.state({ permissionMode: mode });
  }

  async commands() {
    const list = await listCommands(this.c, this.projectPath);
    this.listed = new Map(list.map((c) => [c.name, c]));
    return list;
  }

  /** The server's last list has this name: its own command, never "needs the terminal" (Commands.route). */
  lists(name: string) {
    return this.listed.get(name);
  }

  /** A command typed while a turn runs waits for it: the server's, or one of the TUI's (which then goes as text). */
  async isCommand(text: string) {
    return isTuiCommand(text) || this.serverCommand(text);
  }

  /** One of the server's commands, which runs through POST /session/:id/command. */
  async serverCommand(text: string) {
    const c = parseCommand(text);
    if (!c) return false;
    return (await this.commands().catch(() => [])).some((x) => x.name === c.name);
  }

  /** Subagents still running after the main turn (they keep the session open). */
  busy() {
    return this.kids.running().length > 0;
  }

  /** A key's host's server (its model list); undefined on the person's own config. */
  get hostClient() {
    return this.host ? this.c : undefined;
  }
  get hostProviderId() {
    return this.host ? providerOf(this.host.source) : undefined;
  }

  /** A key's host, idle: stopped (its sessions start it again with their next message). */
  async retire() {
    if (this.host && !this.busyNow && !this.busy()) await retireHost(this.host.id, this.projectPath).catch(() => {});
  }

  async stopSubagent(nativeId: string) {
    if (!this.kids.has(nativeId)) throw new Error("That subagent isn't this session's.");
    await this.c.req("POST", `/session/${nativeId}/abort`, this.dir);
  }

  /** A message into a running subagent's turn, as the person (it joins at its next step). */
  async steerSubagent(nativeId: string, text: string, attachments: Attachment[] = []) {
    const k = this.kids.get(nativeId);
    if (!k?.running) throw new Error("This subagent has finished. Message the main session instead.");
    const messageID = ocId("msg");
    const { send, shown, origin } = this.parts(text, attachments);
    k.stream.prompt(messageID, shown, origin);
    for (const e of k.stream.drain()) k.sink?.event(e);
    await this.c.req("POST", `/session/${nativeId}/prompt_async`, { ...this.dir, body: { messageID, parts: send } });
  }

  async close() {
    this.closed = true;
    this.ungate?.();
    this.abortAsks();
    this.unsubscribe?.();
  }
}
