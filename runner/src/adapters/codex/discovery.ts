// Discovery and history from the Codex daemon's thread store (SPEC §4, §6): threads started in
// Codex's TUI, by `codex exec`, by Tether or any other client all show up, with their history.
// Read-only: listing and reading never loads a thread.

import { forkError } from "./forkGone";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { reportedAt } from "../../../../shared/labels";
import { UNKNOWN_BILLING, type Billing, type ContextUse, type Msg, type PlanUsage, type ProjectInfo, type SessionSummary } from "../../../../shared/transcript";
import { call } from "./daemon";
import { existingPrivateConnection, privateThreads, sourceProvider, sourceCredentialRevision, threadCall } from "./sources";
import type { StartOpts } from "../../core/adapter";
import { titleText } from "../../../../shared/fromTether";
import { agentName, historyMsgs } from "./items";
import { readPrivateRollout } from "./offline";
import { modeOf, sandboxOf, UNKNOWN_MODE } from "./modes";
import { remember, remembered, rememberedThreads } from "./remember";

/** Thread sources listed as sessions (Codex's default leaves out app-server clients such as Tether). */
const SOURCES = ["cli", "vscode", "exec", "appServer"];
const SUBAGENT_SOURCES = ["subAgent", "subAgentThreadSpawn", "subAgentOther", "subAgentReview", "subAgentCompact"];
/** A new thread Tether names so Codex's TUI can join it before its first turn (driver.ts): not a title. */
export const PLACEHOLDER_NAME = "New session";

const firstLine = (s: string, n = 120) => s.replace(/\s+/g, " ").trim().slice(0, n);

/** A thread's title: its name, else its first message. */
export function titleOf(t: any): string {
  const name = typeof t?.name === "string" && t.name !== PLACEHOLDER_NAME ? t.name : "";
  return name || firstLine(titleText(t?.preview ?? "")) || (t?.parentThreadId ? (agentName(t) ?? "Subagent") : "New session");
}

/** A thread as a sidebar row. */
export function summaryOf(t: any): SessionSummary {
  const parent = t.parentThreadId ?? t.source?.subAgent?.thread_spawn?.parent_thread_id;
  const role = t.agentRole ?? t.source?.subAgent?.thread_spawn?.agent_role;
  return {
    id: `codex:${t.id}`,
    harness: "codex",
    nativeId: t.id,
    projectPath: t.cwd,
    title: parent ? (agentName(t) ?? "Subagent") : titleOf(t),
    mode: "stored",
    status: "idle",
    updatedAt: (t.updatedAt ?? t.recencyAt ?? t.createdAt ?? 0) * 1000,
    ...(parent ? { parentSessionId: `codex:${parent}` } : {}),
    ...(role ? { agentType: role } : {}),
    ...(remembered(t.id)?.billing ? { billing: remembered(t.id)?.source && t.modelProvider !== sourceProvider(remembered(t.id)!.source!.source) ? UNKNOWN_BILLING : remembered(t.id)!.billing } : {}),
  };
}

/** Threads, newest first; stops paging at `since` (ms) or `max`. */
export async function listThreads(o: { cwd?: string; since?: number; max?: number; parent?: string } = {}): Promise<any[]> {
  const out: any[] = [];
  let cursor: string | null = null;
  const max = o.max ?? 2000;
  for (let page = 0; page < 40; page++) {
    const params = {
      cursor,
      limit: 100,
      sortKey: "updated_at",
      sourceKinds: o.parent ? SUBAGENT_SOURCES : SOURCES,
      ...(o.cwd ? { cwd: o.cwd } : {}),
      ...(o.parent ? { parentThreadId: o.parent } : {}),
    };
    let r: any;
    try { r = o.parent ? await threadCall(o.parent, "thread/list", params) : await call("thread/list", params); }
    catch (e) {
      if (!o.parent || !remembered(o.parent)?.source) throw e;
      const children = await Promise.all(Object.entries(rememberedThreads()).filter(([, r]) => r.source?.id === remembered(o.parent!)?.source?.id && r.parentSource).map(async ([id, r]) => (await readPrivateRollout(id, r.source!)).thread));
      return children.filter((t) => t.parentThreadId === o.parent).slice(0, max);
    }
    for (const t of r?.data ?? []) {
      if (!o.parent && (t.parentThreadId || t.ephemeral)) continue;
      if (o.since && (t.updatedAt ?? 0) * 1000 < o.since) return out;
      out.push(t);
    }
    if (!(cursor = r?.nextCursor) || out.length >= max) break;
  }
  return out.slice(0, max);
}


/** API stores remain separate; discovery combines metadata without migrating any rollout. */
async function allThreads(o: { cwd?: string; since?: number } = {}): Promise<any[]> {
  const shared = await listThreads(o);
  const privateRows = await Promise.all(privateThreads().filter(([, source]) => !o.cwd || source.projectPath === o.cwd).map(async ([id, source]) => {
    try {
      const rpc = await existingPrivateConnection(source);
      try { return (await rpc.call("thread/read", { threadId: id, includeTurns: false }))?.thread; } finally { rpc.close(); }
    } catch { return (await readPrivateRollout(id, source)).thread; }
  }));
  return [...shared, ...privateRows.filter((t) => t && (!o.since || (t.updatedAt ?? 0) * 1000 >= o.since))];
}

/**
 * Listing threads is slow on a big store (thread/list can take 10–20 s), so lists are shared: one
 * call at a time per kind of list, and the result kept a while. The runner's background discovery
 * (a `since` list) is kept for a minute; a folder list someone opened, a few seconds.
 */
const lists = new Map<string, { at: number; p: Promise<any[]> }>();
const LIST_MS = 5_000;
export const DISCOVERY_MS = 60_000;

function sharedList(key: string, maxAge: number, load: () => Promise<any[]>): Promise<any[]> {
  const had = lists.get(key);
  if (had && Date.now() - had.at < maxAge) return had.p;
  const p = load();
  lists.set(key, { at: Date.now(), p });
  p.catch(() => lists.get(key)?.p === p && lists.delete(key));
  return p;
}

export async function codexProjects(): Promise<ProjectInfo[]> {
  const threads = await sharedList("all", LIST_MS * 6, () => allThreads());
  const by = new Map<string, ProjectInfo>();
  for (const t of threads) {
    if (!t.cwd) continue;
    const p = by.get(t.cwd) ?? { path: t.cwd, name: basename(t.cwd) || t.cwd, harnesses: ["codex"], updatedAt: 0, sessions: 0 };
    p.sessions++;
    p.updatedAt = Math.max(p.updatedAt, (t.updatedAt ?? 0) * 1000);
    by.set(t.cwd, p);
  }
  return [...by.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function codexSessions(opts: { projectPath?: string; since?: number } = {}): Promise<SessionSummary[]> {
  // Discovery's `since` moves every pass; a minute-old list from a slightly earlier `since` is as good.
  const key = opts.projectPath ? `cwd:${opts.projectPath}` : opts.since ? "recent" : "all";
  const threads = await sharedList(key, opts.since && !opts.projectPath ? DISCOVERY_MS : LIST_MS, () => allThreads({ cwd: opts.projectPath, since: opts.since }));
  return threads.map(summaryOf);
}

/** Reads of one thread a moment apart (opening a session reads it for its row and its settings) share one call. */
const reads = new Map<string, { at: number; p: Promise<any | undefined> }>();
const READ_SHARE_MS = 2_000;

/** A thread's metadata (no turns); undefined when the daemon doesn't know it. */
export function readThread(nativeId: string): Promise<any | undefined> {
  const now = Date.now();
  for (const [k, v] of reads) if (now - v.at > READ_SHARE_MS) reads.delete(k);
  const had = reads.get(nativeId);
  if (had) return had.p;
  const p = readThreadNow(nativeId);
  reads.set(nativeId, { at: now, p });
  p.catch(() => reads.delete(nativeId));
  return p;
}

async function readThreadNow(nativeId: string): Promise<any | undefined> {
  try {
    return (await threadCall(nativeId, "thread/read", { threadId: nativeId, includeTurns: false }))?.thread;
  } catch (e: any) {
    const source = remembered(nativeId)?.source;
    if (source) return (await readPrivateRollout(nativeId, source)).thread;
    if (/not found|no rollout|invalid/i.test(String(e?.message))) return undefined;
    throw e;
  }
}

export async function codexSessionInfo(nativeId: string): Promise<SessionSummary | undefined> {
  const t = await readThread(nativeId);
  return t ? summaryOf(t) : undefined;
}

/** The daemon knows the thread (it stays loaded) but nothing of it is on disk: it can't be joined. */
export async function codexNoStore(nativeId: string): Promise<boolean> {
  const path = (await readThread(nativeId))?.path;
  return typeof path !== "string" || !existsSync(path);
}

export async function codexSubagents(nativeId: string): Promise<SessionSummary[]> {
  return (await listThreads({ parent: nativeId, max: 200 })).map(summaryOf);
}

/**
 * Whether a thread or a subagent under it still has a command in a background terminal. Asked of
 * the daemon without joining anything; a thread it hasn't loaded runs nothing.
 */
export async function codexBackgroundRuns(nativeId: string): Promise<boolean> {
  const queue = [nativeId];
  for (let i = 0; i < queue.length && i < 200; i++) {
    const source = remembered(queue[i]!)?.source;
    let list: any;
    try { list = await threadCall(queue[i]!, "thread/backgroundTerminals/list", { threadId: queue[i], limit: 1 }, 10_000); }
    catch { if (source && sourceCredentialRevision(source)) return true; }
    if (list?.data?.length) return true;
    queue.push(...(await listThreads({ parent: queue[i], max: 50 }).catch(() => [])).map((t) => t.id));
  }
  return false;
}

/** Every turn of a thread, oldest first, with all their items. */
export async function threadTurns(nativeId: string): Promise<any[]> {
  const turns: any[] = [];
  let cursor: string | null = null;
  try {
    for (let page = 0; page < 200; page++) {
      const r: any = await threadCall(nativeId, "thread/turns/list", { threadId: nativeId, cursor, limit: 100, sortDirection: "asc", itemsView: "full" });
      turns.push(...(r?.data ?? []));
      if (!(cursor = r?.nextCursor)) break;
    }
    return turns;
  } catch (e: any) {
    const source = remembered(nativeId)?.source;
    if (source) return (await readPrivateRollout(nativeId, source)).turns;
    // Never got a message (another client's): no turns to list.
    if (/not materialized/i.test(String(e?.message))) return [];
    // An older daemon without paging: the whole thread at once.
    if (!/method|unknown|not found/i.test(String(e?.message)) || turns.length) throw forkError(e);
    const r: any = await threadCall(nativeId, "thread/read", { threadId: nativeId, includeTurns: true });
    return r?.thread?.turns ?? [];
  }
}

export async function codexHistory(nativeId: string, projectPath: string): Promise<Msg[]> {
  const t = await readThread(nativeId);
  if (!t) return [];
  return historyMsgs(await threadTurns(nativeId), t.cwd ?? projectPath, t.model ?? undefined);
}

/** How often a watched stored thread's rollout file is checked for changes. */
const WATCH_MS = 1000;

/** Calls onChange with the whole transcript when the thread's rollout file changes. */
export function watchThread(nativeId: string, projectPath: string, onChange: (msgs: Msg[]) => void, read = codexHistory): () => void {
  let stopped = false;
  let path: string | undefined;
  let last: string | undefined;
  let busy = false;
  const check = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      path ??= (await readThread(nativeId).catch(() => undefined))?.path ?? undefined;
      const s = path ? await stat(path).catch(() => undefined) : undefined;
      const stamp = s ? `${s.size}:${s.mtimeMs}` : "";
      if (last !== undefined && stamp !== last) {
        const msgs = await read(nativeId, projectPath).catch(() => undefined);
        if (msgs && !stopped) onChange(msgs);
      }
      last = stamp;
    } finally {
      busy = false;
    }
  };
  void check();
  const t = setInterval(check, WATCH_MS);
  t.unref?.();
  return () => {
    stopped = true;
    clearInterval(t);
  };
}

/**
 * A thread's settings as its rollout last recorded them (its newest turn_context): model, effort,
 * approval policy and sandbox. Undefined fields: not recorded (a thread with no turn yet).
 */
export interface RolloutSettings {
  /** a turn_context was found */
  found?: boolean;
  model?: string;
  effort?: string;
  approvalPolicy?: string;
  sandbox?: string;
  reviewer?: string;
  /** the mode id these make (modes.ts modeOf: a preset, a combination, "…@codex-reviews", "custom") */
  mode?: string;
  at?: number;
}

export function rolloutSettings(text: string): RolloutSettings {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (!l.includes('"turn_context"')) continue;
    try {
      const m = JSON.parse(l);
      if (m?.type !== "turn_context") continue;
      const p = m.payload ?? {};
      const at = Date.parse(m.timestamp ?? "");
      const mode = modeOf(p.approval_policy, p.sandbox_policy, p.approvals_reviewer, p.active_permission_profile, p.collaboration_mode);
      return {
        found: true,
        ...(Number.isFinite(at) ? { at } : {}),
        ...(typeof p.model === "string" ? { model: p.model } : {}),
        ...(typeof p.effort === "string" ? { effort: p.effort } : {}),
        ...(typeof p.approval_policy === "string" ? { approvalPolicy: p.approval_policy } : {}),
        ...(sandboxOf(p.sandbox_policy) ? { sandbox: sandboxOf(p.sandbox_policy) } : {}),
        ...(typeof p.approvals_reviewer === "string" ? { reviewer: p.approvals_reviewer } : {}),
        ...(mode ? { mode } : {}),
      };
    } catch {}
  }
  return {};
}

/** How much of a rollout's end is read for its settings. */
const SETTINGS_TAIL = 2_000_000;

/** A stored thread's own settings (its rollout, else its metadata). */
export async function threadSettings(nativeId: string): Promise<StartOpts | undefined> {
  const t = await readThread(nativeId);
  if (!t) return undefined;
  const r = await rolloutOf(t);
  // Changed (and confirmed) while Tether was on it, after its last turn: that's newer than the rollout.
  const applied = remembered(nativeId)?.applied;
  if (applied && (!r.at || applied.at > r.at)) {
    const { at: _, ...rest } = applied;
    return { ...rest, permissionMode: rest.permissionMode ?? UNKNOWN_MODE };
  }
  if (r.found) {
    // Its first turn recorded them: what Tether remembered from its start isn't needed any more.
    if (remembered(nativeId)?.start) remember(nativeId, { start: undefined });
    const model = r.model ?? t.model ?? undefined;
    const effort = r.effort ?? t.reasoningEffort ?? undefined;
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), permissionMode: r.mode ?? UNKNOWN_MODE };
  }
  // No turn yet: what Tether started it with, if Tether did; else not known (never Codex's config,
  // which may not be what the thread has).
  const start = remembered(nativeId)?.start ?? {};
  const model = start.model ?? t.model ?? undefined;
  const effort = start.effort ?? t.reasoningEffort ?? undefined;
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), permissionMode: start.permissionMode ?? UNKNOWN_MODE };
}

/**
 * The context a usage report says: the last request's total, which after a compaction is what's
 * left (the daemon reports it with no input tokens). The cumulative total is spend, not context.
 */
export function reportedContext(used: unknown, total: unknown): ContextUse | undefined {
  return typeof used === "number" && typeof total === "number" && used > 0 && total >= used ? { used, total } : undefined;
}

/** Plan limits from a RateLimitSnapshot (a sparse update may lack a window): by the window's length, not its slot. */
export function reportedPlan(limits: any): PlanUsage | undefined {
  const plan: PlanUsage = {};
  for (const w of [limits?.primary, limits?.secondary]) {
    if (typeof w?.usedPercent !== "number") continue;
    const window = { percent: w.usedPercent, ...(typeof w.resetsAt === "number" ? { resetsAt: w.resetsAt * 1000 } : {}) };
    if (w.windowDurationMins === 300) plan.fiveHour = window;
    if (w.windowDurationMins === 10080) plan.week = window;
    if (w.windowDurationMins === 43200) plan.month = window;
  }
  return plan.fiveHour || plan.week || plan.month ? plan : undefined;
}

/**
 * What a thread draws from: its model provider, then for OpenAI's own the account signed in to the
 * daemon. A daemon with a key only in its environment reports no account (and doesn't use the key).
 */
export function codexBilling(provider: unknown, account?: any): Billing {
  if (typeof provider !== "string" || !provider) return UNKNOWN_BILLING;
  if (provider !== "openai") return { kind: "provider", label: PROVIDER_LABELS[provider] ?? provider };
  if (account?.type === "chatgpt") return { kind: "plan", label: "ChatGPT plan" };
  if (account?.type === "apiKey") return { kind: "apiKey", label: "OpenAI API key" };
  return UNKNOWN_BILLING;
}
const PROVIDER_LABELS: Record<string, string> = { azure: "Azure", "amazon-bedrock": "Amazon Bedrock", ollama: "Ollama", lmstudio: "LM Studio" };

/**
 * A stored thread: the daemon keeps each thread's provider; which OpenAI account a start used, only
 * Tether's record of it says (the driver's, remembered).
 */
export async function codexStoredBilling(nativeId: string): Promise<Billing> {
  const provider = (await readThread(nativeId))?.modelProvider;
  const source = remembered(nativeId)?.source;
  if (source) return provider === sourceProvider(source.source) ? remembered(nativeId)?.billing ?? UNKNOWN_BILLING : UNKNOWN_BILLING;
  if (typeof provider === "string" && provider && provider !== "openai") return codexBilling(provider);
  return (provider && remembered(nativeId)?.billing) || UNKNOWN_BILLING;
}

const PLAN_MS = 60_000;
let planRead: { at: number; p: Promise<PlanUsage | undefined> } | undefined;

/** The account's plan limits, from the daemon (no model turn): all it has, so a window gone is cleared. Undefined: an account without them. */
export function codexPlan(): Promise<PlanUsage | undefined> {
  if (!planRead || Date.now() - planRead.at > PLAN_MS) planRead = { at: Date.now(), p: call("account/rateLimits/read", { excludeResetCreditDetails: true }).then((r: any) => { const plan = reportedPlan(r?.rateLimits); return plan && reportedAt({ ...plan, complete: true }); }, () => undefined) };
  return planRead.p;
}

/** The context in a rollout's newest token_count (some carry only rate limits: `info` is null). */
export function rolloutContext(text: string): ContextUse | undefined {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]!.includes('"token_count"')) continue;
    try {
      const m = JSON.parse(lines[i]!);
      const info = m?.type === "event_msg" && m.payload?.type === "token_count" ? m.payload.info : undefined;
      if (info) return reportedContext(info.last_token_usage?.total_tokens, info.model_context_window);
    } catch {}
  }
  return undefined;
}

/** A stored thread's context: its rollout's end, then the whole file. */
export async function codexStoredContext(nativeId: string): Promise<ContextUse | undefined> {
  const path = (await readThread(nativeId))?.path;
  if (typeof path !== "string") return undefined;
  const f = Bun.file(path);
  return rolloutContext(await rolloutText(path)) ?? (f.size > SETTINGS_TAIL ? rolloutContext(await f.text().catch(() => "")) : undefined);
}

/** A rollout's end (where its newest turn_context is). */
export async function rolloutText(path: unknown): Promise<string> {
  if (typeof path !== "string") return "";
  const f = Bun.file(path);
  return f.slice(Math.max(0, f.size - SETTINGS_TAIL)).text().catch(() => "");
}

/**
 * The settings one turn started with, from the thread's rollout: its end first, then the whole file
 * (a long turn may have pushed its turn_context far back). Undefined: not there (yet).
 */
export async function turnContextOf(path: unknown, turnId: string): Promise<RolloutSettings | undefined> {
  if (typeof path !== "string" || !turnId) return undefined;
  const f = Bun.file(path);
  const size = f.size;
  const tail = turnContext(await f.slice(Math.max(0, size - SETTINGS_TAIL)).text().catch(() => ""), turnId);
  if (tail || size <= SETTINGS_TAIL) return tail;
  if (size > ROLLOUT_MAX) return undefined;
  return turnContext(await f.text().catch(() => ""), turnId);
}

/** Rollouts larger than this aren't read whole (the turn then shows as Unknown: fail closed). */
const ROLLOUT_MAX = 256 * 1024 * 1024;

/** The settings one turn started with: its turn_context (undefined: not in this text). */
export function turnContext(text: string, turnId: string): RolloutSettings | undefined {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (!l.includes('"turn_context"') || !l.includes(turnId)) continue;
    try {
      const m = JSON.parse(l);
      if (m?.type === "turn_context" && m.payload?.turn_id === turnId) return rolloutSettings(l);
    } catch {}
  }
  return undefined;
}

/**
 * The settings of the turn that started a command in a background terminal, which keeps them after
 * its turn ends: the turn_context before the command's line. Undefined: not there (yet).
 */
export async function itemContextOf(path: unknown, itemId: string | undefined, processId?: string): Promise<RolloutSettings | undefined> {
  if (typeof path !== "string" || (!itemId && !processId)) return undefined;
  const f = Bun.file(path);
  if (f.size > ROLLOUT_MAX) return undefined;
  const text = await f.text().catch(() => "");
  // A running command's item isn't in the rollout yet (it's written when the command ends): its
  // process id is, in the tool output that said it started.
  let at = itemId ? text.indexOf(`"${itemId}"`) : -1;
  if (at < 0 && processId) at = commandStart(text, processId);
  if (at < 0) return undefined;
  const ctx = rolloutSettings(text.slice(0, at));
  return ctx.found ? ctx : undefined;
}

/**
 * Where a process's tool output says it started: the newest output naming its session id that isn't
 * write_stdin's. A later turn polling or typing into the process names the same id, with the
 * settings of that later turn. -1: not found, which reads as unknown (fail closed).
 */
function commandStart(text: string, processId: string): number {
  const id = new RegExp(`session[ _]id[^0-9A-Za-z]{0,6}${processId.replace(/[^0-9A-Za-z-]/g, "")}(?![0-9A-Za-z-])`, "i");
  let end = text.length;
  while (end > 0) {
    const from = text.lastIndexOf("\n", end - 1) + 1;
    const line = text.slice(from, end);
    end = from - 1;
    if (!line.includes("_output") || !id.test(line)) continue;
    const callId = /"call_id":"([^"]+)"/.exec(line)?.[1];
    const at = callId ? text.indexOf(`"call_id":"${callId}"`) : -1;
    const call = at >= 0 ? text.slice(text.lastIndexOf("\n", at) + 1, text.indexOf("\n", at)) : "";
    if (!(call.includes("write_stdin") && !call.includes("exec_command"))) return from;
  }
  return -1;
}

/** A thread's settings as its rollout records them: its end first, then the whole file (a long turn may have pushed them far back). */
async function rolloutOf(t: any): Promise<RolloutSettings> {
  if (typeof t?.path !== "string") return {};
  const f = Bun.file(t.path);
  const tail = rolloutSettings(await f.slice(Math.max(0, f.size - SETTINGS_TAIL)).text().catch(() => ""));
  if (tail.found || f.size <= SETTINGS_TAIL || f.size > ROLLOUT_MAX) return tail;
  return rolloutSettings(await f.text().catch(() => ""));
}

/** Whether a thread's first turn has recorded its settings. */
export async function hasTurnContext(t: any): Promise<boolean> {
  return !!(await rolloutOf(t)).found;
}

/** Forget the cached thread list (a thread was created). */
export function dropCache() {
  lists.clear();
}
