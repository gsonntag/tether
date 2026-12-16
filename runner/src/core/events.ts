// The session core's events (SPEC §3). Modules subscribe to these; the core never imports a module.

import type { ArchiveWorktree, PushKeys } from "../../../shared/protocol";
import type { Msg, Request, RunStatus, SessionMode, ToolPart } from "../../../shared/transcript";

/** How a request closed: decided, stopped with its turn, or answered in the harness's own UI. */
export type RequestOutcome = "allowed" | "denied" | "answered" | "cancelled" | "elsewhere";

export interface CoreEvents {
  /** An agent's note for the person (the notify_person tool): the desktop app shows it as a notification. */
  personNotice: { sessionId: string; message: string };
  /** `from`: the status before ("waiting": the turn goes on after the person answered it, not a new one) */
  turnStarted: { sessionId: string; from?: RunStatus };
  /** `stopped`: a person stopped it. `recovering`: an intermediate failure, with no final notification. */
  turnEnded: { sessionId: string; error?: string; stopped?: boolean; recovering?: boolean; fallbackPending?: boolean };
  /** `waiting`: the chain stopped and waits on the person; `error` is why the turn ended (the end it follows carried `fallbackPending`). */
  fallbackStatus: { sessionId: string; status: "exhausted" | "resumed" | "waiting"; error?: string };
  message: { sessionId: string; msg: Msg };
  /** a waiting message left the queue: it went out to the harness, or was cancelled */
  queueGone: { sessionId: string; msgId: string; how: "sent" | "cancelled"; text: string };
  toolCall: { sessionId: string; msgId: string; tool: ToolPart };
  requestOpened: { request: Request };
  /** `source`: who decided ("person", or a policy step's source such as "judge" or "rule") */
  requestClosed: { sessionId: string; requestId: string; outcome: RequestOutcome; source?: string; reason?: string };
  modeChanged: { sessionId: string; from: SessionMode; to: SessionMode };
  /** a session went on under a new id (a Move, a source change's new thread, a renewed id): what follows it moves to `to` */
  continued: { from: string; to: string };
  /**
   * The harness waits on the person outside Tether's requests (in terminal mode, Claude's TUI
   * asks for permission or a choice, SPEC §8): "needs you", for notifications and Home.
   */
  attention: { sessionId: string; message?: string };
  /** a session was archived or unarchived (the worktrees module removes a merged worktree Tether made) */
  /** `worktree`: the person's answer to "Delete its worktree too?" (setSessionArchived); none: the automatic cleanup */
  archived: { sessionId: string; archived: boolean; worktree?: ArchiveWorktree };
  /** archiving's worktree cleanup decided (worktrees module): removed, or kept and why; neither: it had none to clean up */
  worktreeCleaned: { sessionId: string; removed?: boolean; why?: string };
  error: { sessionId?: string; message: string };
  // The connection events name their upstream: the server they're about (core/upstreams.ts;
  // `primary` for the runner's one TETHER_URL or TETHER_URL_FILE). Each server keeps its own
  // subscriptions, attaches and presence, so one going away never touches another's.
  /** the last browser of that server watching these sessions went away */
  unwatched: { upstream: string; sessionIds: string[] };
  /** a server accepted this runner (after every reconnect); `push`: the app's VAPID keys */
  connected: { upstream: string; push?: PushKeys };
  /** which of that server's devices look at which sessions right now (presence) */
  viewers: { upstream: string; sessions: Record<string, string[]> };
  /** the connection to that server is gone; it forgot every subscription with it */
  disconnected: { upstream: string };
}

export type CoreEventName = keyof CoreEvents;
