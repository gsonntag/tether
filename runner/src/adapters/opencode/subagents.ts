// A live session's subagents (SPEC §6a; probed on 1.19.6). OpenCode's `task` tool makes a child
// session (`parentID`) at once and runs it on the same server; its events come on the same stream
// under its own sessionID, and the parent's `task` part names it (`state.metadata.sessionId`) once
// it runs. Each child gets its own sink (its own transcript) when that link shows, with what it
// did before replayed into it. Its requests ask in its own session. Stop is the server's abort on
// the child alone (the parent's `task` call then ends with an error and the parent goes on); a
// message to it while it runs joins its turn, as for any session.

import type { OcPart } from "./parts";
import { taskChild } from "./parts";
import type { OcEvent } from "./client";
import type { Sink } from "../../core/adapter";
import { OcStream } from "./stream";

export interface Child {
  id: string;
  stream: OcStream;
  sink?: Sink;
  running: boolean;
  /** started with `background: true`: its task call returns at once, and it ends with its own idle */
  background?: boolean;
  /** what came before its sink opened, replayed into it then */
  early: OcEvent[];
}

export class OcChildren {
  private kids = new Map<string, Child>();

  constructor(private parent: string, private parentSink: () => Sink, private onChange: () => void) {}

  has(id: string) {
    return this.kids.has(id);
  }

  get(id: string) {
    return this.kids.get(id);
  }

  /** Subagents still running. */
  running() {
    return [...this.kids.values()].filter((k) => k.running).map((k) => k.id);
  }

  /** A child session appeared (`session.created` with this session as its parent). */
  created(id: string) {
    if (!this.kids.has(id)) this.kids.set(id, { id, stream: new OcStream(), running: true, early: [] });
    this.onChange();
  }

  /** The parent's `task` part changed: it names its child once that runs. */
  taskPart(p: OcPart) {
    const id = p.tool === "task" ? taskChild(p) : undefined;
    if (!id) return;
    if (!this.kids.has(id)) this.created(id);
    const k = this.kids.get(id)!;
    if (p.state?.metadata?.background === true) k.background = true;
    // A background child's call ends as it starts: the child ends with its own idle (or an error of the call).
    const ended = p.state?.status === "error" || (p.state?.status === "completed" && !k.background);
    if (k.sink) {
      if (ended) this.done(k);
      return;
    }
    const input = (p.state?.input ?? {}) as { description?: string; prompt?: string; subagent_type?: string };
    k.sink = this.parentSink().subagent({
      nativeId: id,
      parentToolId: p.id,
      title: input.description || "Subagent",
      ...(input.subagent_type ? { agentType: input.subagent_type } : {}),
      ...(input.prompt ? { prompt: input.prompt } : {}),
    });
    k.sink.state({ status: k.running ? "running" : "idle" });
    for (const e of k.early.splice(0)) this.apply(k, e);
    this.flush(k);
    if (ended) this.done(k);
  }

  /** A child's event (its transcript and status). Requests are the driver's. */
  event(id: string, e: OcEvent) {
    const k = this.kids.get(id);
    if (!k) return;
    if (e.type === "session.status" || e.type === "session.idle") this.statusSince?.add(id);
    if (!k.sink) {
      k.early.push(e);
      return;
    }
    this.apply(k, e);
    this.flush(k);
  }

  private apply(k: Child, e: OcEvent) {
    const p = e.properties ?? {};
    switch (e.type) {
      case "message.updated":
        return k.stream.message(p.info);
      case "message.part.updated":
        return p.part && k.stream.part(p.part);
      case "message.part.delta":
        return k.stream.delta(p.messageID, p.partID, p.field, p.delta);
      case "session.status":
        if (p.status?.type === "busy" || p.status?.type === "retry") {
          if (!k.running) (k.running = true), k.sink?.state({ status: "running" }), this.onChange();
        } else if (p.status?.type === "idle") this.done(k);
        return;
      case "session.idle":
        return this.done(k);
    }
  }

  private flush(k: Child) {
    if (!k.sink) return;
    for (const e of k.stream.drain()) k.sink.event(e);
  }

  private done(k: Child) {
    if (!k.running) return;
    k.running = false;
    k.sink?.state({ status: "idle" });
    k.sink?.ended?.();
    this.onChange();
  }

  /** Children a status event came for since `watch()` (newer than a status snapshot being fetched). */
  private statusSince?: Set<string>;
  watch() {
    this.statusSince = new Set();
  }

  /**
   * The server's status, after a gap in its event stream: a child still marked running that the
   * server doesn't list as busy has ended (its idle fell in the gap), unless an event about it came
   * since the status was asked for. A background child would otherwise keep the session busy forever.
   */
  reconcile(busy: Set<string>) {
    const since = this.statusSince;
    this.statusSince = undefined;
    for (const k of this.kids.values()) if (k.running && !busy.has(k.id) && !since?.has(k.id)) this.done(k);
  }

  /** The parent's turn ended or stopped: its children did too, but those in the background (they end with their own idle). */
  endAll(stopped = false) {
    for (const k of this.kids.values()) if (stopped || !k.background) this.done(k);
  }

  sinkOf(id: string): Sink | undefined {
    return this.kids.get(id)?.sink;
  }

  get parentId() {
    return this.parent;
  }
}
