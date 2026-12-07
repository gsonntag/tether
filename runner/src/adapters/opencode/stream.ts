// A live OpenCode session's events as transcript events (SPEC §5). OpenCode sends whole messages
// (`message.updated`) and whole parts (`message.part.updated`), plus text deltas
// (`message.part.delta`); each message keeps OpenCode's own id, so a live message and the same
// message read back from the store (db.ts) are one. Each change rebuilds that message (parts.ts)
// and sends only what changed: appended text as a delta, a tool call as a patch, anything else as
// the whole message.

import type { Msg, Part, ToolPart } from "../../../../shared/transcript";
import type { TranscriptEvent } from "../../core/adapter";
import { msgOf, type OcMessage, type OcPart } from "./parts";

interface Entry {
  info?: OcMessage;
  parts: Map<string, OcPart>;
  shown?: Msg;
  /** a prompt Tether sent: it shows as Tether sent it (its origin), not as OpenCode stored it */
  ours?: boolean;
}

const sameTool = (a: ToolPart, b: ToolPart) => JSON.stringify(a) === JSON.stringify(b);

export class OcStream {
  private entries = new Map<string, Entry>();
  events: TranscriptEvent[] = [];

  /** Messages known before going live (the store's latest): their later changes are diffs. */
  seed(list: { info: OcMessage; parts: OcPart[] }[], emit = false) {
    for (const { info, parts } of list) {
      // The server's JSON, as the store's: what isn't a message with an id is skipped (parts.ts checks the rest).
      if (!info || typeof info !== "object" || typeof info.id !== "string") continue;
      const e = this.entry(info.id);
      e.info = info;
      e.parts = new Map((Array.isArray(parts) ? parts : []).filter((p) => p && typeof p === "object" && typeof p.id === "string").map((p) => [p.id, p]));
      if (e.ours) continue;
      const next = this.build(e);
      if (emit && next && JSON.stringify(next) !== JSON.stringify(e.shown)) this.events.push({ type: "msg", msg: structuredClone(next) });
      e.shown = next;
    }
  }

  /** A prompt Tether sent, under the id it gave OpenCode. */
  prompt(id: string, parts: Part[], origin?: Msg["origin"], localCommand = false): Msg {
    const e = this.entry(id);
    e.ours = true;
    e.shown = { id, role: "user", ts: Date.now(), parts, ...(origin ? { origin } : {}), ...(localCommand ? { localCommand: true } : {}) };
    this.events.push({ type: "msg", msg: structuredClone(e.shown) });
    return e.shown;
  }

  has(id: string) {
    return this.entries.has(id);
  }

  message(info: OcMessage) {
    const e = this.entry(info.id);
    e.info = { ...e.info, ...info };
    this.rebuild(e);
  }

  part(p: OcPart) {
    if (!p.messageID) return;
    const e = this.entry(p.messageID);
    e.parts.set(p.id, p);
    this.rebuild(e);
  }

  removed(messageID: string, partID?: string) {
    const e = this.entries.get(messageID);
    if (!e) return;
    if (partID) e.parts.delete(partID);
    else e.parts.clear();
    this.rebuild(e);
  }

  delta(messageID: string, partID: string, field: string, delta: string) {
    const e = this.entries.get(messageID);
    const p = e?.parts.get(partID);
    if (!e || !p || field !== "text" || typeof delta !== "string") return;
    e.parts.set(partID, { ...p, text: (p.text ?? "") + delta });
    this.rebuild(e);
  }

  /** The tool part a permission or question is about (OpenCode names it by its call id). */
  toolOf(messageID: string | undefined, callID: string | undefined): OcPart | undefined {
    const e = messageID ? this.entries.get(messageID) : undefined;
    for (const p of e?.parts.values() ?? []) if (p.type === "tool" && p.callID === callID) return p;
    return undefined;
  }

  /** The last assistant message's info (context, model). */
  lastAssistant(): OcMessage | undefined {
    let last: OcMessage | undefined;
    for (const e of this.entries.values()) if (e.info?.role === "assistant" && (!last || (e.info.time?.created ?? 0) >= (last.time?.created ?? 0))) last = e.info;
    return last;
  }

  drain(): TranscriptEvent[] {
    const out = this.events;
    this.events = [];
    return out;
  }

  private entry(id: string): Entry {
    let e = this.entries.get(id);
    if (!e) this.entries.set(id, (e = { parts: new Map() }));
    return e;
  }

  private build(e: Entry): Msg | undefined {
    if (!e.info) return undefined;
    const parts = [...e.parts.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const m = msgOf(e.info, parts);
    if (m && m.role === "assistant" && !e.info.time?.completed && !e.info.error) m.streaming = true;
    return m;
  }

  private rebuild(e: Entry) {
    if (e.ours) return;
    const prev = e.shown;
    const next = this.build(e);
    if (!next) return;
    e.shown = next;
    if (!prev || prev.parts.length !== next.parts.length || prev.streaming !== next.streaming || prev.error !== next.error || prev.role !== next.role) {
      this.events.push({ type: "msg", msg: structuredClone(next) });
      return;
    }
    const patches: TranscriptEvent[] = [];
    for (let i = 0; i < next.parts.length; i++) {
      const a = prev.parts[i]!;
      const b = next.parts[i]!;
      if (a.type !== b.type) return void this.events.push({ type: "msg", msg: structuredClone(next) });
      if ((a.type === "text" || a.type === "thinking") && (b.type === "text" || b.type === "thinking")) {
        if (a.text === b.text) continue;
        if (b.text.startsWith(a.text)) patches.push({ type: "delta", msgId: next.id, part: i, text: b.text.slice(a.text.length) });
        else return void this.events.push({ type: "msg", msg: structuredClone(next) });
      } else if (a.type === "tool" && b.type === "tool") {
        if (a.id !== b.id) return void this.events.push({ type: "msg", msg: structuredClone(next) });
        if (sameTool(a, b)) continue;
        const { type: _t, id: _i, ...patch } = b;
        patches.push({ type: "tool", msgId: next.id, toolId: b.id, patch });
      } else if (JSON.stringify(a) !== JSON.stringify(b)) {
        return void this.events.push({ type: "msg", msg: structuredClone(next) });
      }
    }
    this.events.push(...patches);
  }
}
