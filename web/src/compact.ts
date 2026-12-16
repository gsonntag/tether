// The context ring compacts (SPEC §9 Commands and skills): pressing it sends `/compact` as if typed,
// so each harness does its own (Claude Code runs it, Codex thread/compact/start, OpenCode summarize,
// Antigravity its own command). The runner checks it all again.

import { composerMode, primaryAction } from "./composerKeys";
import type { HarnessCapabilities, QueuedMessage, SessionSummary } from "../../shared/transcript";

export const COMPACT = "/compact";

/**
 * Whether the ring is a button: a main session (not a subagent or a side chat) you can send to,
 * on a runner that routes commands (an older one sends `/compact` as plain text: the ring stays a ring).
 */
export function canCompact(session: Pick<SessionSummary, "parentSessionId" | "sideOf">, capabilities: HarnessCapabilities | undefined, viewOnly: boolean): boolean {
  return !viewOnly && !session.parentSessionId && !session.sideOf && !!capabilities?.commands && !capabilities.transcriptOnly;
}

/** How it goes, as a typed `/compact` would from the box now: sent, or (a turn runs, the TUI drives) waiting for the turn. */
export const compactKind = (o: { running: boolean; canSteer: boolean; inTerminal: boolean }) => primaryAction(composerMode(o)) as "send" | "steer" | "queue";

/** Why the ring can't compact just now (said in its tooltip), else undefined. */
export function compactWait(o: { disabled?: string; queue: Pick<QueuedMessage, "text" | "at">[]; pending: { text: string; status: string }[] }): string | undefined {
  if (o.disabled) return o.disabled;
  if (o.queue.some((q) => q.at === undefined && q.text.trim() === COMPACT) || o.pending.some((p) => p.status !== "failed" && p.text.trim() === COMPACT)) return "Compacting is already on its way";
  return undefined;
}

/**
 * The press: `/compact` the way the box would send it now. Idle, the box's optimistic send (pending in
 * the chat); else the box's steer or queue (the runner holds a command for the turn either way). A
 * failure goes to the chat, as a failed send does.
 */
export function compactNow(
  o: { running: boolean; canSteer: boolean; inTerminal: boolean },
  io: {
    sendNow?: (kind: "send", text: string, attachments: []) => void;
    send: (kind: "send" | "steer" | "queue", text: string, attachments: []) => Promise<void>;
    failed: (message: string) => void;
  },
) {
  const kind = compactKind(o);
  if (kind === "send" && io.sendNow) return io.sendNow("send", COMPACT, []);
  void io.send(kind, COMPACT, []).catch((e) => io.failed((e as Error).message));
}
