// The transcript's turn heads (Railyard's look): the agent's name over the first reply of each turn
// with a one-line status ("Completed", "Using Bash"), and your messages marked with the model that
// answered them. Pure, so it is tested without a page.

import { withoutCommands } from "../../shared/copyReply";
import type { Msg } from "../../shared/transcript";

export type TurnState = "working" | "done" | "failed" | "stopped";

export interface TurnHead {
  state: TurnState;
  /** what it does now, while working: a running tool's name */
  tool?: string;
  /** the model that answered (the first reply that says) */
  model?: string;
}

const isStop = (m: Msg | undefined) => m?.role === "notice" && m.parts.some((p) => p.type === "text" && /^(Interrupted|Stopped)\b/.test(p.text));

/**
 * The turns in `msgs`: a run of replies after anything else starts one, keyed by its first reply's
 * id. The last run is working while `running` and nothing of yours came after it; a run that ended
 * in an error failed; one followed by "Interrupted" stopped. `cut`: older messages aren't loaded,
 * so a run at the very start may be the middle of a turn: it gets no head. `replyModel` maps each of
 * your messages to the model of the reply that followed it.
 */
export function turnHeads(all: Msg[], running: boolean, cut = false): { heads: Map<string, TurnHead>; replyModel: Map<string, string> } {
  // A command Tether answered (and its answer) is no turn, nor the start of one (withoutCommands).
  const msgs = withoutCommands(all);
  const heads = new Map<string, TurnHead>();
  const replyModel = new Map<string, string>();
  // The last message that is yours or a reply: a run ending there is the newest turn.
  let lastTalk = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]!.role === "user" || msgs[i]!.role === "assistant") {
      lastTalk = i;
      break;
    }
  }
  let lastUser: string | undefined;
  let seenUser = false;
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]!;
    if (m.role === "user") {
      lastUser = m.id;
      seenUser = true;
      continue;
    }
    if (m.role !== "assistant" || msgs[i - 1]?.role === "assistant") continue;
    let j = i;
    while (msgs[j + 1]?.role === "assistant") j++;
    const run = msgs.slice(i, j + 1);
    const model = run.find((x) => x.model)?.model;
    if (model && lastUser) replyModel.set(lastUser, model);
    // Where its turn began isn't loaded (nothing of yours before it in the window): no head.
    const headless = cut && !seenUser;
    lastUser = undefined;
    if (!headless) {
      let state: TurnState = run.some((x) => x.error) ? "failed" : isStop(msgs[j + 1]) ? "stopped" : "done";
      let tool: string | undefined;
      if (j === lastTalk && running && state === "done") {
        state = "working";
        for (const x of run) for (const p of x.parts) if (p.type === "tool" && p.status === "running") tool = p.name;
      }
      heads.set(m.id, { state, ...(tool ? { tool } : {}), ...(model ? { model } : {}) });
    }
    i = j;
  }
  return { heads, replyModel };
}

/**
 * What the newest turn's working line says while it runs: "Using Bash" while a tool runs in the
 * last run of replies, else undefined (the caller says "<Agent> is working…").
 */
export function runningStatus(all: Msg[]): string | undefined {
  const msgs = withoutCommands(all);
  let tool: string | undefined;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role === "notice") continue;
    if (m.role !== "assistant") break;
    for (const p of m.parts) if (p.type === "tool" && p.status === "running") tool = p.name;
    if (tool) break;
  }
  return tool ? `Using ${toolName(tool)}` : undefined;
}

/** A tool's name as the status line says it: "mcp__github__create_issue" -> "create_issue". */
export const toolName = (name: string) => name.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, "");

/** The one-line status under the agent's name. */
export function turnStatus(h: Pick<TurnHead, "state" | "tool">): string {
  if (h.state === "working") return h.tool ? `Using ${toolName(h.tool)}` : "Working…";
  return h.state === "failed" ? "Failed" : h.state === "stopped" ? "Stopped" : "Completed";
}
