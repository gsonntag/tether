// Tool gates: a harness about to run a tool call (or just done with one) tells the core through its
// sink (adapter.ts Sink.beforeTool / afterTool), and the core passes it to whichever modules listen
// (the checkpoints take a point before each file-changing call, SPEC §10 Checkpoints). Unlike the
// bus, `before` is awaited: the harness holds the call until every listener is done, or until the
// cap passes, whichever is first. A listener that fails or hangs never stops a call (fail open).

import { STEP_WAIT_MS } from "../../../shared/checkpoints";
import type { ToolKind } from "../../../shared/transcript";

/** A tool call, as a harness's hook sees it. */
export interface ToolGate {
  /** the transcript's tool part id (the tool card); absent when the harness can't say which */
  toolId?: string;
  /** the harness's own id for the call, the same before and after (OpenCode's callID): tells calls apart while toolId isn't known yet */
  callId?: string;
  name: string;
  kind: ToolKind;
  input: unknown;
  /** the files the call names (an edit's, a patch's), as the harness gives them (absolute, or from the session's folder) */
  paths?: string[];
  /** when the call started, ms, when that's before it was reported (Codex: an item's start; OpenCode: when its plugin asked) */
  startedAt?: number;
  /** the harness saw this call overlap another (parallel calls, a background command, a running subagent, or one between it and the call before): Codex's after-only points */
  overlap?: boolean;
}

/** A gate as listeners get it: which session's turn it belongs to. */
export interface GateCall extends ToolGate {
  /** the main session (a subagent's calls are on its main session's turn) */
  sessionId: string;
  /** the subagent's own session, when the call ran in one */
  childSessionId?: string;
  /** the folder the call's relative paths are from */
  cwd: string;
  /** when the core got it, ms */
  at: number;
}

/** After a call: whether it went well, and whether this is the only point the harness gives (Codex). */
export interface GateEnd extends GateCall {
  ok: boolean;
  /** no `before` came for this call: the point after it is the next call's before (decision 9) */
  afterOnly?: boolean;
}

type Before = (c: GateCall) => Promise<void>;
type After = (c: GateEnd) => void;

export class ToolGates {
  private before = new Set<Before>();
  private after = new Set<After>();

  constructor(
    private log: (line: string) => void = () => {},
    private capMs = STEP_WAIT_MS,
  ) {}

  /** Listens before calls; the call waits for `f` (capped). Returns the unsubscribe. */
  onBefore(f: Before): () => void {
    this.before.add(f);
    return () => void this.before.delete(f);
  }

  onAfter(f: After): () => void {
    this.after.add(f);
    return () => void this.after.delete(f);
  }

  /** Every listener done, or the cap passed: the call may run. Never rejects. */
  async runBefore(c: GateCall): Promise<void> {
    if (!this.before.size) return;
    const all = Promise.allSettled([...this.before].map((f) => Promise.resolve().then(() => f(c)))).then((rs) => {
      for (const r of rs) if (r.status === "rejected") this.log(`${c.sessionId}: a tool gate failed: ${(r.reason as Error)?.message ?? r.reason}`);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cap = new Promise<void>((res) => {
      timer = setTimeout(res, this.capMs);
      (timer as { unref?: () => void }).unref?.();
    });
    try {
      await Promise.race([all, cap]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Not awaited: listeners queue what they do. */
  runAfter(c: GateEnd): void {
    for (const f of this.after) {
      try {
        f(c);
      } catch (e) {
        this.log(`${c.sessionId}: a tool gate failed after a call: ${(e as Error).message}`);
      }
    }
  }
}
