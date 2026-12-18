// The Agent SDK's message stream as transcript events (SPEC §5, §6a). Pure apart from the sinks it
// reports to, so recorded streams replay through it in tests (fixtures/*.jsonl).
//
//  - stream_event frames build the main thread's assistant message as it streams; the `assistant`
//    frame after each content block is the final version of that block (one block per frame).
//  - Frames with parent_tool_use_id are a subagent's: they go to that subagent's own sink (a child
//    session), whole messages at a time (subagents don't stream partials).
//  - task_* frames open and close subagents; background_tasks_changed says what still runs.
//  - session_state_changed is the turn's status (CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1): it goes
//    idle only after background subagents finish, unlike `result`.
//
// Message ids match history.ts: assistant messages are their API message id, user ones their uuid.

import type { BillingSource } from "../../../../shared/credentials";
import type { ContextUse, Msg, PlanUsage } from "../../../../shared/transcript";
import { nextCronFire, type Watcher } from "../../../../shared/watchers";
import type { PlanIdentity, Sink } from "../../core/adapter";
import { contextOf, contextUsed, keepPlan, noteWindows, planOf } from "./context";
import { assistantPart, blockText, goalMet, messageId, commandOutput, mergePart, notice, toolResults, userMessage } from "./content";

/** The limit messages Claude Code writes itself ("You've hit your session limit · resets 8:40am (UTC)"). */
const PLAN_LIMIT_TEXT = /^You['’]ve (?:hit|reached) your\b.*\blimit\b/;
/** A subagent's failure that was the plan limit: "Agent terminated early due to an API error: You've hit your 5-hour limit". */
const SUBAGENT_LIMIT_TEXT = /\bYou['’]ve (?:hit|reached) your\b.*\blimit\b/;

/** What the stream needs from the driver around it. */
export interface StreamHost {
  /** the session's native id (subagents are `<this>/<agent id>`) */
  nativeId: string;
  /** the context as Claude Code's own count has it, between messages (after a compaction, a /clear) */
  contextNow?(): Promise<ContextUse | undefined>;
  /** On a key: the account's plan limits aren't this process's to report. */
  keyed?(): boolean;
  extraAccount?(): boolean;
  /** The billing source ("subscription" or "account:<uuid>") this process runs on. */
  planSource?(): BillingSource;
  /** Confirmed identity of the subscription account this process started under (R5'/G4). */
  planIdentity?(): PlanIdentity | undefined;
  /** Override plan persistence (O4: held in driver while provisional until commit). */
  persistPlan?(plan: PlanUsage, source: BillingSource, identity?: PlanIdentity): void;
  /** Override context window persistence (O4: held in driver while provisional until commit). */
  persistWindows?(modelUsage: unknown, sessionId: string, model: string | undefined): void;
  /** A key-backed failure stops the process, without emitting the provider's raw error text. */
  failed?(): string | undefined;
  /** How the last /goal evaluation went, from the store (the stream doesn't say). */
  goalStatus?(sessionId: string): Promise<{ uuid: string; met: boolean; reason: string } | undefined>;
  /** Only an explicit Stop can make a key-backed execution error an intentional interruption. */
  interrupted?(): boolean;
}

interface Thread {
  sink: Sink;
  /** API message id -> how many final blocks have arrived for it */
  finals: Map<string, number>;
  /** tool call id -> the message holding it */
  tools: Map<string, string>;
}

/** Task types that are subagents (others are background shells, monitors, workflows). */
const AGENT_TASKS = new Set(["local_agent", "remote_agent"]);

/** A background task as background_tasks_changed lists it. */
interface Listed {
  type: string;
  description: string;
  parent?: string;
  ambient?: boolean;
}

/** A session cron as a Stop hook reports it (CronCreate, ScheduleWakeup, /loop). */
export interface SessionCron {
  id?: string;
  schedule?: string;
  recurring?: boolean;
  prompt?: string;
}

export class ClaudeStream {
  private main: Thread;
  /** subagent threads, by task id (= agent id) */
  private agents = new Map<string, Thread>();
  /** subagent task id by the tool call that started it */
  private agentByTool = new Map<string, string>();
  /** the name each subagent was started with (Agent's `name` input), by task id */
  private agentNames = new Map<string, string>();
  /** running tasks (subagents, shells, …) */
  readonly running = new Set<string>();
  /** tasks background_tasks_changed has listed: only those can end by dropping off its list */
  readonly background = new Set<string>();
  /** the live background tasks, as background_tasks_changed last listed them (what watching reports) */
  private listed = new Map<string, Listed>();
  /** background tasks a Monitor call started (they list as shells) */
  private monitors = new Set<string>();
  /** subagent titles by task id, to say who started a watcher */
  private agentTitles = new Map<string, string>();
  /** the session's crons (scheduled wakeups), as the last Stop hook reported them */
  private crons: Watcher[] = [];
  /** the watching state last reported (JSON) */
  private lastWatching = "[]";
  /** subagents that ended, by task id: frames still arriving (a stop's interrupt, a last tool result) land here, never reopening them */
  private endedAgents = new Map<string, Thread>();
  /**
   * Background subagents that failed with no reason yet, by task id: the notification after may say
   * it was the plan limit. Kept past the turn's end (the notification can come after it); a few.
   */
  private failedBackground = new Map<string, Sink>();
  /** the main agent is on a turn: session_state_changed also stays running for background tasks */
  mainTurn = false;
  /** onlyBackground, as last reported */
  private wasFree = false;
  /** the message streaming on the main thread */
  private current?: string;
  /** session_state_changed frames arrive: they, not `result`, end turns */
  private stateEvents = false;
  /** the last API error seen in this turn (an assistant frame's `error`) */
  private lastError?: string;
  /** a rate_limit_event rejected a request of this turn */
  private rejected?: { resetsAt?: number };
  /** the main thread's API error this turn: the assistant frame's `error` code and its text */
  private apiError?: { code: string; text: string };
  /** the main thread's last real message: its model and the context it had */
  private last?: { model: string; used: number };
  /** the session the last frames are about (/clear moves on to a new one) */
  private sessionId: string;
  /** the context changed with no message to say so yet (a compaction, a /clear) */
  private contextStale = false;
  /** a /goal was set and hasn't been seen met */
  private goalOpen = false;
  /** skills and terminal-only commands, as the last init message listed them */
  skills: ReadonlySet<string> = new Set();
  terminalCommands: ReadonlySet<string> = new Set();

  constructor(
    sink: Sink,
    private host: StreamHost,
  ) {
    this.main = { sink, finals: new Map(), tools: new Map() };
    this.sessionId = host.nativeId;
  }

  handle(m: any) {
    this.dispatch(m);
    this.freeChanged();
    this.watchChanged();
  }

  /**
   * What the session left running to wake it later (shared/watchers.ts): background shells,
   * monitors, workflows and other tasks still listed (subagents aside: they count on their own), and
   * its scheduled wakeups.
   */
  watching(): Watcher[] {
    const out: Watcher[] = [];
    for (const [id, t] of this.listed) {
      if (t.ambient || AGENT_TASKS.has(t.type)) continue;
      const kind: Watcher["kind"] = this.monitors.has(id) || t.type.startsWith("monitor") ? "monitor" : t.type === "local_bash" ? "shell" : t.type === "local_workflow" ? "workflow" : "task";
      const by = t.parent ? (this.agentTitles.get(t.parent) ?? this.listed.get(t.parent)?.description) : undefined;
      out.push({ kind, label: t.description, ...(by ? { by } : {}) });
    }
    return [...out, ...this.crons];
  }

  /** Whether a scheduled wakeup is pending: the process must stay up for it to fire. */
  hasWakeups() {
    return this.crons.length > 0;
  }

  /** A Stop hook's session_crons: the scheduled wakeups now (replacing what was known). */
  setCrons(list: SessionCron[] | undefined, now = Date.now()) {
    if (!Array.isArray(list)) return;
    this.crons = list.map((c) => {
      const at = typeof c.schedule === "string" ? nextCronFire(c.schedule, now) : undefined;
      const prompt = typeof c.prompt === "string" ? c.prompt.trim() : "";
      const label = !prompt ? "Scheduled wakeup" : prompt.startsWith("<<autonomous-loop") ? "Autonomous loop" : prompt;
      return { kind: "wakeup" as const, label, ...(at !== undefined ? { at } : {}), ...(c.recurring ? { recurring: true } : {}) };
    });
    this.watchChanged();
  }

  private watchChanged() {
    const list = this.watching();
    const json = JSON.stringify(list);
    if (json === this.lastWatching) return;
    this.lastWatching = json;
    this.main.sink.state({ watching: list.length ? list : undefined });
  }

  /** The main agent starts a turn: a message went to it. */
  mainStarts() {
    this.mainTurn = true;
    this.rejected = this.apiError = undefined;
    this.freeChanged();
  }

  private freeChanged() {
    const now = this.onlyBackground();
    if (now === this.wasFree) return;
    this.wasFree = now;
    this.main.sink.mainChanged?.();
  }

  private dispatch(m: any) {
    if (!m || typeof m !== "object") return;
    const parent: string | null = m.parent_tool_use_id ?? null;
    if (parent && (m.type === "assistant" || m.type === "user")) return this.subagentFrame(m, parent);
    switch (m.type) {
      case "stream_event":
        if (!parent) {
          this.mainTurn = true;
          this.streamEvent(m.event);
        }
        return;
      case "assistant":
        this.mainTurn = true;
        return this.assistant(this.main, m);
      case "user":
        return this.user(this.main, m);
      case "system":
        return this.system(m);
      case "result":
        return this.result(m);
      case "conversation_reset":
        this.contextChanged();
        if (m.trigger === "clear") this.main.sink.event({ type: "msg", msg: notice(m.uuid ?? `n-clear-${Date.now()}`, Date.now(), "Context cleared.") });
        return;
      case "rate_limit_event": {
        const info = m.rate_limit_info;
        if (info?.status === "rejected") this.rejected = typeof info.resetsAt === "number" ? { resetsAt: info.resetsAt * 1000 } : {};
        else if (info?.status) this.rejected = undefined;
        const plan = planOf(info);
        if (plan && !this.host.keyed?.()) {
          const source = this.host.planSource?.() ?? "subscription";
          const identity = this.host.planIdentity?.();
          if (this.host.persistPlan) this.host.persistPlan(plan, source, identity);
          else if (identity) keepPlan(plan, source, identity);
          else if (!this.host.extraAccount?.()) keepPlan(plan);
          this.main.sink.plan?.(plan, identity);
        }
        return;
      }
    }
  }

  private contextChanged() {
    this.last = undefined;
    this.contextStale = true;
  }

  /** What a main-thread message says of the context: the input it was sent with. */
  private contextFrom(msg: any) {
    const used = contextUsed(msg?.usage);
    if (!used || !msg.model || String(msg.model).startsWith("<")) return;
    this.contextStale = false;
    this.last = { model: msg.model, used };
    this.main.sink.state({ context: contextOf(used, msg.model, this.sessionId) });
  }

  // ---------------- main thread ----------------

  private streamEvent(e: any) {
    const sink = this.main.sink;
    switch (e?.type) {
      case "message_start": {
        const id = messageId(e.message?.id, "");
        if (!id) return;
        this.current = id;
        this.main.finals.set(id, 0);
        this.contextFrom(e.message);
        const had = sink.message(id);
        sink.event({ type: "msg", msg: { id, role: "assistant", parts: had?.parts ?? [], ts: had?.ts ?? Date.now(), streaming: true, ...(e.message.model ? { model: e.message.model } : {}) } });
        return;
      }
      case "content_block_start": {
        const msg = this.current ? sink.message(this.current) : undefined;
        if (!msg) return;
        const parts = [...msg.parts];
        const p = assistantPart(e.content_block);
        parts[e.index] = p.type === "tool" ? { ...p, input: {} } : p;
        if (p.type === "tool") this.main.tools.set(p.id, msg.id);
        sink.event({ type: "msg", msg: { ...msg, parts: fill(parts) } });
        return;
      }
      case "content_block_delta": {
        if (!this.current) return;
        const d = e.delta;
        if (d?.type === "text_delta" && d.text) sink.event({ type: "delta", msgId: this.current, part: e.index, text: d.text });
        else if (d?.type === "thinking_delta" && d.thinking) sink.event({ type: "delta", msgId: this.current, part: e.index, text: d.thinking });
        return;
      }
      case "message_stop": {
        const msg = this.current ? sink.message(this.current) : undefined;
        if (msg?.streaming) sink.event({ type: "msg", msg: { ...msg, streaming: false } });
        return;
      }
    }
  }

  /** A final content block (main thread or a subagent's): merged at the next index of its message. */
  private assistant(t: Thread, m: any) {
    const msg = m.message;
    if (!Array.isArray(msg?.content)) return;
    // A slash command's output (/context, /cost…): Claude Code stores it as a local_command entry
    // with this frame's uuid, shown as a notice (history.ts).
    if (msg.model === "<synthetic>" && !m.error && m.uuid) {
      const text = commandOutput(blockText(msg.content));
      if (text) t.sink.event({ type: "msg", msg: notice(m.uuid, Date.now(), text) });
      if (t === this.main && text.startsWith("Goal set:")) this.goalOpen = true;
      if (t === this.main && /^(No goal set|Goal cleared)/.test(text)) this.goalOpen = false;
      return;
    }
    if (t === this.main) this.contextFrom(msg);
    const id = messageId(msg.id, m.uuid);
    if (m.error && t === this.main) this.apiError = { code: String(m.error), text: blockText(msg.content) };
    if (m.error) {
      const safe = this.host.failed?.();
      if (safe) {
        this.lastError = safe;
        return t.sink.event({ type: "msg", msg: notice(`n-${m.uuid ?? Date.now()}`, Date.now(), safe, "error") });
      }
      this.lastError = blockText(msg.content) || String(m.error);
    }
    const have = t.sink.message(id);
    const parts = [...(have?.parts ?? [])];
    let n = t.finals.get(id) ?? 0;
    for (const b of msg.content) {
      const p = assistantPart(b);
      parts[n] = mergePart(parts[n], p);
      if (p.type === "tool") t.tools.set(p.id, id);
      n++;
    }
    t.finals.set(id, n);
    const base: Msg = have ?? { id, role: "assistant", parts: [], ts: Date.now() };
    const model = msg.model && !String(msg.model).startsWith("<") ? msg.model : base.model;
    t.sink.event({ type: "msg", msg: { ...base, parts: fill(parts), ...(model ? { model } : {}), ...(m.error ? { error: this.lastError } : {}) } });
  }

  /** Tool results, and turns Claude Code injects (interrupts, task notifications). */
  private user(t: Thread, m: any) {
    if (m.isReplay) return;
    const content = m.message?.content;
    for (const r of toolResults(content)) {
      const msgId = t.tools.get(r.toolId);
      if (msgId) t.sink.event({ type: "tool", msgId, toolId: r.toolId, patch: { status: r.status, output: r.output } });
    }
    // Our own prompts are added when sent; anything else with text is something Claude Code says.
    if (!m.uuid || toolResults(content).length) return;
    const u = userMessage(content, m.uuid, Date.now(), { isMeta: m.isSynthetic, origin: m.origin });
    if (u && (u.role === "notice" || u.origin)) t.sink.event({ type: "msg", msg: u });
  }

  private system(m: any) {
    const sink = this.main.sink;
    switch (m.subtype) {
      case "init":
        if (m.session_id) {
          this.sessionId = m.session_id;
          sink.nativeId?.(m.session_id);
        }
        sink.state({ ...(m.model ? { modelResolved: m.model } : {}), ...(m.permissionMode ? { permissionMode: m.permissionMode } : {}) });
        if (Array.isArray(m.skills)) this.skills = new Set(m.skills);
        this.terminalCommands = new Set(m.terminal_slash_commands ?? []);
        return;
      case "status":
        if (m.permissionMode) sink.state({ permissionMode: m.permissionMode });
        return;
      case "api_error":
      case "api_retry": {
        // A key source can be rejected before Claude Code emits an assistant or result frame.
        // Stop at the first provider error and never put its raw body in the transcript.
        const safe = this.host.failed?.();
        if (safe) {
          this.lastError = safe;
          sink.event({ type: "msg", msg: notice(`n-${m.uuid ?? Date.now()}`, Date.now(), safe, "error") });
        }
        return;
      }
      case "session_state_changed":
        this.stateEvents = true;
        if (m.state === "idle") this.turnEnded();
        sink.state({ status: m.state === "running" ? "running" : m.state === "requires_action" ? "waiting" : "idle" });
        return;
      case "local_command_output": {
        // A command's own output (/compact's "Compacted"), stored as a local_command entry.
        const text = typeof m.content === "string" ? commandOutput(m.content) : "";
        if (text && m.uuid) sink.event({ type: "msg", msg: notice(m.uuid, Date.now(), text) });
        return;
      }
      case "notification":
        // Its own limit ended the turn with the goal (or another Stop hook) still unmet.
        if (m.key === "stop-hook-block-cap") sink.event({ type: "msg", msg: notice(m.uuid ?? `n-cap-${Date.now()}`, Date.now(), "Claude Code ended the turn: a Stop hook kept it going too many times.", "warning") });
        return;
      case "compact_boundary":
        // Claude continues from a summary; the conversation so far stays on screen, as in the
        // store (history.ts reads across compactions), with the same notice at the spot.
        sink.event({ type: "msg", msg: notice(m.uuid ?? `n-compact-${Date.now()}`, Date.now(), "Context compacted.") });
        this.contextChanged();
        return;
      case "task_started":
        // Explicitly started again (a finished subagent resumed): a new run.
        if (AGENT_TASKS.has(m.task_type) || m.subagent_type) this.agentStarted(m, true);
        if (m.task_id) this.running.add(m.task_id);
        // A command still in the foreground (reported about 3 s in): from here it can be moved. Not a
        // subagent's: Claude Code kills those when the subagent replies.
        if (m.task_type === "local_bash" && m.is_backgrounded === false && m.tool_use_id && !m.parent_task_id && !m.owned_by_subagent) {
          const msgId = this.main.tools.get(m.tool_use_id);
          if (msgId) sink.event({ type: "tool", msgId, toolId: m.tool_use_id, patch: { canBackground: true } });
        }
        if (m.task_id && m.tool_use_id && this.toolName(m.tool_use_id) === "Monitor") this.monitors.add(m.task_id);
        return;
      case "task_updated":
        if (["completed", "failed", "killed"].includes(m.patch?.status)) this.taskEnded(m.task_id, m.patch.status === "killed" ? "stopped" : m.patch.status, m.patch.error);
        return;
      case "task_notification":
        // A failed one's summary says why (the error): the plan limit's is told to the main session.
        this.taskEnded(m.task_id, m.status, undefined, m.status === "failed" && typeof m.summary === "string" ? m.summary : undefined);
        return;
      case "background_tasks_changed":
        // The level signal: a background task no longer listed has ended, even if its edge was
        // missed. A foreground subagent is never listed, so only tasks listed before can drop off.
        if (Array.isArray(m.tasks)) {
          const now = new Set<string>(m.tasks.map((x: any) => x?.task_id).filter(Boolean));
          for (const id of [...this.background]) if (!now.has(id)) this.taskEnded(id, "completed");
          for (const id of now) this.running.add(id), this.background.add(id);
          this.listed = new Map(
            m.tasks
              .filter((x: any) => x?.task_id)
              .map((x: any) => [x.task_id, { type: String(x.task_type ?? ""), description: typeof x.description === "string" ? x.description : "", ...(x.parent_task_id ? { parent: x.parent_task_id } : {}), ...(x.ambient ? { ambient: true } : {}) }]),
          );
          for (const x of m.tasks) if (x?.task_id && AGENT_TASKS.has(x.task_type) && x.description) this.agentTitles.set(x.task_id, x.description);
        }
        return;
    }
  }

  private result(m: any) {
    const sink = this.main.sink;
    const msg = this.current ? sink.message(this.current) : undefined;
    if (msg?.streaming) sink.event({ type: "msg", msg: { ...msg, streaming: false } });
    this.current = undefined;
    const interrupted = m.subtype === "error_during_execution" || m.terminal_reason === "aborted_streaming" || m.terminal_reason === "aborted_tools";
    const failed = m.is_error || (m.subtype && m.subtype !== "success");
    const limit = failed && !interrupted && !this.host.interrupted?.() ? this.planLimit(m) : undefined;
    const throttled = failed && !interrupted && !this.host.interrupted?.() && !limit && !this.rejected && this.apiError?.code === "rate_limit" && m.api_error_status === 429;
    this.rejected = this.apiError = undefined;
    if (limit) sink.limitReached?.(limit);
    else if (throttled) sink.rateLimited?.({});
    if (failed) {
      const safe = !this.host.interrupted?.() && this.host.failed?.();
      if (safe) {
        if (this.lastError !== safe) sink.event({ type: "msg", msg: notice(`n-${m.uuid ?? Date.now()}`, Date.now(), safe, "error") });
        this.lastError = undefined;
        return;
      }
    }
    if (failed && !interrupted) {
      const text = [typeof m.result === "string" ? m.result : "", this.lastError].filter(Boolean)[0] || (Array.isArray(m.errors) && m.errors.join(" ")) || "The turn failed.";
      // Not signed in: what to do about it, in the chat. Claude's own error reply is already in the
      // transcript: no second copy of it.
      const signIn = !this.host.keyed?.() && /not logged in|\/login|invalid api key|authentication/i.test(text) ? "Claude Code isn't signed in on the runner. Sign in and send again." : undefined;
      if (signIn || !this.lastError || text !== this.lastError) sink.event({ type: "msg", msg: notice(`n-${m.uuid ?? Date.now()}`, Date.now(), signIn ?? text, "error") });
      if (signIn) sink.state({ error: signIn });
    }
    this.lastError = undefined;
    this.resultContext(m);
    if (this.goalOpen) void this.noteGoal();
    this.mainTurn = false;
    // Without state events (an older CLI), the result ends the turn.
    if (!this.stateEvents) {
      this.turnEnded();
      sink.state({ status: "idle" });
    } else if (m.subtype === "success" && !m.is_error && this.onlyBackground()) sink.mainFree?.();
  }

  /**
   * Whether a failed turn hit the plan's limit: a rejected rate_limit_event, or Claude Code's own
   * limit message. Another API error code, or a 5xx, isn't, whatever was rejected before it. The
   * `rate_limit` code alone isn't either: a short 429 has it too, with no rejection and other text.
   */
  private planLimit(m: any): { resetsAt?: number } | undefined {
    const code = this.apiError?.code;
    if ((code && code !== "rate_limit") || (m.api_error_status && m.api_error_status !== 429)) return undefined;
    if (this.rejected) return this.rejected;
    return PLAN_LIMIT_TEXT.test(code ? this.apiError!.text : typeof m.result === "string" ? m.result : "") ? {} : undefined;
  }

  /** Claude Code says nothing live when a /goal is met: its store does. */
  private async noteGoal() {
    const status = await this.host.goalStatus?.(this.sessionId).catch(() => undefined);
    if (!status?.met || !this.goalOpen) return;
    this.goalOpen = false;
    this.main.sink.event({ type: "msg", msg: notice(status.uuid, Date.now(), goalMet(status.reason)) });
  }

  /** The main agent is free; the session runs on only for its background tasks. */
  onlyBackground() {
    return !this.mainTurn && this.background.size > 0;
  }

  /** The result says the window; a compaction or /clear with no message after it asks Claude Code. */
  private resultContext(m: any) {
    const sink = this.main.sink;
    const last = this.last;
    if (this.host.persistWindows) this.host.persistWindows(m.modelUsage, this.sessionId, last?.model);
    else noteWindows(m.modelUsage, this.sessionId, last?.model);
    if (this.contextStale) {
      this.contextStale = false;
      const asked = this.host.contextNow?.();
      if (!asked) return sink.state({ context: undefined });
      const answer = (context?: ContextUse) => this.last === last && sink.state({ context });
      void asked.then(answer, () => answer());
    } else if (last) sink.state({ context: contextOf(last.used, last.model, this.sessionId) });
  }

  // ---------------- subagents ----------------

  private agentStarted(m: any, again = false) {
    const taskId: string = m.task_id;
    if (!taskId || this.agents.has(taskId)) return;
    if (m.description) this.agentTitles.set(taskId, m.description);
    if (this.endedAgents.has(taskId) && !again) return;
    this.endedAgents.delete(taskId);
    const parentThread = (m.parent_task_id && this.agents.get(m.parent_task_id)) || this.main;
    const sink = parentThread.sink.subagent({
      nativeId: `${this.host.nativeId}/${taskId}`,
      parentToolId: m.tool_use_id ?? "",
      title: m.description || "Subagent",
      agentType: m.subagent_type,
      prompt: m.prompt,
    });
    this.agents.set(taskId, { sink, finals: new Map(), tools: new Map() });
    if (m.tool_use_id) this.agentByTool.set(m.tool_use_id, taskId);
    const name = m.tool_use_id ? (parentThread.sink.message(parentThread.tools.get(m.tool_use_id) ?? "")?.parts.find((p: any) => p.type === "tool" && p.id === m.tool_use_id) as any)?.input?.name : undefined;
    if (typeof name === "string" && name) this.agentNames.set(taskId, name);
  }

  private subagentFrame(m: any, parentTool: string) {
    const taskId: string | undefined = m.agent_id ?? this.agentByTool.get(parentTool);
    if (!taskId) return;
    // Frames can come before task_started (or without it, from an older CLI): open it from them.
    // Not after it ended: a stop's own frames follow its end.
    if (!this.agents.has(taskId) && !this.endedAgents.has(taskId)) this.agentStarted({ task_id: taskId, tool_use_id: parentTool, description: m.task_description, subagent_type: m.subagent_type });
    const t = this.agents.get(taskId) ?? this.endedAgents.get(taskId);
    if (!t) return;
    if (m.type === "assistant") this.assistant(t, m);
    else this.user(t, m);
  }

  private taskEnded(taskId: string | undefined, status?: string, error?: string, summary?: string) {
    if (!taskId) return;
    // A background subagent the plan limit stopped: its main agent can resume it by its id (SPEC §10).
    const bg = this.background.has(taskId);
    const limited = status === "failed" && bg && [error, summary].some((x) => !!x && SUBAGENT_LIMIT_TEXT.test(x));
    this.running.delete(taskId);
    this.background.delete(taskId);
    // Not from `listed`: a subagent's notification can come while its own watchers still run, and
    // only the level says when they end.
    this.monitors.delete(taskId);
    const t = this.agents.get(taskId);
    // Its failure came without a reason (task_updated), the limit's text on the notification after it.
    if (!t) {
      // Its failed notification (the only end that passes a summary) settles it.
      const pending = summary === undefined ? undefined : this.failedBackground.get(taskId);
      if (pending) {
        this.failedBackground.delete(taskId);
        if (SUBAGENT_LIMIT_TEXT.test(summary!)) pending.ended?.({ planLimit: true, resumeId: taskId });
      }
      return;
    }
    if (status === "failed" && bg && !limited) {
      this.failedBackground.set(taskId, t.sink);
      if (this.failedBackground.size > 50) this.failedBackground.delete(this.failedBackground.keys().next().value!);
    }
    this.agents.delete(taskId);
    this.endedAgents.set(taskId, t);
    if (status === "failed") t.sink.event({ type: "msg", msg: notice(`n-${taskId}-end`, Date.now(), error ? `The subagent failed: ${error}` : "The subagent failed.", "error") });
    if (status === "stopped") t.sink.event({ type: "msg", msg: notice(`n-${taskId}-end`, Date.now(), "Stopped") });
    // Its card in the parent can still say running for a background agent: its result came early.
    t.sink.ended?.(limited ? { planLimit: true, resumeId: taskId } : undefined);
  }

  /** Everything is done: what was kept about ended subagents goes (a long session has hundreds). */
  private turnEnded() {
    this.endedAgents.clear();
    for (const id of [...this.agentNames.keys()]) if (!this.agents.has(id)) this.agentNames.delete(id);
    for (const id of [...this.agentTitles.keys()]) if (!this.agents.has(id) && !this.listed.has(id)) this.agentTitles.delete(id);
    for (const [tool, task] of this.agentByTool) if (!this.agents.has(task)) this.agentByTool.delete(tool);
  }

  /** The name of the tool a call id belongs to, on the main thread or a running subagent's. */
  private toolName(toolId: string): string | undefined {
    for (const t of [this.main, ...this.agents.values()]) {
      const msgId = t.tools.get(toolId);
      const part = msgId ? t.sink.message(msgId)?.parts.find((p) => p.type === "tool" && p.id === toolId) : undefined;
      if (part?.type === "tool") return part.name;
    }
    return undefined;
  }

  /** A running subagent's sink, by its agent id (canUseTool's agentID). */
  sinkOfAgent(agentId: string): Sink | undefined {
    return this.agents.get(agentId)?.sink;
  }

  /** The name a subagent was started with (Agent's `name`), by task id. */
  nameOfAgent(taskId: string): string | undefined {
    return this.agentNames.get(taskId);
  }

  /** The task id of a subagent by its native id (`<session>/<task>`). */
  taskOf(nativeId: string): string | undefined {
    const i = nativeId.lastIndexOf("/");
    return i < 0 ? undefined : nativeId.slice(i + 1);
  }
}

/** Holes in a parts array (a block that started out of order) as empty text, so it serializes. */
function fill(parts: (Msg["parts"][number] | undefined)[]): Msg["parts"] {
  return Array.from(parts, (p) => p ?? { type: "text" as const, text: "" });
}
