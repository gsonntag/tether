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

/** Messages kept once finished: older ones only matter to the store. */
const KEEP = 200;

export class OcStream {
  private entries = new Map<string, Entry>();
  events: TranscriptEvent[] = [];
  /** what events changed since a snapshot was asked for (watch): newer than the snapshot, so it doesn't overwrite them */
  private since?: { msgs: Set<string>; parts: Set<string> };

  /** A snapshot is being fetched: from now on, what events change wins over it (seed). */
  watch() {
    this.since = { msgs: new Set(), parts: new Set() };
  }

  /**
   * Messages as a snapshot has them (the server's latest): their later changes are diffs. What
   * an event changed after `watch()` was called is newer than the snapshot and is kept. A text
   * delta isn't counted: the snapshot's whole text replaces it, and the part's next whole update
   * (OpenCode sends one as each part ends) corrects anything still missing.
   */
  seed(list: { info: OcMessage; parts: OcPart[] }[], emit = false) {
    const since = this.since;
    this.since = undefined;
    for (const { info, parts } of list) {
      // The server's JSON, as the store's: what isn't a message with an id is skipped (parts.ts checks the rest).
      if (!info || typeof info !== "object" || typeof info.id !== "string") continue;
      // Removed since the snapshot was asked for: it stays removed.
      if (since?.msgs.has(info.id) && !this.entries.get(info.id)?.info) continue;
      const e = this.entry(info.id);
      if (!since?.msgs.has(info.id)) e.info = info;
      const snap = new Map((Array.isArray(parts) ? parts : []).filter((p) => p && typeof p === "object" && typeof p.id === "string").map((p) => [p.id, p] as const));
      const merged = new Map<string, OcPart>();
      for (const [id, p] of snap) if (!since?.parts.has(id)) merged.set(id, p);
      // Touched since: the live version (or its removal) stands.
      for (const [id, p] of e.parts) if (since?.parts.has(id)) merged.set(id, p);
      e.parts = merged;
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
    if (!info || typeof info.id !== "string") return;
    this.since?.msgs.add(info.id);
    const e = this.entry(info.id);
    e.info = { ...e.info, ...info };
    this.rebuild(e);
  }

  part(p: OcPart) {
    if (!p?.messageID || typeof p.id !== "string") return;
    this.since?.parts.add(p.id);
    const e = this.entry(p.messageID);
    e.parts.set(p.id, p);
    this.rebuild(e);
  }

  removed(messageID: string, partID?: string) {
    if (partID) this.since?.parts.add(partID);
    else this.since?.msgs.add(messageID);
    const e = this.entries.get(messageID);
    if (!e) return;
    if (partID) e.parts.delete(partID);
    else {
      for (const id of e.parts.keys()) this.since?.parts.add(id);
      e.parts.clear();
    }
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

  /** The newest tool part with this call id, in any message (a tool gate names only the call). */
  toolByCall(callID: string): OcPart | undefined {
    const list = [...this.entries.values()];
    for (let i = list.length - 1; i >= 0; i--) for (const p of list[i]!.parts.values()) if (p.type === "tool" && p.callID === callID) return p;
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
    this.trim();
    return out;
  }

  /** Forgets the oldest finished messages beyond KEEP (a long session's live view doesn't grow without end). */
  private trim() {
    if (this.entries.size <= KEEP * 1.5 || this.since) return;
    let extra = this.entries.size - KEEP;
    for (const [id, e] of this.entries) {
      if (extra <= 0) break;
      const done = e.info?.role === "user" || !!e.info?.time?.completed || !!e.info?.error || (e.ours && !e.info);
      if (!done) continue;
      this.entries.delete(id);
      extra--;
    }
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
