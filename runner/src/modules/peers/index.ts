// Sessions talking to each other (SPEC §9a). Every agent gets Tether's MCP server (mcp.ts) with four
// tools: list the other sessions, send one a message, ask one and wait for its answer, and send a
// note to all. A message goes through the target's queue like any other (core/queue.ts): it never
// steers, waits for a running turn, obeys holds and survives restarts; it starts with a marker
// (shared/fromTether.ts) so the transcript shows who wrote it. Nothing asks the person; loops are
// capped instead (caps.ts).
//
// The same server carries Tether's instructions for every session it runs (instructions.ts).

import { dirname, join } from "node:path";
import { markTitle, parseSessionMessage, peerHops, peerVia, sessionMessage } from "../../../../shared/fromTether";
import { MESSAGE_TEXT_MAX } from "../../../../shared/limits";
import { matching, NOTIFY_PERSON, PEER_SERVER, PEER_TOOLS, reachable, statusWord } from "../../../../shared/peers";
import { hasHidden, isMacPeer, isPeerOff, MAC_CLOUD_ID, MAC_RUNNER_ID, oneLine, PEER_OFF, peerAccessOf, peerOffOn, remoteId, splitRemote, type PeerAccess, type PeerLinkOp, type PeerRunner, type PeerStartRequest } from "../../../../shared/peerLink";
import { isSubscriptionSource } from "../../../../shared/credentials";
import { runnerSettings } from "../../core/runnerSettings";
import { sessionInstructions } from "./instructions";
import { AGENT_NAMES, HARNESS_LABELS, type HarnessId, type Msg, type SessionSummary } from "../../../../shared/transcript";
import { LEVELS, type Level } from "../../../../shared/move";
import { worktreeArg } from "../../../../shared/worktree";
import { LEVEL_WORDS, levelOf } from "../../core/permissionLevel";
import type { Module, ModuleContext, SessionLook } from "..";
import { BROADCAST_MAX, MAX_HOPS, PeerCaps } from "./caps";
import { APPROVAL_MS, PROMPT_MAX, StartApprovals } from "./approvals";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { peerSecret, peerToken, PeerSocket, type PeerAnswer, type PeerCall } from "./server";
import { ASK_DEFAULT_MIN, ASK_MAX_MIN } from "./tools";
import { Children, DEPTH_MAX, MAX_REPORTS } from "./children";

/** A session another computer can message, as `list` sends it. */
interface RemoteRow {
  id: string;
  title: string;
  harness: string;
  projectPath: string;
  status: string;
  updatedAt: number;
}

/** How long another computer's list, and its answer to a tether_send, may take. */
const LIST_MS = 8_000;
const SEND_MS = 30_000;

/** How much of an answer an ask returns. */
export const ANSWER_MAX = 20_000;

const folderOf = (p: string) => p.replace(/\/+$/, "").split("/").pop() || p;
const ago = (t: number, now: number) => {
  const m = Math.round((now - t) / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 48 * 60 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};
const textOf = (m: Msg) =>
  m.parts
    .filter((p) => p.type === "text")
    .map((p) => (p as { text: string }).text)
    .join("\n")
    .trim();

/**
 * The answer to a question from `asker` in a transcript: the last assistant text after the newest
 * message from it, cut at ANSWER_MAX.
 */
export function answerIn(msgs: Msg[], asker: string, target: string): string | undefined {
  let from = msgs.length - 1;
  while (from >= 0 && !(msgs[from]!.role === "user" && msgs[from]!.origin?.sessionId === asker)) from--;
  let answer: string | undefined;
  for (let i = from + 1; i < msgs.length; i++) if (msgs[i]!.role === "assistant" && textOf(msgs[i]!)) answer = textOf(msgs[i]!);
  if (answer === undefined) return undefined;
  return answer.length > ANSWER_MAX ? `${answer.slice(0, ANSWER_MAX)}\n… (truncated: open session ${target} for the rest)` : answer;
}

/** A session started on another computer (tether_start with `computer`): its reports come back to `parent`. */
interface AwayChild {
  parent: string;
  hops: number;
  reports: number;
}
/** How many of those are remembered. */
const AWAY_MAX = 500;
/** How long tether_start waits for another computer: the person's answer, and a little. */
const START_MS = APPROVAL_MS + 2 * 60_000;

/** A question waiting for its answer. */
interface Ask {
  from: string;
  to: string;
  msgId: string;
  /** it went out to the target: its next turn end is the answer */
  delivered: boolean;
  done: (a: PeerAnswer) => void;
}

export class Peers {
  readonly caps: PeerCaps;
  /** sessions agents started (tether_start) */
  readonly children: Children;
  private asks: Ask[] = [];

  /** starts agents on other computers asked for here, waiting for the person */
  readonly approvals: StartApprovals;
  /** sessions here started on other computers: `<id>@<runner>` → who started it (only their reports are taken) */
  private away: Record<string, AwayChild> = {};
  private awayFile?: string;

  constructor(
    private ctx: Pick<ModuleContext, "sessions" | "session" | "log" | "hiddenFolder"> & Partial<Pick<ModuleContext, "peerLink" | "runnerId" | "notifyApp" | "notifyAppVia" | "runnerInfo" | "cloudApp" | "upstreamIdentity">> & { notifyPerson?: (sessionId: string, message: string) => void } & { ops?: Pick<ModuleContext["ops"], "call">; dataDir?: string; peerAccess?: () => PeerAccess; approvalMs?: number } & Pick<ConstructorParameters<typeof Children>[0], "worktreeCleaned" | "worktreeKeeps">,
    now: () => number = Date.now,
  ) {
    this.caps = new PeerCaps(now);
    this.children = new Children(ctx);
    this.children.reportAway = (r) => this.reportAway(r);
    this.now = now;
    this.approvals = new StartApprovals({
      changed: () => ctx.runnerInfo?.changed(),
      notify: (upstream, r) => {
        const n = {
          kind: "request" as const,
          title: r.relayed
            ? `An agent on ${r.fromRunner.name}, passing on a request from ${r.origin?.name ?? "another computer"}, asks to start a session`
            : `An agent on ${r.fromRunner.name} asks to start a session`,
          body: `${HARNESS_LABELS[r.harness as HarnessId] ?? r.harness} in ${r.folder}: ${r.prompt.replace(/\s+/g, " ").slice(0, 140)}`,
          tag: `peer-start-${r.id}`,
          // The window shows the request itself while it's in front: only a notification when it isn't.
          viewed: true,
        };
        // Every server shows the request, so every one hears of it: one that came through the web app
        // must still reach the Mac's window (whose bridge passes on no notice of the Mac's own). The
        // desktop app shows one per runner and tag, and a server that shows no notices drops it.
        if (ctx.notifyApp) ctx.notifyApp(n);
        else ctx.notifyAppVia?.(upstream, n);
      },
      now,
      ...(ctx.approvalMs ? { ms: ctx.approvalMs } : {}),
    });
    // Starts asked for from other computers, waiting for the person: all of them, in every server's
    // hello (each shows them to the runner's owners only), whichever server each came through.
    this.offInfo = ctx.runnerInfo?.add(() => {
      const list = this.approvals.list();
      return list.length ? { peerStarts: list } : {};
    });
    // A computer gone from the link takes back what it asked for: nobody would hear the answer.
    this.offRunners = ctx.peerLink?.onRunners(() => this.approvals.prune((runner, upstream) => !!ctx.peerLink?.reachableVia(runner, upstream)));
    if (ctx.dataDir) {
      this.awayFile = join(ctx.dataDir, "away-children.json");
      try {
        if (existsSync(this.awayFile)) {
          const v = JSON.parse(readFileSync(this.awayFile, "utf8"));
          if (v && typeof v === "object" && !Array.isArray(v)) this.away = v;
        }
      } catch (e) {
        ctx.log(`peers: couldn't read ${this.awayFile}: ${(e as Error).message}`);
      }
    }
  }
  private now: () => number;
  private offRunners?: () => void;
  private offInfo?: () => void;

  /** What server `upstream` knows this runner by (a cloud upstream's own id, core/upstreams.ts), for the names it sends there. */
  private idVia(upstream: string): string {
    return this.ctx.upstreamIdentity?.(upstream).runnerId ?? this.ctx.runnerId ?? "";
  }

  /** Stops: what waits for the person is withdrawn. */
  stop() {
    this.offRunners?.();
    this.offInfo?.();
    this.approvals.stop();
  }

  /** What agents on other computers may do here (Settings → Runners): its setting, else nothing. */
  access(): PeerAccess {
    return this.ctx.peerAccess?.() ?? peerAccessOf(runnerSettings().peerAccess);
  }

  private saveAway() {
    // The newest AWAY_MAX only: an old one's reports stopped long ago.
    const keys = Object.keys(this.away);
    for (const k of keys.slice(0, Math.max(0, keys.length - AWAY_MAX))) delete this.away[k];
    if (!this.awayFile) return;
    try {
      mkdirSync(dirname(this.awayFile), { recursive: true });
      writeFileSync(`${this.awayFile}.tmp`, JSON.stringify(this.away));
      renameSync(`${this.awayFile}.tmp`, this.awayFile);
    } catch (e) {
      this.ctx.log(`peers: couldn't save ${this.awayFile}: ${(e as Error).message}`);
    }
  }

  // ---------------- events ----------------

  /**
   * A message left a queue (core event queueGone). One from another session starts a turn with the
   * hops its hint carries (so a message queued before a restart keeps them).
   */
  queueGone(sessionId: string, msgId: string, how: "sent" | "cancelled", text = "") {
    if (how === "sent") this.children.queueGone(sessionId, text);
    const peer = parseSessionMessage(text);
    // A chain that came from another computer stays marked as one (its sender is <id>@<runner>, or its hint says so).
    if (peer && how === "sent") this.caps.turnFrom(sessionId, { hops: peerHops(text) ?? 1, ...(peer.all ? { broadcast: true } : {}), ...(peer.sessionId.includes("@") ? { via: true, viaRunner: splitRemote(peer.sessionId).runner } : peerVia(text) ? { via: true } : {}) });
    const ask = this.asks.find((a) => a.msgId === msgId);
    if (!ask) return;
    if (how === "sent") ask.delivered = true;
    else this.finish(ask, { text: `Not delivered: the person removed your question from ${this.name(ask.to)}'s queue.`, isError: true });
  }

  /** A message in a transcript: one the person (or Tether) sent starts a fresh chain. */
  message(sessionId: string, msg: Msg) {
    this.children.message(sessionId, msg);
    if (msg.role !== "user" || msg.origin?.kind === "session") return;
    if (msg.origin && msg.origin.kind !== "tether" && msg.origin.kind !== "shell") return;
    this.caps.turnFrom(sessionId);
  }

  /** A turn ended: the oldest delivered question to that session has its answer. */
  async turnEnded(sessionId: string, error?: string, stopped?: boolean) {
    // Whatever starts its next turn says where that one comes from.
    const via = this.caps.viaFrom(sessionId);
    this.caps.turnFrom(sessionId);
    const ask = this.asks.find((a) => a.to === sessionId && a.delivered);
    // A session an agent started reports its turn to it, unless an ask took this turn's answer.
    await this.children.turnEnded(sessionId, error, stopped, !!ask, via);
    if (!ask) return;
    if (stopped) return this.finish(ask, { text: `The person stopped ${this.who(sessionId)}'s turn before it answered.`, isError: true });
    if (error) return this.finish(ask, { text: `${this.who(sessionId)}'s turn failed: ${error}`, isError: true });
    const msgs = await this.ctx.sessions.recent(sessionId, 60).catch(() => [] as Msg[]);
    const answer = answerIn(msgs, ask.from, sessionId);
    this.finish(ask, answer ? { text: `${this.who(sessionId)} answered:\n\n${answer}` } : { text: `${this.who(sessionId)} ended its turn without a written answer.` });
  }

  private finish(ask: Ask, a: PeerAnswer) {
    this.asks = this.asks.filter((x) => x !== ask);
    ask.done(a);
  }

  // ---------------- tools ----------------

  async call(c: PeerCall): Promise<PeerAnswer> {
    const from = this.root(c.from);
    const a = c.args;
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    switch (c.tool) {
      case PEER_TOOLS.sessions:
        return { text: await this.list(from, str(a.project), str(a.query)) };
      case PEER_TOOLS.send:
        return this.send(from, str(a.to), str(a.text));
      case PEER_TOOLS.ask:
        return this.ask(from, str(a.to), str(a.text), Number(a.timeout_minutes) || ASK_DEFAULT_MIN, c.signal);
      case PEER_TOOLS.start:
        return this.start(from, a, c.signal);
      case PEER_TOOLS.models:
        return this.children.models(str(a.harness));
      case PEER_TOOLS.archive:
        return this.children.archive(from, str(a.to));
      case PEER_TOOLS.broadcast:
        return this.broadcastFrom(from, str(a.text), { project: str(a.project), status: str(a.status), scope: str(a.scope) });
      case NOTIFY_PERSON: {
        const message = str(a.message).trim();
        if (!message) return { text: "The message is empty.", isError: true };
        if (message.length > 500) return { text: "That's too long for a notification: one short sentence.", isError: true };
        if (!this.ctx.notifyPerson) return { text: "Notifications are off on this computer. Say it in your reply instead.", isError: true };
        this.ctx.notifyPerson(from, message);
        return { text: "Sent. Tether on the person's Mac shows it as a notification if it's open; it isn't saved anywhere else, so say anything they need later in your reply too." };
      }
      default:
        return { text: `There's no tool ${c.tool}.`, isError: true };
    }
  }

  /** A subagent speaks for its main session. */
  rootOf(id: string): string {
    return this.root(id);
  }

  private root(id: string): string {
    let s = this.ctx.session(id);
    for (let i = 0; i < 5 && s?.summary.parentSessionId; i++) {
      id = s.summary.parentSessionId;
      s = this.ctx.session(id);
    }
    return id;
  }

  private name(id: string) {
    const t = this.ctx.session(id)?.summary.title;
    return t ? `"${markTitle(t)}"` : id;
  }

  /**
   * `"<title>" (<id>)`: how an answer names the session a message reached, which the transcript's
   * tool card reads (shared/peers.ts peerTarget). Only once it reached it.
   */
  private who(id: string, title = this.ctx.session(id)?.summary.title ?? "") {
    return `"${markTitle(title)}" (${id})`;
  }

  /** Whether a message can reach `s`: listed, not archived, not a subagent, not in a hidden folder. */
  private reaches(s: SessionSummary) {
    // A side chat (SPEC §16a) is reached through its session's panel only. A hidden folder's
    // (TETHER_HIDE_PROJECTS, the removed Home agent's old chats) is out of the lists, so out of reach.
    return reachable(s) && !s.sideOf && !this.ctx.hiddenFolder?.(s.projectPath);
  }

  /** The sessions the lists show (recent ones and every live one) that `from` can message. */
  private others(from: string): SessionSummary[] {
    return this.ctx.sessions.list().filter((s) => this.reaches(s) && s.id !== from);
  }

  private inProject(s: SessionSummary, project: string) {
    const p = project.trim().replace(/\/+$/, "");
    return !p || s.projectPath === p || folderOf(s.projectPath) === p || s.projectPath.endsWith(`/${p.replace(/^~\//, "")}`);
  }

  private async list(from: string, project: string, query: string): Promise<string> {
    const rows = this.rows(from, project, query);
    const now = this.now();
    const line = (r: RemoteRow, id = r.id) => `- ${id} · "${markTitle(r.title)}" · ${HARNESS_LABELS[r.harness as HarnessId] ?? r.harness} · ${r.projectPath} · ${r.status} · ${ago(r.updatedAt, now)}`;
    const more = (n: number) => (n > 50 ? [`… and ${n - 50} more: narrow it with project or query.`] : []);
    const local = [...rows.slice(0, 50).map((r) => line(r)), ...more(rows.length)];
    const others = this.ctx.peerLink?.runners ?? [];
    if (!others.length) return local.length ? local.join("\n") : project || query.trim() ? "No other session matches." : "There are no other sessions.";
    // The person's other computers (while Tether on the Mac is open): asked at once, each briefly.
    const remote = await Promise.all(
      others.map(async (r) => {
        try {
          const got = (await this.ctx.peerLink!.request(r.id, "list", { project, query }, LIST_MS)) as { rows?: RemoteRow[]; more?: number };
          const list = Array.isArray(got?.rows) ? got.rows : [];
          return [`On ${r.name} (@${r.id}):`, ...(list.length ? list.map((x) => line(x, remoteId(x.id, r.id))) : ["  (no session matches)"]), ...more(got?.more ?? 0)];
        } catch (e) {
          // Off there (the default): said plainly, with where the person turns it on.
          if (isPeerOff((e as Error).message)) return [`On ${r.name} (@${r.id}): cross-computer access is off there, so its sessions aren't listed. The person can turn it on in Tether on their Mac: Settings → Runners → ${r.name}.`];
          return [`On ${r.name} (@${r.id}): couldn't list its sessions (${(e as Error).message})`];
        }
      }),
    );
    return [`On this computer:`, ...(local.length ? local : ["  (no other session matches)"]), ...remote.flat()].join("\n");
  }

  /** The sessions `from` (here, or on another computer: "") can message, as rows, newest first. */
  private rows(from: string, project: string, query: string): RemoteRow[] {
    const q = query.trim().toLowerCase();
    return this.others(from)
      .filter((s) => this.inProject(s, project) && (!q || s.title.toLowerCase().includes(q)))
      .map((s) => ({ id: s.id, title: s.title, harness: s.harness, projectPath: s.projectPath, status: s.mode === "terminal" ? "in its terminal" : statusWord(s), updatedAt: s.updatedAt }));
  }

  /**
   * The session `to` names: an id (any session's, older than the lists too), or a title that only
   * one listed session has.
   */
  private async target(from: string, to: string): Promise<SessionSummary> {
    const t = to.trim();
    if (!t) throw new Error("Say which session: `to` is its id or title.");
    if (t === from) throw new Error("That's this session. Message another one.");
    const all = this.others(from);
    const byId = all.find((s) => s.id === t);
    if (byId) return byId;
    if (/^[a-z]+:[\w.-]+$/.test(t)) {
      const s = (await this.ctx.sessions.open(t).catch(() => undefined))?.summary;
      if (s && this.reaches(s)) return s;
      if (s) throw new Error(`Session ${t} can't be messaged (archived sessions, subagents and sessions in hidden folders can't be).`);
    }
    const lower = t.toLowerCase();
    for (const pick of [(s: SessionSummary) => s.title.toLowerCase() === lower, (s: SessionSummary) => s.title.toLowerCase().includes(lower)]) {
      const found = all.filter(pick);
      if (found.length === 1) return found[0]!;
      if (found.length > 1) throw new Error(`${found.length} sessions match "${t}": ${found.slice(0, 8).map((s) => `${s.id} ("${markTitle(s.title)}")`).join(", ")}. Use its id.`);
    }
    throw new Error(`There's no session "${markTitle(t)}" to message (archived sessions, subagents and sessions in hidden folders can't be). tether_sessions lists them.`);
  }

  /** Who sends: its title, and its permission level (unknown: the strictest). */
  private async sender(from: string): Promise<{ id: string; title: string; level: Level }> {
    const s = this.ctx.session(from) ?? (await this.ctx.sessions.open(from).catch(() => undefined));
    return { id: from, title: s?.summary.title || "Untitled", level: this.level(s) ?? LEVELS.readOnly };
  }

  /** How far a session's mode lets its agent go without asking (core/permissionLevel.ts), if known. */
  private level(s: SessionLook | undefined): Level | undefined {
    if (!s) return undefined;
    return levelOf(this.ctx.sessions.adapters().find((a) => a.id === s.summary.harness), s.state.permissionMode);
  }

  /** The hint the receiving agent reads: what it's for, and the sender's permissions. */
  private hint(me: { level: Level }, text: string) {
    return `${text} The sender's permissions: ${LEVEL_WORDS[me.level]}.`;
  }

  /** A cap hit: the tool says why, and the sender's transcript shows it. */
  private refused(from: string, why: string, what = "a message to another session"): PeerAnswer {
    void this.ctx.sessions
      .notice(from, { id: `n-peers-${this.now()}-${Math.random().toString(36).slice(2, 6)}`, role: "notice", level: "warning", ts: this.now(), parts: [{ type: "text", text: `Tether held back ${what}: ${why}` }] })
      .catch(() => {});
    return { text: why, isError: true };
  }

  private checkText(text: string) {
    if (!text.trim()) throw new Error("The message is empty.");
    if (text.length > MESSAGE_TEXT_MAX) throw new Error("That message is too long.");
  }

  /**
   * tether_send or tether_ask to a session on another of the person's computers (`<id>@<runner>`):
   * this side's caps, then the other runner checks the rest (it can be reached, the permissions,
   * its own caps) and queues it (fromRemote).
   */
  private async toRemote(from: string, to: string, text: string, ask: boolean, minutes: number, signal?: AbortSignal): Promise<PeerAnswer> {
    const { sessionId, runner: name } = splitRemote(to);
    const runner = name ? this.ctx.peerLink?.find(name) : undefined;
    if (!runner || !this.ctx.runnerId)
      return { text: `There's no computer "${name}" to reach: sessions on other computers can be messaged only while Tether on the person's Mac is open and that computer is connected. tether_sessions lists the ones you can reach.`, isError: true };
    const target = remoteId(sessionId, runner.id);
    const why = this.caps.check(from, target, ask ? "ask" : "send");
    if (why) return this.refused(from, why);
    const hops = this.caps.hopsFrom(from);
    const undo = this.caps.count(from);
    const close = ask ? this.caps.open(from, target) : () => {};
    const me = await this.sender(from);
    const wait = Math.min(Math.max(minutes || ASK_DEFAULT_MIN, 1), ASK_MAX_MIN) * 60_000;
    // This computer at Nothing takes no tether_send back: the other side is told, so it doesn't try.
    const replies = this.access() !== "none";
    const asked = this.ctx.peerLink!.request(runner.id, "deliver", (via) => ({ to: sessionId, text, ask, minutes: wait / 60_000, hops, from: { id: remoteId(from, this.idVia(via)), title: me.title, level: me.level }, ...(replies ? {} : { replies: false }) }), ask ? wait + 60_000 : SEND_MS);
    const stopped = new Promise<"stopped">((resolve) => signal?.addEventListener("abort", () => resolve("stopped")));
    try {
      const r = (await Promise.race([asked, stopped])) as "stopped" | { who?: string; where?: string; text?: string; isError?: boolean; refused?: boolean };
      if (r === "stopped") return { text: "Stopped waiting.", isError: true };
      // The other runner names the session as it knows it: here it is <id>@<runner> (the transcript's card links to it).
      const here = (t?: string) => t?.replace(`(${sessionId})`, `(${target})`);
      if (r.refused) {
        undo();
        return this.refused(from, here(r.text) ?? "The other computer refused it.");
      }
      const noReplies = replies ? "" : ` It can't answer with tether_send: cross-computer access is off on this computer (the person can turn it on in Tether on their Mac: Settings → Runners). For an answer, use tether_ask.`;
      if (!ask) return { text: `Sent to ${here(r.who) ?? target} on ${runner.name}. ${r.where ?? ""}`.trim() + noReplies };
      return { text: here(r.text) ?? "No answer.", ...(r.isError ? { isError: true } : {}) };
    } catch (e) {
      undo();
      if (isPeerOff((e as Error).message)) return this.refused(from, `${peerOffOn(runner.name)} Nothing was sent.`);
      return { text: `${ask ? "The question" : "The message"} didn't reach ${target}: ${(e as Error).message}`, isError: true };
    } finally {
      close();
    }
  }

  /**
   * A request from a session on another of the person's computers (shared/peerLink.ts): `list`
   * the sessions here it can message, or `deliver` its message or question to one, with the same
   * checks as one from here. A question's answer is the request's answer.
   */
  async fromRemote(runner: PeerRunner, op: PeerLinkOp, a: Record<string, unknown>, upstream = ""): Promise<unknown> {
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    // Answers to what this runner asked for itself: reports of the sessions it started there, a request it may withdraw.
    if (op === "report") return this.reportFrom(runner, a);
    if (op === "cancelStart") return this.approvals.cancel(runner.id, str(a.ticket)), null;
    // The rest is what this runner's setting allows (Settings → Runners), decided here, whatever the other runner says.
    // Off (the default, for the Mac's own hosts too): nothing is listed, delivered or started.
    const access = this.access();
    if (access === "none") throw new Error(PEER_OFF);
    if (op === "start") return this.startFrom(runner, a, upstream, access);
    if (op === "list") {
      const rows = this.rows("", str(a.project), str(a.query));
      return { rows: rows.slice(0, 50), more: rows.length };
    }
    const f = typeof a.from === "object" && a.from ? (a.from as Record<string, unknown>) : {};
    const fromId = str(f.id);
    // Its name here is `<its session>@<its runner>`: only the runner it came from may speak for it.
    if (splitRemote(fromId).runner !== runner.id) throw new Error("A message from another computer must name its own session.");
    const level = (Object.values(LEVELS) as number[]).includes(Number(f.level)) ? (Number(f.level) as Level) : LEVELS.readOnly;
    const me = { id: fromId, title: `${str(f.title) || "Untitled"} (on ${runner.name})`, level };
    const text = str(a.text);
    this.checkText(text);
    const t = await this.target("", str(a.to));
    const refuse = (why: string) => ({ refused: true, text: why });
    const no = await this.forbiddenFor(me, t);
    if (no) return refuse(no);
    const ask = a.ask === true;
    const why = this.caps.check(fromId, t.id, ask ? "ask" : "send");
    if (why) return refuse(why);
    this.caps.count(fromId);
    const hops = Number(a.hops) > 0 ? Math.floor(Number(a.hops)) : 1;
    // Its computer at Nothing takes no tether_send back (it says so): don't point the agent at one.
    const replies = a.replies !== false;
    const noReply = `${runner.name} takes nothing from other computers, so tether_send can't answer it.`;
    if (!ask) {
      const d = await this.deliver(t, sessionMessage(me, text, this.hint(me, `from a session on ${runner.name}, another of the person's computers, not the person. ${replies ? `To answer, use tether_send with to "${fromId}"; only if an answer is needed.` : noReply}`), false, hops, true));
      return { who: this.who(t.id, t.title), where: d.where };
    }
    const close = this.caps.open(fromId, t.id);
    const terminal = this.ctx.session(t.id)?.state.mode === "terminal";
    const hint = terminal
      ? `a question from a session on ${runner.name}, another of the person's computers, not the person. ${replies ? `Answer it with tether_send to "${fromId}".` : `${noReply} Its asker isn't waiting.`}`
      : `a question from a session on ${runner.name}, another of the person's computers, not the person. Your final reply this turn goes back to it automatically.`;
    let d: Awaited<ReturnType<Peers["deliver"]>>;
    try {
      d = await this.deliver(t, sessionMessage(me, text, this.hint(me, hint), false, hops, true));
    } catch (e) {
      close();
      throw e;
    }
    if (d.terminal) {
      close();
      return { text: `Queued for ${this.who(t.id, t.title)}, not waiting for the answer: ${d.where} ${replies ? "It was asked to answer with tether_send." : "Its answer can't come back: cross-computer access is off on your computer."}` };
    }
    const wait = Math.min(Math.max(Number(a.minutes) || ASK_DEFAULT_MIN, 1), ASK_MAX_MIN) * 60_000;
    return new Promise<PeerAnswer>((resolve) => {
      const pending: Ask = {
        from: fromId,
        to: t.id,
        msgId: d.msgId,
        delivered: false,
        done: (r) => {
          clearTimeout(timer);
          close();
          resolve(r);
        },
      };
      this.asks.push(pending);
      const timer = setTimeout(() => {
        const still = pending.delivered ? "is still working on it" : "hasn't got to it yet (it waits in its queue)";
        this.finish(pending, { text: `No answer within ${Math.round(wait / 60_000)} minutes: ${this.who(t.id, t.title)} ${still}. Ask again later, or check with tether_sessions.`, isError: true });
      }, wait);
    });
  }

  /** forbidden, for a sender on another computer: its level as its runner said. */
  private async forbiddenFor(me: { level: Level }, to: SessionSummary): Promise<string | undefined> {
    const target = this.level(await this.ctx.sessions.open(to.id).catch(() => undefined));
    if (target !== undefined && target <= me.level) return undefined;
    const theirs = target === undefined ? "permissions Tether can't tell" : LEVEL_WORDS[target];
    return `This session doesn't have permission to message ${this.who(to.id, to.title)}: it runs with ${theirs}, looser than this session's (${LEVEL_WORDS[me.level]}). Nothing was sent.`;
  }

  /**
   * Why `from` may not message `to`, if it may not: a session can't reach one whose permissions are
   * looser than its own (an unknown sender: the strictest; an unknown target: the loosest), so it
   * can't get done through another what it isn't allowed to do itself.
   */
  private async forbidden(from: string, to: SessionSummary): Promise<string | undefined> {
    const me = await this.sender(from);
    const target = this.level(await this.ctx.sessions.open(to.id).catch(() => undefined));
    if (target !== undefined && target <= me.level) return undefined;
    const theirs = target === undefined ? "permissions Tether can't tell" : LEVEL_WORDS[target];
    return `This session doesn't have permission to message ${this.who(to.id, to.title)}: it runs with ${theirs}, looser than this session's (${LEVEL_WORDS[me.level]}). Nothing was sent.`;
  }

  /** Puts a peer message in `to`'s queue; says where it stands. */
  private async deliver(to: SessionSummary, body: string): Promise<{ msgId: string; where: string; terminal: boolean }> {
    const { id } = await this.ctx.sessions.queue(to.id, body);
    const look = await this.ctx.sessions.open(to.id).catch(() => undefined);
    const agent = AGENT_NAMES[to.harness as HarnessId] ?? "It";
    const terminal = look?.state.mode === "terminal";
    const where = terminal
      ? "It's open in its terminal, so it waits in the queue until the person goes back to Tether."
      : look?.state.queueHeld
        ? "Its queue is paused for the person, so it waits there until they carry on."
        : look && look.status !== "idle"
          ? `${agent} is working: it gets this when its current turn ends.`
          : "It's idle, so it starts on it now.";
    return { msgId: id, where, terminal };
  }

  async send(from: string, to: string, text: string): Promise<PeerAnswer> {
    this.checkText(text);
    if (splitRemote(to.trim()).runner) return this.toRemote(from, to.trim(), text, false, 0);
    const t = await this.target(from, to);
    const no = await this.forbidden(from, t);
    if (no) return this.refused(from, no);
    const why = this.caps.check(from, t.id, "send");
    if (why) return this.refused(from, why);
    // Reserved before anything waits (and given back if it doesn't go).
    const hops = this.caps.hopsFrom(from);
    const undo = this.caps.count(from);
    const d = await (async () => {
      const me = await this.sender(from);
      const body = sessionMessage(me, text, this.hint(me, `from another session, not the person. To answer, use tether_send with to "${from}"; only if an answer is needed.`), false, hops, this.caps.viaFrom(from));
      return this.deliver(t, body);
    })().catch((e) => {
      undo();
      throw e;
    });
    return { text: `Sent to ${this.who(t.id, t.title)}. ${d.where}` };
  }

  async ask(from: string, to: string, text: string, minutes: number, signal?: AbortSignal): Promise<PeerAnswer> {
    this.checkText(text);
    if (splitRemote(to.trim()).runner) return this.toRemote(from, to.trim(), text, true, minutes, signal);
    const t = await this.target(from, to);
    const no = await this.forbidden(from, t);
    if (no) return this.refused(from, no);
    const why = this.caps.check(from, t.id, "ask");
    if (why) return this.refused(from, why);
    // Reserved before anything waits, so two asks side by side see each other (a cycle, the open
    // asks, the rate); given back if it doesn't go.
    const hops = this.caps.hopsFrom(from);
    const undo = this.caps.count(from);
    const close = this.caps.open(from, t.id);
    const d = await (async () => {
      const me = await this.sender(from);
      const terminal = this.ctx.session(t.id)?.state.mode === "terminal";
      const hint = terminal
        ? `a question from another session, not the person. Answer it with tether_send to "${from}".`
        : "a question from another session, not the person. Your final reply this turn goes back to it automatically.";
      return this.deliver(t, sessionMessage(me, text, this.hint(me, hint), false, hops, this.caps.viaFrom(from)));
    })().catch((e) => {
      undo();
      close();
      throw e;
    });
    if (d.terminal) {
      close();
      return { text: `Queued for ${this.who(t.id, t.title)}, not waiting for the answer: ${d.where} It was asked to answer with tether_send.` };
    }
    const wait = Math.min(Math.max(minutes, 1), ASK_MAX_MIN) * 60_000;
    return new Promise<PeerAnswer>((resolve) => {
      const ask: Ask = {
        from,
        to: t.id,
        msgId: d.msgId,
        delivered: false,
        done: (a) => {
          clearTimeout(timer);
          close();
          resolve(a);
        },
      };
      this.asks.push(ask);
      const timer = setTimeout(() => {
        const still = ask.delivered ? "is still working on it" : "hasn't got to it yet (it waits in its queue)";
        this.finish(ask, { text: `No answer within ${Math.round(wait / 60_000)} minutes: ${this.who(t.id, t.title)} ${still}. Ask again later, or check with tether_sessions.`, isError: true });
      }, wait);
      // The asking agent stopped waiting (its turn was stopped): the question stays queued.
      signal?.addEventListener("abort", () => this.asks.includes(ask) && this.finish(ask, { text: "Stopped waiting.", isError: true }));
    });
  }

  /** tether_start: a new session on any harness that reports each turn back to `from` (children.ts). */
  async start(from: string, a: Record<string, unknown>, signal?: AbortSignal): Promise<PeerAnswer> {
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    const computer = str(a.computer)?.trim().replace(/^@/, "");
    if (computer) return this.startAway(from, computer, a, signal);
    // The caps first: refusal() reserves a child slot when it passes.
    const why = this.caps.check(from, "", "send") ?? this.children.refusal(from);
    if (why) return this.refused(from, why, "a new session");
    const hops = this.caps.hopsFrom(from);
    const undo = this.caps.count(from);
    return this.children.start(from, { harness: str(a.harness), prompt: str(a.prompt), source: str(a.source), model: str(a.model), effort: str(a.effort), title: str(a.title), project: str(a.project), worktree: worktreeArg(a.worktree) }, hops, undo, this.caps.viaFrom(from), this.caps.viaRunnerFrom(from));
  }

  /**
   * tether_start on another of the person's computers: that runner decides (its setting, the
   * person's answer there). The session made there reports each turn back here (reportFrom).
   */
  private async startAway(from: string, computer: string, a: Record<string, unknown>, signal?: AbortSignal): Promise<PeerAnswer> {
    const runner = this.ctx.peerLink?.find(computer);
    if (!runner || !this.ctx.runnerId)
      return { text: `There's no computer "${computer}" to start a session on: other computers can be reached only while Tether on the person's Mac is open and that computer is connected. tether_sessions lists the ones you can reach (the part after @).`, isError: true };
    if (runner.id === this.ctx.runnerId) return this.start(from, { ...a, computer: undefined }, signal);
    const owner = this.children.ownerOf(from);
    const why = this.caps.check(from, "", "send") ?? this.children.refusal(from);
    if (why) return this.refused(from, why, "a new session");
    const hops = this.caps.hopsFrom(from);
    const undo = this.caps.count(from);
    const ticket = `t-${Math.random().toString(36).slice(2, 12)}`;
    // Taken back the way it went: the other runner knows the asker by the id that server stamped.
    let sentVia: string | undefined;
    try {
      // The caller's own level (a side chat's is read only); its session is the starter.
      const me = { ...(await this.sender(owner)), level: (await this.sender(from)).level };
      // A chain that came from another computer (this turn, or a starter above it started from one):
      // the host asks, as for any computer but the Mac.
      // Where it started, when this runner knows (the person's dialog names it): the computer whose
      // session sent this turn, or the one that started this session or a starter above it (or sent
      // the turn that starter was started from).
      const turn = this.caps.viaFrom(from) ? from : this.caps.viaFrom(owner) ? owner : undefined;
      let relayed = !!turn;
      const viaId = turn ? this.caps.viaRunnerFrom(turn) : undefined;
      let origin = viaId ? { id: viaId, name: this.ctx.peerLink!.find(viaId)?.name || viaId } : undefined;
      // A session the person took over is theirs: what started it no longer counts.
      for (let id: string | undefined = owner, i = 0; id && i < 4 && !relayed; i++) {
        const c = this.children.of(id);
        if (!c || c.released === "person") break;
        relayed = !!(c.remote || c.via);
        if (c.remote) origin = { id: c.remote.runner, name: this.ctx.peerLink!.find(c.remote.runner)?.name || c.remote.computer };
        else if (c.viaRunner) origin = { id: c.viaRunner, name: this.ctx.peerLink!.find(c.viaRunner)?.name || c.viaRunner };
        id = c.parent;
      }
      const pick = (k: string) => (typeof a[k] === "string" ? { [k]: a[k] } : {});
      const args = (via: string) => ({
        ticket,
        hops,
        ...(relayed ? { relayed: true, ...(origin ? { origin } : {}) } : {}),
        depth: this.children.of(owner)?.depth ?? 0,
        from: { id: remoteId(owner, this.idVia(via)), title: me.title, level: me.level },
        ...pick("harness"), ...pick("prompt"), ...pick("source"), ...pick("model"), ...pick("effort"), ...pick("title"), ...pick("project"),
        ...(typeof a.worktree === "boolean" || typeof a.worktree === "string" ? { worktree: worktreeArg(a.worktree) } : {}),
      });
      const asked = this.ctx.peerLink!.request(runner.id, "start", (via) => ((sentVia = via), args(via)), START_MS);
      const stopped = new Promise<"stopped">((resolve) => signal?.addEventListener("abort", () => resolve("stopped")));
      const r = (await Promise.race([asked, stopped])) as "stopped" | { id?: string; text?: string; refused?: boolean };
      if (r === "stopped") {
        void this.ctx.peerLink!.request(runner.id, "cancelStart", { ticket }, SEND_MS, sentVia).catch(() => {});
        undo();
        return { text: "Stopped waiting: the request was withdrawn, so nothing was started.", isError: true };
      }
      if (r.refused || !r.id) {
        undo();
        return this.refused(from, r.text || "The other computer didn't start it.", "a new session");
      }
      const child = remoteId(r.id, runner.id);
      this.away[child] = { parent: owner, hops, reports: 0 };
      this.saveAway();
      // Its first line names it as "<title>" (<id>@<runner>), which the transcript's card reads.
      const text = (r.text ?? "").replace(`(${r.id})`, `(${child})`);
      return { text: `${text}\nIt runs on ${runner.name} on its own. Each time it finishes a turn, its reply comes to you as a message from it. Follow up with tether_send to ${child}. tether_archive doesn't reach other computers: it stays in the person's sidebar until they archive it.` };
    } catch (e) {
      undo();
      // Not waiting any more (a timeout, a dropped link): it mustn't start later without anyone to hear from it.
      void this.ctx.peerLink!.request(runner.id, "cancelStart", { ticket }, SEND_MS, sentVia).catch(() => {});
      if (isPeerOff((e as Error).message)) return this.refused(from, `${peerOffOn(runner.name)} Nothing was started.`, "a new session");
      return { text: `Nothing was started on ${runner.name}: ${(e as Error).message}`, isError: true };
    } finally {
      this.children.unreserve(owner);
    }
  }

  /**
   * A start an agent on another computer asks for (`start`). The Mac starts sessions on its own
   * SSH hosts without asking (it controls them already), unless the host is set to Nothing
   * (fromRemote refuses before this); anyone else needs this runner set to
   * "Start sessions here, ask me first" and the person's yes. Its mode is never looser than the
   * asker's nor this runner's default for that harness, and the person sees what they approve.
   */
  private async startFrom(runner: PeerRunner, a: Record<string, unknown>, upstream: string, access: PeerAccess): Promise<unknown> {
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    const refuse = (why: string) => ({ refused: true, text: why });
    // The Mac, to one of its hosts, by the id the server stamped on the frame (shared/peerLink.ts
    // isMacPeer): `runner-local` through a local server, `runner-mac-*` through a cloud app's (one
    // that said so; a desktop or unproven server never lends that rule).
    // Never on a Mac itself (here, or the id this server knows this runner by): a Mac asks whoever
    // asks it, another Mac of the person's included.
    const iAmMac = this.ctx.runnerId === MAC_RUNNER_ID || MAC_CLOUD_ID.test(this.idVia(upstream));
    const macPeer = isMacPeer(runner.id, !!this.ctx.cloudApp?.(upstream)) && !iAmMac;
    // Not for a chain that came from another computer through the Mac (`relayed`: the Mac says so,
    // and only the Mac can, under either of its names).
    const relayed = macPeer && a.relayed === true;
    const fromMac = macPeer && !relayed;
    // Where the relayed chain started, as the Mac says (it's the Mac's word, as the asker's session is).
    const o = relayed && typeof a.origin === "object" && a.origin ? (a.origin as Record<string, unknown>) : {};
    const originId = oneLine(o.id, 200);
    const origin = originId ? { id: originId, name: oneLine(o.name, 200) ?? originId } : undefined;
    const computer = oneLine(runner.name, 80) ?? runner.id;
    if (!fromMac && access !== "start") return refuse("The person doesn't let agents on other computers start sessions on this one (Settings → Runners). Ask the person, or message one of its sessions instead.");
    const f = typeof a.from === "object" && a.from ? (a.from as Record<string, unknown>) : {};
    const fromId = str(f.id) ?? "";
    // Its name here is `<its session>@<its runner>`: only the runner it came from may speak for it.
    if (splitRemote(fromId).runner !== runner.id) throw new Error("A start from another computer must name its own session.");
    const level = (Object.values(LEVELS) as number[]).includes(Number(f.level)) ? (Number(f.level) as Level) : LEVELS.readOnly;
    const hops = Number(a.hops) > 0 ? Math.floor(Number(a.hops)) : 1;
    if (hops > MAX_HOPS) return refuse(`This would be the ${hops}th in a chain of sessions passing work along (at most ${MAX_HOPS}). Stop here and tell the person what you have.`);
    const depth = (Number(a.depth) > 0 ? Math.floor(Number(a.depth)) : 0) + 1;
    if (depth > DEPTH_MAX) return refuse(`The asking session was itself started by another session's agent; sessions that deep can't start more.`);
    // What the person reads is what the session gets: nothing in it they can't see.
    const prompt = (str(a.prompt) ?? "").replace(/\r\n?/g, "\n");
    for (const [k, v] of [["The first message", prompt], ["The title", str(a.title)], ["The model", str(a.model)], ["The effort", str(a.effort)], ["The project", str(a.project)], ["The source", str(a.source)], ["The worktree", str(a.worktree)]] as const)
      if (v && hasHidden(v)) return refuse(`${k} has characters a person can't see (control, format or invisible ones): take them out, so the person sees all of what they approve.`);
    if ((str(a.model)?.length ?? 0) > 200 || (str(a.effort)?.length ?? 0) > 40) return refuse("The model or effort is too long.");
    if (prompt.length > PROMPT_MAX) return refuse(`That first message is too long to put before the person (at most ${PROMPT_MAX} characters): shorten it, and send the rest with tether_send once it runs.`);
    const ask = !fromMac;
    const ticket = str(a.ticket) ?? "";
    // Held before anything waits, so requests side by side can't all get past the limits.
    const slot = ask ? this.approvals.reserve(runner.id) : { release: () => {} };
    if ("why" in slot) return refuse(slot.why);
    // As the dialog shows it: one line, nothing invisible.
    const askerTitle = oneLine(str(f.title), 120) ?? "Untitled";
    const title = `${askerTitle} (on ${computer})`;
    let plan;
    try {
      // The asker's level is what its runner says: nothing here can check it. A start from anywhere
      // but the Mac is bounded by what the person approves (the mode shown) and this runner's default.
      plan = await this.children.plan(
        { harness: str(a.harness), prompt, source: str(a.source), model: str(a.model), effort: str(a.effort), title: str(a.title), project: str(a.project), worktree: worktreeArg(a.worktree) },
        { level, ceilingFor: (h, folder) => this.children.defaultLevel(h, folder), approved: ask },
      );
    } catch (e) {
      slot.release();
      return refuse(`Nothing was started: ${(e as Error).message}`);
    }
    if (ask) {
      const req: Omit<PeerStartRequest, "id" | "at" | "expiresAt"> = {
        fromRunner: { id: runner.id, name: runner.name },
        fromSession: { id: fromId, title: askerTitle },
        ...(relayed ? { relayed: true, ...(origin ? { origin } : {}) } : {}),
        folder: plan.folder,
        ...(plan.newWorktree ? { worktree: "new" } : plan.existing ? { worktree: plan.existing } : {}),
        harness: plan.harness,
        ...(plan.model ? { model: plan.model } : {}),
        ...(plan.effort ? { effort: plan.effort } : {}),
        mode: plan.mode,
        modeWords: LEVEL_WORDS[plan.modeLevel],
        askerSays: LEVEL_WORDS[level],
        source: plan.source,
        ...(isSubscriptionSource(plan.source) ? {} : { apiKey: true }),
        ...(plan.title ? { title: plan.title } : {}),
        prompt: plan.prompt,
      };
      const { decided } = this.approvals.ask(req, upstream, ticket);
      const d = await decided;
      if (d === "declined") return refuse("The person declined: nothing was started. Don't ask again for this; tell the person in your reply if it matters.");
      if (d === "expired") return refuse(`The person didn't answer within ${Math.round(APPROVAL_MS / 60_000)} minutes, so nothing was started.`);
      if (d === "cancelled") return refuse("The request was withdrawn: nothing was started.");
      // Approved, but the asker took it back meanwhile, or went: nobody would hear from it.
      if (this.approvals.withdrawn(runner.id, ticket)) return refuse("The request was withdrawn: nothing was started.");
      // The person closed this runner to starts meanwhile.
      if (this.access() !== "start") return refuse("The person doesn't let agents on other computers start sessions on this one any more: nothing was started.");
      if (this.ctx.peerLink && !this.ctx.peerLink.find(runner.id)) return refuse("Your computer disconnected before the person answered: nothing was started.");
    }
    const hint = `an agent on ${computer}, another of the person's computers, started you${ask ? " (the person approved it)" : ""}, not the person. Your final reply each turn goes back to it automatically; it may follow up. The starter's permissions: ${LEVEL_WORDS[level]}.`;
    try {
      const made = await this.children.launch(plan, { id: fromId, title, depth, hops, via: true, remote: { runner: runner.id, computer, title: askerTitle, ...(ask ? { approved: true } : {}) } }, hint);
      if (made.isError || !made.id) return refuse(made.text);
      // Taken back while it was being made: the person approved it, so it runs, but its starter was told nothing started.
      if (ask && this.approvals.withdrawn(runner.id, ticket)) {
        this.children.forget(made.id);
        return refuse(`The request was withdrawn while it was being started: ${made.text.split("\n")[0]} It runs on its own and won't report to you.`);
      }
      return { id: made.id, text: `${made.text}${ask ? " The person approved it." : ""}` };
    } catch (e) {
      return refuse(`Nothing was started: ${(e as Error).message}`);
    }
  }

  /** A session this runner's child on `r.runner` reports its turn to its starter there. False: the starter no longer wants them. */
  private async reportAway(r: { runner: string; parent: string; child: string; title: string; body: string; last: boolean; hops: number }): Promise<boolean> {
    if (!this.ctx.peerLink) return true;
    const { sessionId } = splitRemote(r.parent);
    // The follow-up name in the body (children.ts) is the child here as the starter's server knows this runner.
    const self = `${r.child}@${this.ctx.runnerId}`;
    const got = (await this.ctx.peerLink.request(r.runner, "report", (via) => ({ parent: sessionId, child: r.child, title: r.title, body: r.body.replaceAll(self, `${r.child}@${this.idVia(via)}`), last: r.last }), SEND_MS)) as { gone?: boolean } | null;
    return !got?.gone;
  }

  /**
   * A report from a session this runner's agent started on `runner`: taken only for one it knows
   * it started there, for that starter, at most MAX_REPORTS. Queued into the starter as a message.
   */
  private async reportFrom(runner: PeerRunner, a: Record<string, unknown>): Promise<unknown> {
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    const key = remoteId(str(a.child), runner.id);
    const rec = this.away[key];
    if (!rec || rec.parent !== str(a.parent)) throw new Error("No session here started that one.");
    if (rec.reports >= MAX_REPORTS) return { gone: true };
    const look = this.ctx.session(rec.parent) ?? (await this.ctx.sessions.open(rec.parent).catch(() => undefined));
    if (!look || look.summary.archived) {
      delete this.away[key];
      this.saveAway();
      return { gone: true };
    }
    rec.reports++;
    if (a.last === true) rec.reports = MAX_REPORTS;
    this.saveAway();
    const body = str(a.body).slice(0, MESSAGE_TEXT_MAX - 1000);
    const me = { id: key, title: `${str(a.title) || "Untitled"} (on ${runner.name})` };
    await this.ctx.sessions.queue(rec.parent, sessionMessage(me, body, `a report from a session you started on ${runner.name} with tether_start, not the person.`, false, rec.hops, true));
    return { ok: true };
  }

  /**
   * An agent's note to all: its own project's sessions unless it names a `project` or asks for
   * `scope: "all"`.
   */
  async broadcastFrom(from: string, text: string, f: { project?: string; status?: string; scope?: string }): Promise<PeerAnswer> {
    this.checkText(text);
    const project = f.project?.trim();
    const all = !project && f.scope === "all";
    const own = project || all ? undefined : (this.ctx.session(from) ?? (await this.ctx.sessions.open(from).catch(() => undefined)))?.summary.projectPath;
    if (!project && !all && !own) return { text: "Couldn't tell this session's project, so nothing was sent. Pass project, or scope \"all\".", isError: true };
    const why = this.caps.checkBroadcast(from);
    if (why) return this.refused(from, why);
    const status = f.status === "idle" || f.status === "working" || f.status === "waiting" ? f.status : undefined;
    const targets = matching(this.others(from), { ...(status ? { status } : {}), ...(own ? { projectPath: own } : {}) }).filter((s) => this.inProject(s, project ?? ""));
    if (!targets.length) return { text: own ? "No other session in this project matches, so nothing was sent. Pass project, or scope \"all\", for others." : "No other session matches, so nothing was sent." };
    if (targets.length > BROADCAST_MAX) return this.refused(from, `${targets.length} sessions match (at most ${BROADCAST_MAX} at once). Narrow it with project or status.`);
    // Reserved before anything waits; given back if it reached nobody.
    const hops = this.caps.hopsFrom(from);
    const undo = this.caps.count(from, true);
    const me = await this.sender(from);
    const body = sessionMessage(me, text, this.hint(me, `a note from another session to every session, not the person. Reply only if it asks you to, with tether_send to "${from}".`), true, hops, this.caps.viaFrom(from));
    const sent: string[] = [];
    const failed: string[] = [];
    const denied: string[] = [];
    for (const t of targets) {
      try {
        // A looser session is left out (forbidden), the rest still get it.
        if (await this.forbidden(from, t)) {
          denied.push(`- ${t.id} ("${markTitle(t.title)}")`);
          continue;
        }
        await this.deliver(t, body);
        sent.push(`- ${t.id} ("${markTitle(t.title)}")`);
      } catch (e) {
        failed.push(`- ${t.id} ("${markTitle(t.title)}"): ${(e as Error).message}`);
      }
    }
    if (!sent.length) undo();
    return { text: [`Sent to ${sent.length} session${sent.length === 1 ? "" : "s"}:`, ...sent, ...(denied.length ? ["No permission (their permissions are looser than this session's), not sent to:", ...denied] : []), ...(failed.length ? ["Couldn't send to:", ...failed] : [])].join("\n") };
  }
}

/** How long tether_archive waits for the worktree cleanup's word before answering without it. */
export const CLEANUP_WAIT_MS = 30_000;

type Cleaned = { removed?: boolean; why?: string };

/** Waits for the worktrees module's worktreeCleaned word on a session archived, "slow" past `ms`. */
export class CleanupWaits {
  private waits = new Map<string, ((r: Cleaned) => void)[]>();
  constructor(private ms = CLEANUP_WAIT_MS) {}

  wait(id: string): Promise<Cleaned | "slow"> {
    return new Promise((done) => {
      const got = (r: Cleaned) => {
        clearTimeout(timer);
        done(r);
      };
      const timer = setTimeout(() => {
        const left = (this.waits.get(id) ?? []).filter((f) => f !== got);
        if (left.length) this.waits.set(id, left);
        else this.waits.delete(id);
        done("slow");
      }, this.ms);
      this.waits.set(id, [...(this.waits.get(id) ?? []), got]);
    });
  }

  got(id: string, r: Cleaned) {
    const waiting = this.waits.get(id);
    this.waits.delete(id);
    waiting?.forEach((f) => f(r));
  }
}

/** How long an MCP call may run: an ask's longest wait, and a little. */
const CALL_MS = (ASK_MAX_MIN + 5) * 60_000;

export const peersModule: Module = {
  name: "peers",
  start(ctx) {
    if (process.env.TETHER_PEERS === "0") return;
    // tether_archive waits a little for what the worktree cleanup decided, to tell the starter.
    const cleaned = new CleanupWaits();
    const peers = new Peers({ ...ctx, worktreeCleaned: (id) => cleaned.wait(id), notifyPerson: (sessionId, message) => ctx.bus.emit("personNotice", { sessionId, message }) });
    // Sessions on the person's other computers reach these through the server (shared/peerLink.ts).
    const offLink = ctx.peerLink?.onRequest((runner, op, args, upstream) => peers.fromRemote(runner, op, args, upstream));
    // Owners only (shared/access.ts MANAGE_OPS, each server's), from any server: the first answer wins.
    ctx.ops.register("answerPeerStart", (a) => {
      peers.approvals.answer(String(a?.id ?? ""), a?.approve === true);
      return { ok: true as const };
    });
    const secret = peerSecret(ctx.dataDir);
    // A harness that can say which session makes a call (OpenCode: its running tool calls) is asked.
    const verify = async (from: string, tool: string) => {
      const i = from.indexOf(":");
      const a = ctx.sessions.adapters().find((x) => x.id === from.slice(0, i));
      return a?.verifyToolCall ? a.verifyToolCall(from.slice(i + 1), tool) : true;
    };
    const socket = new PeerSocket(join(ctx.dataDir, "peers.sock"), secret, (c) => peers.call(c), ctx.log, verify);
    socket.start();
    const unset = ctx.sessions.adapters().map((a) =>
      a.toolServer?.({
        name: PEER_SERVER,
        command: process.execPath,
        args: [join(import.meta.dir, "mcp.ts")],
        env: (id) => ({ TETHER_PEERS_SOCKET: socket.socketPath, TETHER_PEERS_ID: id, TETHER_PEERS_TOKEN: peerToken(secret, id) }),
        timeoutMs: CALL_MS,
        instructions: () => sessionInstructions(runnerSettings()),
      }),
    );
    // Read only (shared/access.ts VIEW_OPS): the web shows these as the session's children (SPEC §6a).
    ctx.ops.register("spawnedFamily", ({ sessionId }) => peers.children.family(String(sessionId ?? "")));
    const offs = [
      // A Move or a source change: who started whom follows the session to its new id.
      ctx.bus.on("continued", ({ from, to }) => peers.children.continued(from, to)),
      // An archived starter's idle children go too; a child brought back is the person's.
      ctx.bus.on("archived", ({ sessionId, archived }) => void peers.children.archived(sessionId, archived).catch((e) => ctx.log(`peers: ${sessionId}: ${(e as Error).message}`))),
      ctx.bus.on("worktreeCleaned", ({ sessionId, ...r }) => cleaned.got(sessionId, r)),
      // Taken to its terminal: the person drives it.
      ctx.bus.on("modeChanged", ({ sessionId, to }) => peers.children.modeChanged(sessionId, to)),
      ctx.bus.on("queueGone", ({ sessionId, msgId, how, text }) => peers.queueGone(sessionId, msgId, how, text)),
      ctx.bus.on("message", ({ sessionId, msg }) => peers.message(sessionId, msg)),
      // A subagent's request is its main session's.
      ctx.bus.on("requestOpened", ({ request: r }) => void peers.children.waiting(peers.rootOf(r.sessionId), r.question ?? r.title ?? (r.tool ? `approval for ${r.tool}` : "a request"), { sessionId: r.sessionId, id: r.id })),
      ctx.bus.on("attention", ({ sessionId, message }) => void peers.children.waiting(sessionId, message ?? "its terminal asks something")),
      // A rate-limit retry is still that turn: its ask stays open for the turn that recovers.
      ctx.bus.on("turnEnded", ({ sessionId, error, stopped, recovering }) => void (!recovering && peers.turnEnded(sessionId, error, stopped))),
    ];
    // Children whose starter was archived while they worked, or across a restart: soon after start and hourly.
    const sweep = () => void peers.children.sweep().catch((e) => ctx.log(`peers: children sweep failed: ${(e as Error).message}`));
    const first = setTimeout(sweep, 60_000);
    const every = setInterval(sweep, 60 * 60_000);
    first.unref?.();
    every.unref?.();
    ctx.log(`peers: tools for every session, calls on ${socket.socketPath}`);
    return () => {
      clearTimeout(first);
      clearInterval(every);
      offs.forEach((off) => off());
      offLink?.();
      peers.stop();
      unset.forEach((u) => u?.());
      socket.stop();
    };
  },
};
