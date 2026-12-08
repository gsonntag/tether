// A live Codex thread through the shared app-server daemon (SPEC §6): one connection per thread,
// subscribed to it (thread/start or thread/resume). The thread lives in the daemon, not in this
// process: Codex's own TUI can join it at the same time (`codex resume`, terminal "shared"), and it
// outlives a runner restart. What the daemon says goes through CodexStream into the session's sink;
// approvals and questions go to the broker through the sink, and close as resolved elsewhere when
// another client (the TUI) answers first (serverRequest/resolved).

import { forkError } from "./forkGone";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { parseCommand, type HarnessCommand } from "../../../../shared/commands";
import { CODEX_BUILTINS, commandList, enabledSkills, type CodexSkill } from "./commands";
import { NATIVE_IMAGE_TYPES, type Attachment } from "../../../../shared/attachments";
import { NATIVE_IMAGE_MAX } from "../../core/attachments";
import { FROM_TETHER, titleText } from "../../../../shared/fromTether";
import { UNKNOWN_BILLING } from "../../../../shared/transcript";
import { RESOLVED_ELSEWHERE, SendCancelled, type Driver, type SendHooks, type Sink, type StartOpts } from "../../core/adapter";
import { assertCredentialCurrent, confirmedProxy, credentialEndpoint, newConnection, observedCredential, rememberSource, retirePrivateSource, sourceBilling, sourceProvider, sourceCredentialRevision, stopPrivateSource, threadConnection } from "./sources";
import { CostLedger } from "../../costs";
import { sourceHome } from "./sources";
import { join } from "node:path";
import { type CredentialSnapshot } from "../../credentials";
import { agentName } from "./items";
import { codexBilling, dropCache, hasTurnContext, itemContextOf, PLACEHOLDER_NAME, turnContextOf } from "./discovery";
import { effOfRollout, effOfSettings, Running, runsLooser, UNKNOWN, type BackgroundCommand, type Eff } from "./running";
import { permissionModeLabel } from "../../../../shared/labels";
import { collaborationMode, customProfile, knownMode, looser, modeOf, planningOf, sandboxExtras, sandboxOf, sandboxPolicy, type CodexModel } from "./modes";
import { remember, remembered } from "./remember";
import { ASKS, CANT_SHOW, cantShow, codexAnswer, codexAsk, codexPlanAsk, DECLINE_ELICITATION, stdinRefusal, stdinTarget } from "./requests";
import type { CodexRpc } from "./rpc";
import { CodexStream } from "./stream";
import { confirmSubscriptionProvider } from "./billing";
import { assertNoMcp, readOnlyLoad } from "./readOnly";
import { ToolServerSlot } from "../toolServer";
import { rateLimitHit } from "../../rateLimit";

/** A message as Codex's input: its text, and the attached images Codex reads from disk. */
const input = (text: string, attachments: Attachment[] = []) => [
  { type: "text", text, text_elements: [] },
  ...attachments.filter((a) => NATIVE_IMAGE_TYPES.has(a.mimeType) && a.size <= NATIVE_IMAGE_MAX).map((a) => ({ type: "localImage", path: a.path })),
];

/** What Codex says when a thread has nothing on disk yet (no turn, no name). */
const NO_ROLLOUT = /no rollout found/i;

/**
 * The settings a new thread starts with (a missing field: Codex's own config). Always read-only at
 * first: thread/start with a writable sandbox in a git repository makes the daemon write
 * trust_level = "trusted" for it into ~/.codex/config.toml. The mode you chose is applied right
 * after, and confirmed, before anything runs (CodexDriver.started); that writes nothing.
 */
export function startSettings(opts: StartOpts) {
  const out: Record<string, unknown> = { approvalsReviewer: "user" };
  if (opts.model && opts.model !== "default") out.model = opts.model;
  else if (opts.credential?.deployment) out.model = opts.credential.deployment;
  const m = knownMode(opts.permissionMode);
  if (m) {
    out.approvalPolicy = m.approvalPolicy;
    out.sandbox = "read-only";
  }
  return out;
}

/** Tether's MCP server for every Codex thread (the peers module). */
export const codexTools = new ToolServerSlot();

/**
 * Tether's MCP server as a thread's own config (thread/start, thread/resume). The daemon honors it
 * per thread, env included (checked on 0.167.1); a thread another client already has loaded keeps
 * what it was loaded with. Its tools run without asking and may wait as long as an ask does. The
 * thread's id isn't known before thread/start, so the server reads it from each call's `_meta`.
 * A dotted key, like AGENT_CONFIG's (setup.ts): it adds `tether` to the person's own mcp_servers
 * (~/.codex/config.toml) instead of replacing them.
 */
export function toolConfig(projectPath: string): { config?: Record<string, unknown>; developerInstructions?: string } {
  const s = codexTools.for(projectPath);
  if (!s) return {};
  const server = { command: s.command, args: s.args, env: s.env("codex:*"), default_tools_approval_mode: "approve", tool_timeout_sec: Math.ceil(s.timeoutMs / 1000) };
  const instructions = s.instructions?.();
  return { config: { [`mcp_servers.${s.name}`]: server }, ...(instructions ? { developerInstructions: instructions } : {}) };
}

/**
 * What thread/start and thread/resume add: Tether's MCP server in the config, and Tether's session
 * instructions as the thread's developer instructions (on resume too, so a changed setting reaches
 * the thread).
 */
export function withTools(projectPath: string): Record<string, unknown> {
  const t = toolConfig(projectPath);
  if (!t.config) return {};
  return { ...(t.developerInstructions ? { developerInstructions: t.developerInstructions } : {}), config: t.config };
}

/** How long Codex has to confirm settings Tether applied. */
const CONFIRM_MS = Number(process.env.TETHER_CODEX_CONFIRM_MS ?? 8_000);

/** Threads Tether created (newId) that no driver has taken yet. */
const pending = new Map<string, { rpc: CodexRpc; started: any; timer: ReturnType<typeof setTimeout> }>();

/** Creates a thread in the daemon for a new session; its driver picks it up (CodexDriver.open). */
export async function createThread(projectPath: string, opts: StartOpts): Promise<string> {
  if (!existsSync(projectPath)) throw new Error(`There's no folder ${projectPath} on this runner.`);
  assertCredentialCurrent(opts.credential);
  const { rpc, source } = await newConnection(projectPath, opts.credential);
  try {
    // A side chat's thread (a copy, SPEC §16a) is made the way a read-only one is loaded.
    const load = opts.readOnly ? await readOnlyLoad((m, p) => rpc.call(m, p), projectPath) : withTools(projectPath);
    const started = await rpc.call("thread/start", { cwd: projectPath, ...startSettings(opts), ...(source ? { modelProvider: sourceProvider(source.source) } : {}), ...load });
    const id: string = started.thread.id;
    // Until its first turn writes them to its rollout, they can't be read back (discovery.ts).
    if (source) rememberSource(id, source);
    remember(id, { start: opts });
    // Nobody took it (the session failed to open): let it go.
    const timer = setTimeout(() => {
      pending.delete(id);
      rpc.close();
    }, 60_000);
    pending.set(id, { rpc, started, timer });
    dropCache();
    return id;
  } catch (e) {
    rpc.close();
    if (source) await stopPrivateSource(source).catch(() => {});
    throw e;
  }
}

/** A thread made for a move: its history is on disk, so it's joined like any stored thread. */
export function dropPending(id: string) {
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  clearTimeout(p.timer);
  p.rpc.close();
}

export class CodexDriver implements Driver {
  readonly stream: CodexStream;
  private closed = false;
  /** a turn/start went out just now: its turn/started may not have arrived yet */
  private starting = false;
  /** open requests by the daemon's request id: aborted when another client answers */
  private asks = new Map<string, AbortController>();
  private defaultModel?: string;
  /** the thread has something on disk (a turn, or a name), so another client can join it */
  private materialized: boolean;
  onExit?: (error?: string) => void;

  private constructor(
    readonly nativeId: string,
    private projectPath: string,
    private rpc: CodexRpc,
    private sink: Sink,
    materialized: boolean,
  ) {
    this.materialized = materialized;
    this.placeholder = !!remembered(nativeId)?.placeholder;
    this.stream = new CodexStream(sink, projectPath, nativeId);
    this.stream.onSettings = (s) => this.settingsChanged(s);
    this.stream.onSpawn = (child, toolId) => this.rememberChild(child, toolId);
    this.stream.onInteracted = (child) => sink.relayed?.(child);
    // Plan mode has no review step in the app-server (its TUI asks "Implement this plan?" itself):
    // the plan goes up as a request Tether answers (Request.planFollowUp). Nothing here waits on it;
    // a turn starting passes it by (core/requests.ts).
    this.stream.onPlan = (p) => void sink.request(codexPlanAsk(p)).catch(() => {});
    rpc.onNotify((m, p) => this.notify(m, p));
    rpc.onRequest = (m, p, id) => this.request(m, p, id);
    rpc.onClose((reason) => {
      if (this.closed) return;
      this.closed = true;
      this.abortAll();
      this.onExit?.(`The connection to the Codex daemon closed (${reason}). Send again to reconnect.`);
    });
  }

  /** A new thread (made by createThread) or an existing one, joined. */
  static async open(nativeId: string, projectPath: string, opts: StartOpts, sink: Sink, resume: boolean): Promise<CodexDriver> {
    if (!existsSync(projectPath)) throw new Error(`The session's folder ${projectPath} doesn't exist any more.`);
    // A read-only thread is always joined with its own load (readOnly.ts), never one made otherwise.
    if (opts.readOnly) dropPending(nativeId);
    const p = pending.get(nativeId);
    if (p) {
      pending.delete(nativeId);
      clearTimeout(p.timer);
      const d = new CodexDriver(nativeId, projectPath, p.rpc, sink, false);
      d.threadPath = p.started.thread?.path;
      try {
        await d.started(p.started, opts);
      } catch (e) {
        d.closed = true;
        p.rpc.close();
        throw e;
      }
      void d.pollCommands();
      return d;
    }
    if (!resume) throw new Error("This new Codex session is gone (the daemon may have restarted). Start a new one.");
    const rpc = await threadConnection(nativeId, opts.credential, opts.observe);
    const d = new CodexDriver(nativeId, projectPath, rpc, sink, true);
    try {
      // Joined as it is: the daemon ignores settings passed here when another client has the thread
      // loaded (Codex's TUI), so changes are applied after, and checked (started).
      const load = opts.readOnly ? await readOnlyLoad((m, x) => rpc.call(m, x), projectPath) : withTools(projectPath);
      const r = await rpc.call("thread/resume", { threadId: nativeId, excludeTurns: true, ...load }).catch((e: any) => {
        if (NO_ROLLOUT.test(String(e?.message))) throw new Error("This Codex session never got a message, so there's nothing to reopen. Start a new one.");
        throw forkError(e);
      });
      d.threadPath = r.thread?.path;
      if (opts.readOnly) await assertNoMcp((m, x) => rpc.call(m, x), nativeId);
      await d.started(r, opts);
      // Mid-turn (Codex's TUI, or a turn that went on while the runner was away): carry on from it.
      if (r.thread?.status?.type === "active") {
        const t: any = await rpc.call("thread/turns/list", { threadId: nativeId, limit: 1, sortDirection: "desc", itemsView: "full" }).catch(() => undefined);
        const turn = t?.data?.[0];
        if (turn && turn.status === "inProgress") {
          // What that turn runs with: its turn_context (written when it started), whatever the
          // thread's settings are now (they may have been changed since, here or elsewhere). Not
          // found: unknown (fail closed).
          const ctx = await turnContextOf(r.thread?.path, turn.id);
          d.running.set(nativeId, "turn", ctx ? effOfRollout(ctx) : UNKNOWN);
          d.stream.seedTurn(turn);
        }
      }
      // Subagents still running, whether or not the turn that spawned them still does.
      await d.rejoinChildren();
      d.reportTurn();
      await d.pollCommands();
    } catch (e) {
      d.closed = true;
      rpc.close();
      throw e;
    }
    return d;
  }

  /**
   * After start or resume: what you changed in Tether (`opts`; for a new thread with no turn yet,
   * also what it started with, or what was confirmed since, which always beats that) is applied with
   * thread/settings/update and confirmed by the daemon's thread/settings/updated before anything is
   * sent. What isn't confirmed fails the start: a turn never runs with looser settings than you
   * chose. Then the thread's settings as they are become the session's (the thread is the truth;
   * Tether only changes what you change).
   */
  /** What this start draws from: the thread's provider, and the account the daemon has now. */
  private credential?: CredentialSnapshot;
  // A host from before the Anthropic guard is never current: the next send starts a new one.
  get credentialRevision() { return this.credential?.staleHost ? `stale-host:${this.credential.revision}` : this.credential?.revision; }

  private noteCost() {
    const source = remembered(this.nativeId)?.source;
    if (source) this.sink.cost?.({ id: source.id, ...new CostLedger(join(sourceHome(source), "costs.json")).get(source.id) });
  }

  private async noteBilling(r: any, enforce = false) {
    try {
    const provider = r.modelProvider ?? r.thread?.modelProvider;
    const account = await this.rpc.call("account/read", { refreshToken: false }, 10_000).then((a: any) => a?.account, () => undefined);
    const source = remembered(this.nativeId)?.source;
    let billing = codexBilling(provider, account);
    if (source) {
      if (this.credential && sourceCredentialRevision(source) !== this.credential.revision) throw new Error("Codex has not restarted with the configured key. Nothing was sent.");
      if (provider !== sourceProvider(source.source)) throw new Error("Codex did not confirm the configured API source. Nothing was sent.");
      const cfg: any = await this.rpc.call("config/read", { cwd: this.projectPath });
      const configured = cfg?.config?.model_providers?.[sourceProvider(source.source)];
      const proxy = confirmedProxy(source);
      if (configured?.env_key !== "TETHER_CODEX_API_KEY" || configured?.requires_openai_auth !== false || (configured?.base_url !== proxy.proxyBase || (this.credential && proxy.endpoint?.replace(/\/$/, "") !== credentialEndpoint(this.credential)?.replace(/\/$/, "")))) throw new Error("Codex did not confirm its isolated API authentication. Nothing was sent.");
      billing = sourceBilling(source.source);
    }
    if (enforce && !source) {
      try {
        const cfg: any = await this.rpc.call("config/read", { cwd: this.projectPath });
        confirmSubscriptionProvider(provider, account, cfg?.config);
      } catch {
        this.sink.state({ billing: { kind: "unknown", label: "Unknown" } });
        throw new Error("Codex did not confirm the ChatGPT subscription's authentication path. Nothing was sent.");
      }
    }
    remember(this.nativeId, { billing });
    this.sink.state({ billing });
    this.noteCost();
    } catch (error) {
      remember(this.nativeId, { billing: UNKNOWN_BILLING });
      this.sink.state({ billing: UNKNOWN_BILLING });
      throw error;
    }
  }

  private async started(r: any, opts: StartOpts) {
    this.credential = opts.observe ? observedCredential(this.nativeId) : opts.credential;
    if (this.credential) await this.noteBilling(r, true);
    else void this.noteBilling(r).catch(() => {});
    const had = remembered(this.nativeId);
    const start = !opts.observe && had?.start && !(await hasTurnContext(r.thread)) ? had.start : undefined;
    const since = start && had?.applied;
    // Rejoining a TUI only observes its settings; stored Tether choices must not change it.
    const want: StartOpts = opts.observe ? {} : { ...start, ...(since ? { ...(since.model ? { model: had?.modelAlias === "default" ? "default" : since.model } : {}), ...(since.effort ? { effort: since.effort } : {}), permissionMode: since.permissionMode } : {}), ...opts };
    const cur = { model: r.model as string | undefined, effort: (r.reasoningEffort ?? undefined) as string | undefined, approvalPolicy: r.approvalPolicy as string | undefined, sandbox: sandboxOf(r.sandbox), reviewer: r.approvalsReviewer as string | undefined, plan: planningOf(r.collaborationMode) };
    // Default picked here (now, or before a restart): shown as Default while it runs the default model.
    if (want.model === "default" || (!want.model && remembered(this.nativeId)?.modelAlias === "default")) {
      this.setAlias("default");
      await this.defaultId();
    } else if (want.model) this.setAlias(undefined);
    const model = want.model === "default" ? await this.defaultId() : want.model;
    const mode = knownMode(want.permissionMode);
    const patch: Record<string, unknown> = {};
    if (model && model !== cur.model) patch.model = model;
    if (want.effort && want.effort !== cur.effort) patch.effort = want.effort;
    // A mode set in Tether includes who answers approvals (you, or Codex's reviewer: "Approve for me").
    const extras = sandboxExtras(r.sandbox) || customProfile(r.activePermissionProfile, r.sandbox);
    // What was confirmed is a floor, not a target: it never loosens a thread tightened since.
    const floorOnly = since && !opts.permissionMode;
    const differs = extras || mode?.approvalPolicy !== cur.approvalPolicy || mode?.sandbox !== cur.sandbox || (mode?.reviewer ?? "user") !== (cur.reviewer ?? "user");
    if (mode && differs && (!floorOnly || extras || looser(cur, mode)))
      Object.assign(patch, { approvalPolicy: mode.approvalPolicy, sandboxPolicy: sandboxPolicy(mode.sandbox), approvalsReviewer: mode.reviewer ?? "user" });
    // Plan mode is Codex's collaboration mode, beside the permissions. Only a mode picked in Tether
    // (not a remembered floor) changes it, so a plan mode set in Codex's TUI isn't undone.
    const planModel = (patch.model as string | undefined) ?? cur.model;
    if (mode && !floorOnly && !!mode.plan !== cur.plan && planModel) patch.collaborationMode = collaborationMode(!!mode.plan, planModel, (patch.effort as string | undefined) ?? cur.effort);
    let now: any = { model: cur.model, effort: cur.effort, approvalPolicy: cur.approvalPolicy, sandboxPolicy: r.sandbox, approvalsReviewer: cur.reviewer, activePermissionProfile: r.activePermissionProfile ?? null, collaborationMode: r.collaborationMode ?? null };
    if (Object.keys(patch).length) {
      const seen = this.nextSettings(CONFIRM_MS);
      try {
        await this.rpc.call("thread/settings/update", { threadId: this.nativeId, ...patch });
      } catch (e: any) {
        throw new Error(`Codex didn't take your settings (${e?.message ?? e}). Nothing was sent.`);
      }
      const s = await seen;
      if (!s) throw new Error("Codex didn't confirm your settings. Nothing was sent; try again.");
      now = s;
      const missed = [
        patch.model && s.model !== patch.model ? `model ${patch.model}` : "",
        patch.effort && s.effort !== patch.effort ? `effort ${patch.effort}` : "",
        patch.approvalPolicy && (s.approvalPolicy !== mode!.approvalPolicy || sandboxOf(s.sandboxPolicy) !== mode!.sandbox) ? "permissions" : "",
        patch.collaborationMode && planningOf(s.collaborationMode) !== !!mode!.plan ? "plan mode" : "",
      ].filter(Boolean);
      if (missed.length) throw new Error(`Codex didn't apply your ${missed.join(", ")}. Nothing was sent.`);
    }
    this.settingsChanged(now);
  }

  /** The model "Default" stands for (model/list's default). */
  private async defaultId(): Promise<string | undefined> {
    this.defaultModel ??= ((await this.rpc.call("model/list", {}).catch(() => ({ data: [] }))).data as CodexModel[]).find((m) => m.isDefault)?.id;
    return this.defaultModel;
  }

  /** "default" while the thread runs the default model because you picked Default (remembered across restarts). */
  private alias?: string;

  private setAlias(a: string | undefined) {
    if (this.alias === a) return;
    this.alias = a;
    remember(this.nativeId, { modelAlias: a });
  }

  /** Waiters for the thread's next thread/settings/updated. */
  private settingsWaiters: ((s: any) => void)[] = [];

  private nextSettings(ms: number): Promise<any | undefined> {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.settingsWaiters = this.settingsWaiters.filter((w) => w !== done);
        resolve(undefined);
      }, ms);
      const done = (s: any) => {
        clearTimeout(t);
        resolve(s);
      };
      this.settingsWaiters.push(done);
    });
  }

  // ---------------- what the daemon says ----------------

  private notify(method: string, p: any) {
    if (method === "turn/completed") this.noteCost();
    if (method === "serverRequest/resolved") return this.resolved(String(p.requestId));
    if (method === "item/autoApprovalReview/started") void this.reviewedInput(p);
    if (method === "thread/goal/updated" && p.threadId === this.nativeId) this.goalChanged(p.goal);
    if (method === "thread/name/updated" && p.threadId === this.nativeId && p.threadName && p.threadName !== PLACEHOLDER_NAME && this.placeholder) {
      this.placeholder = false;
      remember(this.nativeId, { placeholder: undefined });
    }
    // Its first turn wrote its settings to its rollout: they can be read back from there now.
    if (method === "turn/completed" && p.threadId === this.nativeId && remembered(this.nativeId)?.start) remember(this.nativeId, { start: undefined });
    if ((method === "turn/started" || method === "turn/completed") && p.threadId === this.nativeId) this.startedTurn = undefined;
    if (method === "turn/completed" && p.threadId === this.nativeId && this.placeholder) void this.namePlaceholder();
    if (method === "thread/closed" && p.threadId === this.nativeId && !this.closed) {
      this.closed = true;
      this.abortAll();
      this.rpc.close();
      return this.onExit?.();
    }
    this.stream.handle(method, p);
    this.track(method, p);
    this.syncChildren();
  }

  /** What runs on this thread now, each with the settings it really runs with (running.ts). */
  readonly running = new Running();
  /** the thread's rollout file (where its turns' turn_contexts are) */
  threadPath?: string;
  /** the settings Tether pinned on the turn it is starting (turn/start carries them) */
  private pinned?: Eff;

  /** Keeps `running` in step with turns starting and ending, on the thread and its subagents. */
  private track(method: string, p: any) {
    const id: string | undefined = p?.threadId;
    if (!id || (method !== "turn/started" && method !== "turn/completed")) return;
    const main = id === this.nativeId;
    if (!main && !this.stream.child(id)) return;
    if (method === "turn/completed") {
      // What it left running keeps these settings, and a running command isn't in the rollout yet.
      const eff = this.running.get(id)?.eff;
      if (eff?.mode) for (const item of this.stream.turnItems(id)) this.commandEff.set(`${id}:${item}`, eff);
      this.running.delete(id);
      if (!main) this.forgetChild(id);
      this.reportTurn();
      return void this.pollCommands();
    }
    this.quiet.delete(id);
    const turnId: string | undefined = p.turn?.id;
    if (main && turnId) this.turnSeen.set(turnId, Date.now());
    // Provisional: what Tether is pinning on a turn it is starting (it may turn out to be another
    // client's turn, which turn/start then joins), else what the daemon last said. Always corrected
    // from the turn's own turn_context once the rollout has it (not found: unknown).
    const provisional = main ? (this.pinned ?? this.currentEff()) : (this.running.get(this.nativeId)?.eff ?? this.currentEff());
    this.running.set(id, main ? "turn" : "subagent", provisional);
    this.reportTurn();
    if (turnId) void this.readTurnEff(id, turnId, main ? this.threadPath : undefined);
  }

  /** when each main turn was first seen starting (to tell a turn turn/start joined from its own) */
  private turnSeen = new Map<string, number>();

  /**
   * Subagents whose turn started before their spawn was reported (their events were held, then
   * replayed): into the set too.
   */
  private syncChildren() {
    for (const id of this.stream.childIds()) {
      const v = this.stream.child(id);
      if (!v?.running || !v.turnId || this.running.has(id)) continue;
      this.running.set(id, "subagent", this.running.get(this.nativeId)?.eff ?? this.currentEff());
      void this.readTurnEff(id, v.turnId);
    }
  }

  /** A turn's real settings from its turn_context, a few tries while the rollout catches up. */
  private async readTurnEff(id: string, turnId: string, path?: string) {
    let where = path;
    for (let i = 0; i < 6 && this.running.has(id) && !this.closed; i++) {
      where ??= (await this.rpc.call("thread/read", { threadId: id, includeTurns: false }).catch(() => undefined))?.thread?.path;
      const ctx = await turnContextOf(where, turnId);
      if (ctx) {
        const e = this.running.get(id);
        if (e) this.running.set(id, e.kind, effOfRollout(ctx));
        return this.reportTurn();
      }
      await Bun.sleep(this.retryMs);
    }
    const e = this.running.get(id);
    if (e) {
      this.running.set(id, e.kind, UNKNOWN);
      this.reportTurn();
    }
  }

  /** Pause between reads of a turn's turn_context. */
  retryMs = 700;

  private currentEff(): Eff {
    return effOfSettings(this.current ?? {});
  }

  // ---------------- commands left in background terminals ----------------

  /** subagent threads found again after a restart (they may have commands, though they've ended) */
  private found = new Set<string>();
  /** threads with no turn and no command left: not listed again until a turn starts */
  private quiet = new Set<string>();
  /** the settings of the commands seen, by thread and item */
  private commandEff = new Map<string, Eff>();
  private commandTimer?: ReturnType<typeof setTimeout>;
  private pollRun: Promise<void> = Promise.resolve();
  /** How often commands are looked at while one runs with more access than shown. */
  commandPollMs = 5_000;

  /**
   * What runs in background terminals, on the thread and on each subagent's, with the settings of
   * the turn that started each. Called when settings change, a turn ends and on joining, and only
   * while a command has more access than shown does it look again by itself (to clear the note).
   */
  pollCommands(): Promise<void> {
    // One at a time, in order: what a caller awaits includes everything before it.
    return (this.pollRun = this.pollRun.then(() => this.pollOnce()).catch(() => {}));
  }

  private async pollOnce() {
    if (this.closed) return;
    clearTimeout(this.commandTimer);
    const threads = [this.nativeId, ...new Set([...this.stream.childIds(), ...this.found])];
    const seen: BackgroundCommand[] = [];
    for (const threadId of threads) {
      if (this.quiet.has(threadId)) continue;
      const list: any = await this.rpc.call("thread/backgroundTerminals/list", { threadId, limit: 100 }, 10_000).catch(() => undefined);
      // Not answered: as it was (never taken for "nothing runs").
      if (!list) seen.push(...this.running.commands.filter((c) => c.threadId === threadId));
      else if (threadId !== this.nativeId && !list.data?.length && !this.running.has(threadId)) this.quiet.add(threadId);
      for (const t of list?.data ?? []) if (t?.processId) seen.push({ threadId, processId: String(t.processId), ...(typeof t.itemId === "string" ? { itemId: t.itemId } : {}), eff: await this.effOfCommand(threadId, t.itemId, String(t.processId)) });
    }
    if (this.closed) return;
    const changed = JSON.stringify(seen) !== JSON.stringify(this.running.commands);
    this.running.commands = seen;
    if (changed) this.reportTurn();
    if (this.running.looserCommands(this.currentEff()).length) {
      this.commandTimer = setTimeout(() => void this.pollCommands(), this.commandPollMs);
      this.commandTimer.unref?.();
    }
  }

  /** The settings a command runs with: its turn's, from the rollout (not found yet: unknown, fail closed). */
  private async effOfCommand(threadId: string, itemId: unknown, processId: string): Promise<Eff> {
    const item = typeof itemId === "string" ? itemId : undefined;
    const key = `${threadId}:${item ?? processId}`;
    const known = this.commandEff.get(key);
    if (known) return known;
    const path = (threadId === this.nativeId ? this.threadPath : undefined) ?? (await this.rpc.call("thread/read", { threadId, includeTurns: false }).catch(() => undefined))?.thread?.path;
    const ctx = await itemContextOf(path, item, processId);
    if (ctx) {
      const eff = effOfRollout(ctx);
      this.commandEff.set(key, eff);
      return eff;
    }
    // Its turn is still running: that turn's, as far as known.
    return (item && this.stream.turnItems(threadId).has(item) && this.running.get(threadId)?.eff) || UNKNOWN;
  }

  /** The header's Stop for commands: exactly those it speaks of. */
  async stopBackground() {
    await this.pollCommands();
    for (const c of this.running.looserCommands(this.currentEff())) await this.rpc.call("thread/backgroundTerminals/terminate", { threadId: c.threadId, processId: c.processId }, 10_000).catch(() => {});
    await this.pollCommands();
  }

  /**
   * What the header shows beside the settings: anything running with other settings than shown
   * (`turnSettings`, with `looser` and Stop when it has more access, or isn't known).
   */
  reportTurn() {
    const r = this.running.report(this.currentEff());
    if (!r) return this.sink.state({ turnSettings: undefined });
    const { id, ...rest } = r;
    // A subagent's: its own session, so Stop stops just it (not a newer, correctly pinned turn).
    this.sink.state({ turnSettings: { ...rest, ...(rest.who === "subagent" && id ? { subagentSessionId: `codex:${id}` } : {}) } });
  }

  turnRunning() {
    return !!this.stream.main.turnId || this.running.has(this.nativeId);
  }

  /** A turn's settings are pinned on turn/start: a turn Tether starts runs exactly what's shown. */
  readonly pinsSettings = true;

  private rememberChild(id: string, toolId: string) {
    const source = remembered(this.nativeId)?.source;
    if (source) rememberSource(id, source, true);
    remember(this.nativeId, { children: { ...remembered(this.nativeId)?.children, [id]: toolId } });
  }

  private forgetChild(id: string) {
    const c = { ...remembered(this.nativeId)?.children };
    if (!(id in c)) return;
    delete c[id];
    remember(this.nativeId, { children: Object.keys(c).length ? c : undefined });
  }

  /**
   * After joining: subagents still running (remembered from their spawn, or listed as the thread's
   * children), with their running turns and the settings those really have.
   */
  async rejoinChildren() {
    // Each running subagent, and theirs in turn (nested), parent before child.
    const remembered_ = remembered(this.nativeId)?.children ?? {};
    const queue: [string, string][] = Object.keys(remembered_).map((c) => [c, this.nativeId]);
    const seen = new Set<string>();
    // Finished ones too: a subagent can end before the one it spawned, or leave a command running.
    const listChildren = async (parent: string) => {
      const listed: any = await this.rpc.call("thread/list", { parentThreadId: parent, limit: 50, sourceKinds: ["subAgent", "subAgentThreadSpawn", "subAgentOther"] }).catch(() => undefined);
      for (const t of listed?.data ?? []) if (t?.id && !queue.some(([c]) => c === t.id)) queue.push([t.id, parent]);
    };
    await listChildren(this.nativeId);
    while (queue.length) {
      const [child, parent] = queue.shift()!;
      if (seen.has(child) || seen.size > 200) continue;
      seen.add(child);
      const t = (await this.rpc.call("thread/read", { threadId: child, includeTurns: false }).catch(() => undefined))?.thread;
      const ct: any = await this.rpc.call("thread/turns/list", { threadId: child, limit: 1, sortDirection: "desc", itemsView: "full" }).catch(() => undefined);
      const turn = ct?.data?.[0];
      this.found.add(child);
      // The daemon wouldn't say: not taken for ended. It stays, as Unknown (fail closed), until it does.
      if (!ct && (!t || t.status?.type === "active")) {
        await this.rpc.call("thread/resume", { threadId: child, excludeTurns: true }).catch(() => {});
        this.stream.adoptChild(child, remembered_[child], agentName(t), this.stream.child(parent) ? parent : this.nativeId);
        this.running.set(child, "subagent", UNKNOWN);
        void this.watchEnd(child);
        await listChildren(child);
        continue;
      }
      // Running: its latest turn is in progress (and the daemon, when it says, has it active).
      if (turn?.status !== "inProgress" || (t && t.status?.type !== "active")) {
        this.forgetChild(child);
        if (this.stream.child(child)) this.stream.seedChildTurn(child, undefined);
        await listChildren(child);
        continue;
      }
      // Its events: joined explicitly (after a restart they may not come with the parent's).
      await this.rpc.call("thread/resume", { threadId: child, excludeTurns: true }).catch(() => {});
      this.stream.adoptChild(child, remembered_[child], agentName(t), this.stream.child(parent) ? parent : this.nativeId);
      this.stream.seedChildTurn(child, turn);
      const ctx = await turnContextOf(t?.path, turn.id);
      this.running.set(child, "subagent", ctx ? effOfRollout(ctx) : UNKNOWN);
      await listChildren(child);
    }
  }

  /** Settings changed on the thread (here, or /model and /permissions in Codex's TUI). */
  private settingsChanged(s: any) {
    this.current = { ...this.current, ...s };
    const mode = modeOf(this.current.approvalPolicy, this.current.sandboxPolicy, this.current.approvalsReviewer, this.current.activePermissionProfile, this.current.collaborationMode);
    void this.pollCommands();
    // Kept for when the session is stored: a change with no turn after it isn't in the rollout.
    const c = this.current;
    const cmode = modeOf(c.approvalPolicy, c.sandboxPolicy, c.approvalsReviewer, c.activePermissionProfile, c.collaborationMode);
    remember(this.nativeId, { applied: { ...(c.model ? { model: c.model } : {}), ...(c.effort ? { effort: c.effort } : {}), ...(cmode ? { permissionMode: cmode } : {}), at: Date.now() } });
    const waiters = this.settingsWaiters.splice(0);
    for (const w of waiters) w(s);
    // Default stays Default while it runs the default model (a model picked since ends it).
    if (s.model && this.alias === "default" && s.model !== this.defaultModel) this.setAlias(undefined);
    const model = s.model && this.alias === "default" ? "default" : s.model;
    this.sink.state({
      ...(s.model ? { model, modelResolved: s.model } : {}),
      ...(s.effort ? { effort: s.effort } : {}),
      ...(mode ? { permissionMode: mode } : {}),
    });
    this.reportTurn();
  }

  /** The daemon asks (an approval, a question): the broker decides. */
  private request(method: string, p: any, id: number | string): Promise<unknown> | null {
    // Not about this thread (account, auth, …): another client may answer it; Tether never does.
    const thread: string | undefined = p?.threadId;
    if (!thread) return null;
    // A dynamic tool call (an old Home agent thread's rollout may still list its tools): none are served now.
    if (method === "item/tool/call" && thread === this.nativeId) return Promise.resolve({ contentItems: [{ type: "inputText", text: "Tether has no tools for this session." }], success: false });
    if (thread === this.nativeId || this.stream.child(thread)) return this.ask(method, p, id, thread);
    // A subagent's, before its spawn was reported: it shows in its own view once that comes, else
    // in the main session's (never lost, never answered on its own).
    return (async () => {
      for (let i = 0; i < 40 && !this.stream.child(thread) && !this.closed; i++) await Bun.sleep(250);
      return this.ask(method, p, id, thread);
    })();
  }

  private ask(method: string, p: any, id: number | string, thread: string): Promise<unknown> {
    const target = stdinTarget(method, p);
    if (!target) return this.askPerson(method, p, id, thread);
    return this.refusedInput(target).then((refused) => {
      if (!refused) return this.askPerson(method, p, id, thread);
      this.saidRefused(thread, refused.cmd, false);
      return codexAnswer(method, p, { allow: false, reason: "Refused by Tether." });
    });
  }

  /**
   * Input to a background command (write_stdin) that has more access than the session now has, or
   * that nothing confirms hasn't (not found, settings unknown: fail closed), is refused without
   * asking anyone: approved, the command would do what a tighter turn tells it with its own wider
   * access. `{ cmd }` when refused; undefined: it runs as shown or tighter, so it's asked as usual.
   */
  private async refusedInput(t: { itemId?: string; processId?: string }): Promise<{ cmd?: BackgroundCommand } | undefined> {
    let cmd = this.running.command(t);
    if (!cmd) {
      await this.pollCommands();
      cmd = this.running.command(t);
    }
    return cmd && !runsLooser(cmd, this.currentEff()) ? undefined : { cmd };
  }

  /**
   * "Approve for me": Codex's reviewer answers inside Codex, and Tether never gets the request. A
   * review of input to a command with more access than the session now has stops that command
   * instead, before the review ends (it takes seconds), so nothing reaches it either way.
   */
  private async reviewedInput(p: any) {
    const thread: string | undefined = p?.threadId;
    const target = stdinTarget("item/autoApprovalReview/started", p);
    if (!target || !thread || (thread !== this.nativeId && !this.stream.child(thread))) return;
    const refused = await this.refusedInput(target);
    if (!refused || this.closed) return;
    const processId = refused.cmd?.processId ?? target.processId;
    if (processId) await this.rpc.call("thread/backgroundTerminals/terminate", { threadId: refused.cmd?.threadId ?? thread, processId }, 10_000).catch(() => {});
    this.saidRefused(thread, refused.cmd, true);
    void this.pollCommands();
  }

  /** A refusal said: a notice for the person, and the reason steered into the turn for the agent. */
  private saidRefused(thread: string, cmd: BackgroundCommand | undefined, stopped: boolean) {
    const now = this.currentEff().mode;
    const had = cmd?.eff.mode ? `runs with ${permissionModeLabel(cmd.eff.mode)}` : "has settings Tether can't confirm";
    const view = thread === this.nativeId ? this.stream.main : (this.stream.child(thread) ?? this.stream.main);
    const what = stopped
      ? `Tether stopped a background command that ${had}: this turn asked to send it input, which Codex's reviewer would have answered. A command with more access than this session's ${permissionModeLabel(now ?? "unknown")} takes no input.`
      : `Tether refused input from this turn to a background command that ${had}, more than this session's ${permissionModeLabel(now ?? "unknown")}.`;
    this.stream.notice(view, what, "warning");
    // A subagent takes no input: its tool call fails, and the notice says why.
    if (thread === this.nativeId) void this.steerTurn(thread, `${FROM_TETHER}${stdinRefusal(cmd?.eff.mode, now, stopped)}`).catch(() => {});
  }

  private askPerson(method: string, p: any, id: number | string, thread: string): Promise<unknown> {
    const sink = thread === this.nativeId ? this.sink : (this.stream.child(thread)?.sink ?? this.sink);
    // What Tether can't show (an MCP form, a link, a method it doesn't know): left for Codex's TUI,
    // with a card saying so. Declining from Tether is the one answer it can give.
    const child = thread !== this.nativeId;
    const ask = { ...((ASKS.has(method) && codexAsk(method, p, this.projectPath, p.itemId ? this.stream.patch(thread!, p.itemId) : undefined)) || cantShow(method, p)), ...(child ? { noReason: true } : {}) };
    const ac = new AbortController();
    const key = String(id);
    if (this.resolvedEarly.delete(key)) return Promise.resolve(undefined);
    this.asks.set(key, ac);
    return sink.request(ask, ac.signal).then(async (d) => {
      this.asks.delete(key);
      // Answered elsewhere (the TUI) or stopped: the daemon isn't waiting for this answer.
      if (ac.signal.aborted) return undefined;
      // Codex's "decline" tells the model nothing: a reason goes into the turn as a steer.
      if (ask.tool === CANT_SHOW) {
        if (method === "mcpServer/elicitation/request") return DECLINE_ELICITATION;
        throw new Error("Declined in Tether.");
      }
      // A subagent takes no input (the card offers no reason); one that came anyway is said, not lost.
      if (!d.allow && !d.interrupt && d.reason) {
        if (child) this.stream.notice(this.stream.child(thread) ?? this.stream.main, "Denied. The reason can't reach a subagent.", "warning");
        else void this.steerTurn(thread!, `${FROM_TETHER}${d.reason}`).catch(() => {});
      }
      // A plain Deny stops the main agent's turn ("cancel"). On a subagent's thread that would end
      // only the subagent's turn, and the main agent then waits on it with nothing to come (seen on
      // 0.171): the subagent is told "decline" instead, and reports back.
      return codexAnswer(method, p, child && !d.allow ? { ...d, interrupt: undefined } : d);
    });
  }

  /** requests answered elsewhere before Tether showed them (a subagent's, waiting for its spawn) */
  private resolvedEarly = new Set<string>();

  private resolved(requestId: string) {
    const ac = this.asks.get(requestId);
    if (!ac) {
      this.resolvedEarly.add(requestId);
      if (this.resolvedEarly.size > 200) this.resolvedEarly.delete(this.resolvedEarly.values().next().value!);
      return;
    }
    this.asks.delete(requestId);
    ac.abort(RESOLVED_ELSEWHERE);
  }

  private abortAll() {
    for (const ac of this.asks.values()) ac.abort();
    this.asks.clear();
  }

  // ---------------- driving ----------------

  /**
   * Starts a turn with the settings shown (`shown`, the session's as Tether shows them) pinned on
   * it: turn/start carries model, effort, approval policy, sandbox and reviewer, so the turn runs
   * exactly what's shown, whatever the thread had a moment before.
   */
  async send(text: string, attachments: Attachment[] = [], shown: StartOpts = {}, hooks?: SendHooks) {
    if (this.closed) throw new Error("This Codex session isn't connected.");
    if (this.turnRunning()) throw new Error("Codex is still working on a turn started elsewhere. Stop it first, or wait for it to finish.");
    this.sendOnWay = true;
    this.stopAsked = false;
    let pin: Awaited<ReturnType<CodexDriver["pins"]>>;
    try {
      pin = await this.pins(shown);
    } catch (e) {
      this.sendOnWay = false;
      throw e;
    }
    // Stopped before it went out: nothing goes.
    if (this.stopAsked) {
      this.sendOnWay = false;
      this.sink.state({ status: "idle" });
      throw new SendCancelled();
    }
    this.sink.state({ status: "running", error: undefined });
    try {
      this.starting = true;
      const sentAt = Date.now();
      this.pinned = { ...this.currentEff(), ...pin.eff };
      let r: any;
      try {
        if (this.credential) {
          const current: any = await this.rpc.call("thread/read", { threadId: this.nativeId, includeTurns: false });
          await this.noteBilling(current, true);
          assertCredentialCurrent(this.credential);
        }
        // Everything outgoing() would wait for is fetched first, so nothing can change between the
        // final check and the request going out.
        const skills = parseCommand(text) ? await this.skills().catch(() => []) : [];
        if (this.stopAsked || (hooks?.beforeEnqueue && !hooks.beforeEnqueue())) throw new SendCancelled();
        r = await this.outgoing(text, attachments, pin.params, skills).finally(() => setTimeout(() => (this.starting = false), 5000));
        hooks?.onEnqueued?.();
      } finally {
        // Only provisional: the turn's own turn_context says what it really runs with.
        this.pinned = undefined;
      }
      const turnId: string | undefined = r?.turn?.id;
      this.startedTurn = turnId;
      const seen = turnId ? this.turnSeen.get(turnId) : undefined;
      if (turnId && seen !== undefined && seen < sentAt) {
        // The daemon doesn't refuse turn/start on a busy thread: it put the message into a turn
        // another client had just started (a race with Codex's TUI). Said, and that turn's own
        // settings shown (with Stop when looser), never taken as what Tether pinned.
        this.stream.notice(this.stream.main, "Your message went into a turn started elsewhere a moment before. It runs with that turn's settings (shown above, with Stop when they give more access).", "warning");
        if (!this.running.has(this.nativeId)) this.running.set(this.nativeId, "turn", this.currentEff());
        void this.readTurnEff(this.nativeId, turnId, this.threadPath);
      } else if (turnId && this.running.has(this.nativeId)) {
        void this.readTurnEff(this.nativeId, turnId, this.threadPath);
      }
      this.materialized = true;
      // Stop pressed while turn/start was on its way: the turn id it needed is here now.
      if (this.stopAsked && turnId) await this.stopThread(this.nativeId, turnId).catch(() => {});
    } catch (e: any) {
      if (e instanceof SendCancelled) {
        this.sink.state({ status: "idle" });
        throw e;
      }
      const safe = new Error(this.credential?.source !== "subscription" && this.credential ? "Codex API request failed. Check the configured key, quota and connection. Nothing was sent through another source." : `Codex didn't start the turn: ${e?.message ?? e}`) as Error & { rateLimit?: { retryAt?: number } };
      const hit = rateLimitHit(e);
      if (hit) safe.rateLimit = hit;
      // Keep the turn open until LiveControl receives the rejection and its rateLimit metadata.
      // An idle transition here can race the send catch and lose the retry signal.
      if (!hit) this.sink.state({ status: "idle" });
      throw safe;
    } finally {
      this.sendOnWay = false;
      this.stopAsked = false;
    }
  }

  // ---------------- commands and skills (SPEC §9 Commands) ----------------

  /** The skills on for this folder, as the daemon has them now. */
  private async skills(): Promise<CodexSkill[]> {
    return enabledSkills(await this.rpc.call("skills/list", { cwds: [this.projectPath] }, 10_000));
  }

  async commands(): Promise<HarnessCommand[]> {
    return commandList(await this.skills());
  }

  async isCommand(text: string) {
    const c = parseCommand(text);
    if (!c) return false;
    return (await this.commands().catch(() => CODEX_BUILTINS)).some((x) => x.name === c.name);
  }

  /** The typed command as the transcript's (no item comes from Codex for it). */
  private showCommand(text: string) {
    this.sink.event({ type: "msg", msg: { id: randomUUID(), role: "user", ts: Date.now(), localCommand: true, parts: [{ type: "text", text }] } });
  }

  /**
   * What a message becomes: a "/word" reaches Codex's model as plain text, so its own commands are
   * calls, and a skill goes as a skill input beside the text. Anything else is an ordinary turn.
   */
  private async outgoing(text: string, attachments: Attachment[], pins: Record<string, unknown>, skills?: CodexSkill[]): Promise<any> {
    const threadId = this.nativeId;
    const c = parseCommand(text);
    if (c?.name === "compact") {
      this.showCommand(text);
      return this.rpc.call("thread/compact/start", { threadId });
    }
    if (c?.name === "review") {
      // Instructions come back as the turn's user message; the plain review has none.
      if (!c.args) this.showCommand(text);
      return this.rpc.call("review/start", { threadId, target: c.args ? { type: "custom", instructions: c.args } : { type: "uncommittedChanges" } });
    }
    if (c?.name === "goal") {
      this.showCommand(text);
      return this.goal(c.args);
    }
    const skill = c && (skills ?? await this.skills().catch(() => [])).find((s) => s.name === c.name);
    const items = [...input(text, attachments), ...(skill ? [{ type: "skill", name: skill.name, path: skill.path }] : [])];
    return this.rpc.call("turn/start", { threadId, input: items, ...pins });
  }

  /** the goal's status as last said, so each change shows once */
  private goalState?: string;

  /** /goal: says how it stands, or changes it. Setting an objective (or resuming) starts a turn of Codex's own. */
  private async goal(args: string) {
    const threadId = this.nativeId;
    const main = this.stream.main;
    const done = (line: string) => {
      this.stream.notice(main, line);
      this.sink.state({ status: "idle" });
    };
    const verb = args.toLowerCase();
    if (!args) {
      const goal = (await this.rpc.call("thread/goal/get", { threadId }))?.goal;
      return done(goal ? `Goal (${goal.status}): ${goal.objective}` : "No goal set. Usage: /goal <objective>");
    }
    if (verb === "clear") {
      const cleared = (await this.rpc.call("thread/goal/clear", { threadId, origin: "user" }))?.cleared;
      this.goalState = undefined;
      return done(cleared ? "Goal cleared" : "No goal set");
    }
    if (verb === "pause") {
      await this.rpc.call("thread/goal/set", { threadId, origin: "user", status: "paused" });
      return done("Goal paused");
    }
    const r = await this.rpc.call("thread/goal/set", { threadId, origin: "user", status: "active", ...(verb === "resume" ? {} : { objective: args }) });
    this.goalState = "active";
    this.stream.notice(main, `Goal set: ${r?.goal?.objective ?? args}`);
    // Codex starts the turn by itself; if it doesn't, the session isn't left working.
    setTimeout(() => {
      if (!this.closed && !this.turnRunning()) this.sink.state({ status: "idle" });
    }, 3000).unref?.();
  }

  private goalChanged(goal: any) {
    const status = goal?.status;
    if (!status || status === this.goalState) return;
    this.goalState = status;
    const said: Record<string, [string, "info" | "warning"]> = { complete: ["Goal met", "info"], blocked: ["Goal blocked", "warning"], usageLimited: ["Goal stopped at the usage limit", "warning"], budgetLimited: ["Goal stopped at its budget", "warning"] };
    if (said[status]) this.stream.notice(this.stream.main, `${said[status]![0]}: ${goal.objective}`, said[status]![1]);
  }

  /** a send is on its way to turn/start's answer, and whether Stop was pressed meanwhile */
  private sendOnWay = false;
  private stopAsked = false;
  /** the turn turn/start answered with, until it ends (its turn/started may still be on the way) */
  private startedTurn?: string;

  /** turn/start's settings for what's shown (a mode Tether can't express isn't pinned: it shows as Unknown). */
  private async pins(shown: StartOpts): Promise<{ params: Record<string, unknown>; eff: Eff }> {
    const params: Record<string, unknown> = {};
    const eff: Eff = {};
    const model = shown.model === "default" ? await this.defaultId() : shown.model;
    if (model) params.model = eff.model = model;
    if (shown.effort) params.effort = eff.effort = shown.effort;
    const m = knownMode(shown.permissionMode);
    if (m) {
      Object.assign(params, { approvalPolicy: m.approvalPolicy, sandboxPolicy: sandboxPolicy(m.sandbox), approvalsReviewer: m.reviewer ?? "user" });
      Object.assign(eff, { approvalPolicy: m.approvalPolicy, sandbox: m.sandbox, reviewer: m.reviewer ?? "user", mode: shown.permissionMode });
      // Plan mode goes with the turn too (it takes the turn's model).
      const planModel = model ?? this.current?.model;
      if (m.plan && planModel) params.collaborationMode = collaborationMode(true, planModel, shown.effort ?? this.current?.effort);
    }
    return { params, eff };
  }

  async steer(text: string, attachments: Attachment[] = []) {
    await this.steerTurn(this.nativeId, text, attachments);
  }

  private async steerTurn(threadId: string, text: string, attachments: Attachment[] = []) {
    const current = () => (threadId === this.nativeId ? this.stream.main.turnId : this.stream.child(threadId)?.turnId);
    // A turn Tether just started: the daemon says turn/started a moment later (slower when busy).
    for (let i = 0; !current() && this.starting && i < 50; i++) await Bun.sleep(100);
    const turnId = current();
    if (!turnId) throw new Error("Nothing is running to steer. Send it as a new message instead.");
    await this.rpc.call("turn/steer", { threadId, input: input(text, attachments), expectedTurnId: turnId });
  }

  /**
   * Stops the turn, and the subagents running on its settings (they outlive it otherwise), and the
   * commands they left running: interrupting a turn doesn't end a command already running in one
   * of Codex's background terminals, which would go on with the old settings.
   */
  async interrupt() {
    const turnId = this.stream.main.turnId;
    const children = new Set([...this.stream.runningChildren().map((c) => c.id), ...this.running.ids("subagent")]);
    await Promise.all([...children].map((c) => this.stopChild(c)));
    if (turnId) await this.stopThread(this.nativeId, turnId);
    else if (this.sendOnWay) this.stopAsked = true;
    else if (this.startedTurn) await this.stopThread(this.nativeId, this.startedTurn).catch(() => this.sink.state({ status: "idle" }));
    else this.sink.state({ status: "idle" });
  }

  /** A subagent's turn (asked of the daemon when not known), and what its thread left running. */
  private async stopChild(threadId: string) {
    const turnId = this.stream.child(threadId)?.turnId ?? (await this.latestTurn(threadId));
    if (turnId) await this.stopThread(threadId, turnId);
    else await this.rpc.call("thread/backgroundTerminals/clean", { threadId }, 10_000).catch(() => {});
  }

  private async latestTurn(threadId: string): Promise<string | undefined> {
    const t: any = await this.rpc.call("thread/turns/list", { threadId, limit: 1, sortDirection: "desc", itemsView: "summary" }).catch(() => undefined);
    return t?.data?.[0]?.status === "inProgress" ? t.data[0].id : undefined;
  }

  private async stopThread(threadId: string, turnId: string) {
    const items = this.stream.turnItems(threadId);
    await this.rpc.call("turn/interrupt", { threadId, turnId }).catch((e) => {
      if (threadId === this.nativeId) throw e;
    });
    // A subagent is a thread of its own: whatever it left running is its (and found again after a
    // restart, when its turn's items may not be known). On the main thread, only this turn's.
    if (threadId !== this.nativeId) await this.rpc.call("thread/backgroundTerminals/clean", { threadId }, 10_000).catch(() => {});
    else await this.endTurnCommands(threadId, items);
    if (threadId !== this.nativeId) void this.watchEnd(threadId, turnId);
  }

  /**
   * The commands the stopped turn left running in Codex's background terminals (an interrupt alone
   * doesn't end them): only those its own items started, never one from an earlier turn (a dev
   * server you started before goes on).
   */
  private async endTurnCommands(threadId: string, items: Set<string>) {
    if (!items.size) return;
    const list: any = await this.rpc.call("thread/backgroundTerminals/list", { threadId, limit: 100 }, 10_000).catch(() => undefined);
    for (const t of list?.data ?? [])
      if (t?.itemId && items.has(t.itemId) && t.processId) await this.rpc.call("thread/backgroundTerminals/terminate", { threadId, processId: t.processId }, 10_000).catch(() => {});
  }

  /**
   * A subagent's end, seen even if its events don't reach this connection (one found again after a
   * restart): its turn's status, looked at a few times.
   */
  private async watchEnd(threadId: string, turnId?: string) {
    for (let i = 0; i < 20 && this.running.has(threadId) && !this.closed; i++) {
      await Bun.sleep(this.retryMs);
      const t: any = await this.rpc.call("thread/turns/list", { threadId, limit: 1, sortDirection: "desc", itemsView: "summary" }).catch(() => undefined);
      const turn = t?.data?.[0];
      // One whose turn wasn't known: now it is, and it stays until that one ends.
      if (turn && !turnId && turn.status === "inProgress") {
        turnId = turn.id;
        this.stream.seedChildTurn(threadId, turn);
        continue;
      }
      if (turn && (turn.id !== turnId || turn.status !== "inProgress")) {
        if (!this.running.has(threadId)) return;
        this.stream.seedChildTurn(threadId, undefined);
        this.running.delete(threadId);
        this.forgetChild(threadId);
        return this.reportTurn();
      }
    }
  }

  async setModel(model: string) {
    let id = model;
    if (model === "default") {
      id = (await this.defaultId()) ?? "";
      if (!id) throw new Error("Codex didn't say which model is its default.");
    }
    this.setAlias(model === "default" ? "default" : undefined);
    await this.update({ model: id, ...this.planWith(id, this.current?.effort) }, this.current?.model === id);
  }

  async setEffort(effort: string) {
    await this.update({ effort, ...this.planWith(this.current?.model, effort) }, this.current?.effort === effort);
  }

  /** In plan mode, a new model or effort goes into the collaboration mode too (it carries its own). */
  private planWith(model: string | undefined, effort: string | undefined) {
    return planningOf(this.current?.collaborationMode) && model ? { collaborationMode: collaborationMode(true, model, effort) } : {};
  }

  async setPermissionMode(mode: string) {
    const m = knownMode(mode);
    if (!m) throw new Error(`Codex has no permission mode ${mode}.`);
    const reviewer = m.reviewer ?? "user";
    const planning = planningOf(this.current?.collaborationMode);
    const same = this.current?.approvalPolicy === m.approvalPolicy && sandboxOf(this.current?.sandboxPolicy) === m.sandbox && !sandboxExtras(this.current?.sandboxPolicy) && !customProfile(this.current?.activePermissionProfile, this.current?.sandboxPolicy) && (this.current?.approvalsReviewer ?? "user") === reviewer && planning === !!m.plan;
    // Into or out of plan mode: Codex's collaboration mode changes with the permissions.
    const model = this.current?.model;
    const collab = planning !== !!m.plan && model ? { collaborationMode: collaborationMode(!!m.plan, model, this.current?.effort) } : {};
    if (planning !== !!m.plan && !model) throw new Error("Codex hasn't said which model this thread runs, so plan mode can't change yet.");
    await this.update({ approvalPolicy: m.approvalPolicy, sandboxPolicy: sandboxPolicy(m.sandbox), approvalsReviewer: reviewer, ...collab }, same);
  }

  /** The thread's settings as the daemon last confirmed them (start, resume, thread/settings/updated). */
  private current?: any;

  /**
   * A setting change. The daemon confirms a change with thread/settings/updated (which reports it,
   * and the core then counts it applied); it says nothing when nothing changed, so a value the
   * thread already has is confirmed from what it last said.
   */
  private async update(patch: Record<string, unknown>, already: boolean) {
    await this.rpc.call("thread/settings/update", { threadId: this.nativeId, ...patch });
    if (already && this.current) this.settingsChanged(this.current);
  }

  /** Stops a subagent and those it spawned (they'd go on with its settings otherwise). */
  async stopSubagent(nativeId: string) {
    await Promise.all([nativeId, ...this.stream.descendants(nativeId)].map((id) => this.stopChild(id)));
  }

  /**
   * A message for a subagent (SPEC §6a). Codex refuses input on a subagent's own thread ("direct
   * app-server input is not allowed for multi-agent v2 sub-agents"), so the main agent is asked to
   * pass it on with its send_message tool; steering it ends its wait for the subagent.
   */
  relayMessage(nativeId: string, text: string) {
    const agent = this.stream.targetOf(nativeId);
    return `Please pass this message from the user to your running subagent ${agent} right now: call your send_message tool with target "${agent}" and the message below exactly as written, then carry on with what you were doing. Don't answer it yourself.\n\n${text}`;
  }

  /**
   * Before Codex's TUI joins: a thread with nothing on disk can't be resumed by another client, so
   * a new one gets a name (a placeholder titles ignore) to have its rollout written.
   */
  async beforeTerminal() {
    if (this.credential) {
      const current: any = await this.rpc.call("thread/read", { threadId: this.nativeId, includeTurns: false });
      await this.noteBilling(current, true);
      assertCredentialCurrent(this.credential);
    }
    if (this.materialized) return;
    await this.rpc.call("thread/name/set", { threadId: this.nativeId, name: PLACEHOLDER_NAME });
    this.materialized = true;
    this.placeholder = true;
    remember(this.nativeId, { placeholder: true });
  }

  /** The thread still carries the placeholder name (nobody named it since); kept across restarts. */
  private placeholder: boolean;

  /**
   * After the first turn: the placeholder can't be cleared (Codex refuses an empty name), so the
   * thread is named after its first message, as Tether titles an unnamed one anyway.
   */
  private async namePlaceholder() {
    this.placeholder = false;
    remember(this.nativeId, { placeholder: undefined });
    const t: any = await this.rpc.call("thread/read", { threadId: this.nativeId }).catch(() => undefined);
    const name = t?.thread?.name;
    // A first message of Tether's (a command's output) names the thread by what it is ("$ npm test").
    const first = titleText(String(t?.thread?.preview ?? "")).replace(/\s+/g, " ").trim().slice(0, 80);
    if (name === PLACEHOLDER_NAME && first) await this.rpc.call("thread/name/set", { threadId: this.nativeId, name: first }).catch(() => {});
  }

  /** A subagent runs, or a command the header speaks of (the session stays joined to say when it ends). */
  busy() {
    return this.stream.runningChildren().length > 0 || this.running.looserCommands(this.currentEff()).length > 0;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.commandTimer);
    this.abortAll();
    await this.rpc.call("thread/unsubscribe", { threadId: this.nativeId }, 5_000).catch(() => {});
    this.rpc.close();
  }

  /** Called by core only after an ordinary idle eviction or an idle credential restart. */
  async retire() {
    await retirePrivateSource(this.nativeId);
  }
}
