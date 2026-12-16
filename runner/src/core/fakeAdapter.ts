// A fake harness for core tests: stored sessions are in memory, and its driver replays a scripted
// stream of sink calls on each send, so sync, paging and subagent tests are deterministic.

import type { Attachment } from "../../../shared/attachments";
import type { HarnessCapabilities, HarnessId, ModelList, Msg, ProjectInfo, SessionSummary } from "../../../shared/transcript";
import { SendCancelled, type Adapter, type AdapterBilling, type Decision, type Driver, type PlanIdentity, type SendHooks, type Sink, type StartOpts, type TerminalLaunch, type TerminalOpts } from "./adapter";
import { createHash } from "node:crypto";

/** One step of a scripted turn: called with the session's sink. */
export type Step = (sink: Sink, d: FakeDriver) => void | Promise<void>;

export const FAKE_CAPS: HarnessCapabilities = { canSteer: false, terminal: "handoff", terminalHooks: true, subagents: { view: true, stop: true, steer: false } };

export class FakeDriver implements Driver {
  sent: string[] = [];
  closed = false;
  interrupted = 0;
  stopped: string[] = [];
  settings: Record<string, string> = {};
  isBusy = false;
  onExit?: (error?: string) => void;
  /** subagent sinks by native id */
  children = new Map<string, Sink>();
  lastDecision?: Decision;
  decisions: Decision[] = [];
  accountIdentity?: PlanIdentity;
  beforeSend?: (text: string, d: FakeDriver) => void | Promise<void>;
  sendError?: Error;
  readyGate?: Promise<void>;
  closeGate?: Promise<void>;

  constructor(
    readonly nativeId: string,
    readonly sink: Sink,
    readonly opts: StartOpts,
    private script: (text: string) => Step[],
  ) {}

  async ready() {
    await this.readyGate;
  }

  async send(text: string, _attachments?: Attachment[], _shown?: StartOpts, hooks?: SendHooks) {
    await this.beforeSend?.(text, this);
    if (this.sendError) throw this.sendError;
    if (hooks?.beforeEnqueue && !hooks.beforeEnqueue()) throw new SendCancelled();
    if (this.closed) throw new Error("Fake driver closed.");
    this.sent.push(text);
    const id = `u${this.sent.length}`;
    this.sink.event({ type: "msg", msg: { id, role: "user", ts: 1, parts: [{ type: "text", text }] } });
    this.sink.state({ status: "running" });
    hooks?.onEnqueued?.();
    for (const step of this.script(text)) await step(this.sink, this);
  }
  steered: string[] = [];
  /** subagent steers: [native id, text] */
  steeredSubagents: [string, string][] = [];
  async steer(text: string) {
    this.steered.push(text);
  }
  async steerSubagent(nativeId: string, text: string) {
    this.steeredSubagents.push([nativeId, text]);
  }
  async interrupt() {
    this.interrupted++;
    this.sink.state({ status: "idle" });
  }
  /** a setting reaching the harness; a persistent fake harness confirms it by reporting it (tests replace this) */
  onSetting?: (key: "model" | "effort" | "permissionMode", value: string) => void | Promise<void>;
  private async set(key: "model" | "effort" | "permissionMode", value: string) {
    this.settings[key] = value;
    await this.onSetting?.(key, value);
  }
  async setModel(m: string) {
    await this.set("model", m);
  }
  async setEffort(e: string) {
    await this.set("effort", e);
  }
  async setPermissionMode(m: string) {
    await this.set("permissionMode", m);
  }
  async stopSubagent(id: string) {
    this.stopped.push(id);
    this.children.get(id)?.ended?.();
  }
  backgrounded: string[] = [];
  async backgroundSubagent(toolId: string) {
    this.backgrounded.push(toolId);
  }
  /** the main agent is free, background work runs on */
  freeBeside = false;
  onlyBackground() {
    return this.freeBeside;
  }
  /** a turn another client started is running (found on joining) */
  runningElsewhere = false;
  turnRunning() {
    return this.runningElsewhere;
  }
  busy() {
    return this.isBusy;
  }
  async close() {
    await this.closeGate;
    this.closed = true;
  }
}

// ---------- script steps ----------

export const say = (id: string, text: string): Step => (s) => s.event({ type: "msg", msg: { id, role: "assistant", ts: 2, parts: [{ type: "text", text }] } });
export const stream = (id: string, chunks: string[]): Step => (s) => {
  s.event({ type: "msg", msg: { id, role: "assistant", ts: 2, parts: [{ type: "text", text: "" }], streaming: true } });
  for (const c of chunks) s.event({ type: "delta", msgId: id, part: 0, text: c });
  s.event({ type: "msg", msg: { ...s.message(id)!, streaming: false } });
};
export const toolCall = (msgId: string, toolId: string, name = "Bash", input: unknown = { command: "ls" }): Step => (s) =>
  s.event({ type: "msg", msg: { id: msgId, role: "assistant", ts: 3, parts: [{ type: "tool", id: toolId, name, kind: name === "Agent" ? "task" : "shell", input, status: "running" }] } });
export const toolDone = (msgId: string, toolId: string, output: string): Step => (s) => s.event({ type: "tool", msgId, toolId, patch: { status: "done", output } });
export const idle: Step = (s) => s.state({ status: "idle" });
/** Asks for approval and waits; `signal` lets a test stop waiting, as a harness does. */
export const ask = (tool: string, input: unknown, signal?: AbortSignal): Step => async (s, d) => {
  d.lastDecision = await s.request({ kind: "approval", tool, input }, signal);
  d.decisions.push(d.lastDecision);
};
export const askQuestion = (question: string, options: string[]): Step => async (s, d) => {
  d.lastDecision = await s.request({ kind: "question", tool: "AskUserQuestion", input: { question }, question, options, questions: [{ question, options: options.map((label) => ({ label })) }] });
  d.decisions.push(d.lastDecision);
};
export const subagent = (nativeId: string, parentToolId: string, steps: Step[] = []): Step => async (s, d) => {
  const c = s.subagent({ nativeId, parentToolId, title: "Count lines", agentType: "general-purpose", prompt: "Count the lines" });
  d.children.set(nativeId, c);
  for (const step of steps) await step(c, d);
};
export const subagentEnds = (nativeId: string): Step => (_s, d) => d.children.get(nativeId)?.ended?.();

// ---------- the adapter ----------

export class FakeAdapter implements Adapter {
  id: HarnessId;
  capabilities = FAKE_CAPS;
  listCommands?: Adapter["listCommands"];
  terminalCommands?: Adapter["terminalCommands"];
  commandRoute?: Adapter["commandRoute"];
  loggedIn = true;
  billing: AdapterBilling = {
    keys: ["anthropic"],
    label: (source) => (source === "anthropic" ? { kind: "apiKey", label: "Anthropic API key" } : { kind: "plan", label: "Claude plan" }),
    loggedIn: async () => this.loggedIn,
  };
  stored = new Map<string, { summary: SessionSummary; msgs: Msg[] }>();
  storeRevision(nativeId: string) {
    const stored = this.stored.get(nativeId);
    return stored ? createHash("sha256").update(JSON.stringify(stored.msgs)).digest("hex") : undefined;
  }
  watchers = new Map<string, (msgs: Msg[]) => void>();
  drivers: FakeDriver[] = [];
  backgroundRuns?: (nativeId: string) => Promise<boolean>;
  /** what each send does; default: a short reply, then idle */
  script: (text: string) => Step[] = (text) => [say(`a-${text}`, `echo ${text}`), idle];
  startError?: string;
  /** starts wait for this (a slow harness start) */
  startGate?: Promise<void>;
  private next = 0;

  constructor(id: HarnessId = "claude") {
    this.id = id;
  }

  addStored(nativeId: string, msgs: Msg[], over: Partial<SessionSummary> = {}) {
    const summary: SessionSummary = { id: `${this.id}:${nativeId}`, harness: this.id, nativeId, projectPath: "/p", title: `Session ${nativeId}`, mode: "stored", status: "idle", updatedAt: Date.now(), ...over };
    this.stored.set(nativeId, { summary, msgs });
    return summary;
  }

  /** The store changed (someone used the session in a terminal). */
  write(nativeId: string, msgs: Msg[]) {
    this.stored.get(nativeId)!.msgs = msgs;
    this.watchers.get(nativeId)?.(msgs);
  }

  async available() {
    return true;
  }
  async listProjects(): Promise<ProjectInfo[]> {
    return [{ path: "/p", name: "p", harnesses: [this.id], updatedAt: 1, sessions: this.stored.size }];
  }
  async listSessions(o: { projectPath?: string; since?: number } = {}) {
    return [...this.stored.values()].map((x) => x.summary).filter((s) => (!o.projectPath || s.projectPath === o.projectPath) && (!o.since || s.updatedAt >= o.since));
  }
  async sessionInfo(nativeId: string) {
    return this.stored.get(nativeId)?.summary;
  }
  async listSubagents(nativeId: string) {
    return [...this.stored.values()].map((x) => x.summary).filter((s) => s.parentSessionId === `${this.id}:${nativeId}`);
  }
  async readHistory(nativeId: string) {
    return structuredClone(this.stored.get(nativeId)?.msgs ?? []);
  }
  watchHistory(nativeId: string, _p: string, onChange: (msgs: Msg[]) => void) {
    this.watchers.set(nativeId, onChange);
    return () => this.watchers.delete(nativeId);
  }
  unset?: Adapter["unset"];
  /** a session's own settings (a harness that keeps them per session) */
  sessionDefaults?: StartOpts;
  defaultsAsked: { projectPath: string; nativeId?: string }[] = [];
  async defaults(projectPath: string, nativeId?: string): Promise<StartOpts> {
    this.defaultsAsked.push({ projectPath, nativeId });
    return nativeId && this.sessionDefaults ? this.sessionDefaults : { model: "default" };
  }
  /** which ids `resume` was asked for (the rest started new) */
  resumed: string[] = [];
  neverStarted?: (nativeId: string, projectPath: string) => Promise<boolean>;
  storedContext?: Adapter["storedContext"];
  planUsage?: Adapter["planUsage"];
  planUsageFor?: Adapter["planUsageFor"];
  storedPlans?: Adapter["storedPlans"];
  storedBilling?: Adapter["storedBilling"];
  onStart?: (opts: StartOpts, sink: Sink, resume: boolean, nativeId: string) => void | Promise<void>;
  onDriver?: (d: FakeDriver) => void;
  async start(_p: string, nativeId: string, opts: StartOpts, sink: Sink) {
    await this.startGate;
    await this.onStart?.(opts, sink, false, nativeId);
    return this.make(nativeId, opts, sink);
  }
  async resume(nativeId: string, _p: string, opts: StartOpts, sink: Sink) {
    await this.startGate;
    await this.onStart?.(opts, sink, true, nativeId);
    this.resumed.push(nativeId);
    return this.make(nativeId, opts, sink);
  }
  private make(nativeId: string, opts: StartOpts, sink: Sink) {
    if (this.startError) throw new Error(this.startError);
    const d = new FakeDriver(nativeId, sink, opts, (t) => this.script(t));
    this.drivers.push(d);
    this.onDriver?.(d);
    // A harness that keeps settings itself applies what it was given at the start and reports it.
    if (this.capabilities.persistent && Object.keys(opts).length) sink.state({ ...opts });
    if (this.capabilities.persistent) d.onSetting = (k, v) => sink.state({ [k]: v });
    return d;
  }
  async listModels(): Promise<ModelList> {
    return { models: [{ id: "default", label: "Default" }], efforts: [], permissionModes: [] };
  }
  /** what newId was asked for (a harness that makes its own ids gets the folder and settings) */
  newIds: { projectPath?: string; opts?: StartOpts }[] = [];
  /** newId answers asynchronously (a harness that makes the session to learn its id) */
  asyncIds = false;
  newId(projectPath?: string, opts?: StartOpts): string | Promise<string> {
    this.newIds.push({ projectPath, opts });
    const id = `new-${++this.next}`;
    return this.asyncIds ? Bun.sleep(1).then(() => id) : id;
  }
  renew?: Adapter["renew"];
  noStore?: Adapter["noStore"];
  idTaken?: Adapter["idTaken"];
  interruptDetached?: Adapter["interruptDetached"];
  move?: Adapter["move"];
  terminalCommand(_nativeId: string, _projectPath: string, _opts: TerminalOpts): TerminalLaunch {
    return { argv: ["true"] };
  }
}
