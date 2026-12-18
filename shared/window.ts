// A loaded window of a transcript (SPEC §5 paging): the newest messages from the snapshot, plus
// any older pages fetched with `history`. Events only touch what is loaded; a message outside the
// window is fetched with its current content when the reader pages up to it.

import type { Msg, SessionEvent, ToolPart } from "./transcript";

export interface TranscriptWindow {
  messages: Msg[];
  hasOlder: boolean;
}

export function applyToWindow(w: TranscriptWindow, e: SessionEvent): TranscriptWindow {
  switch (e.type) {
    case "reset":
      return { messages: e.messages, hasOlder: e.hasOlder };
    case "msg": {
      const i = w.messages.findIndex((m) => m.id === e.msg.id);
      if (i >= 0) return { ...w, messages: replaceAt(w.messages, i, e.msg) };
      return e.isNew ? { ...w, messages: [...w.messages, e.msg] } : w;
    }
    case "delta":
      return patchMsg(w, e.msgId, (m) => {
        // `e.part` counts the whole message; this copy may have left its oldest parts out.
        const at = e.part - (m.partsBefore ?? 0);
        const part = m.parts[at];
        // A part cut short that holds only its start (from runners before `cutStart`): the delta
        // belongs after text this window doesn't have. It stays cut; fullPart has the whole of it.
        // One that holds its end takes the delta, still marked cut (its start is still left out).
        if (!part || (part.truncated && !(part.type !== "image" && part.cutStart))) return m;
        if (part.type === "tool") return { ...m, parts: replaceAt(m.parts, at, { ...part, output: (part.output ?? "") + e.text }) };
        if (part.type !== "text" && part.type !== "thinking") return m;
        return { ...m, parts: replaceAt(m.parts, at, { ...part, text: part.text + e.text }) };
      });
    case "tool":
      return patchMsg(w, e.msgId, (m) => ({
        ...m,
        parts: m.parts.map((p) => (p.type === "tool" && p.id === e.toolId ? patchTool(p, e.patch) : p)),
      }));
    case "state":
    case "resync": // the caller subscribes again
      return w;
  }
}

/** An older page, put in front of the window. Messages already loaded keep their loaded copy. */
export function prependPage(w: TranscriptWindow, page: TranscriptWindow): TranscriptWindow {
  const have = new Set(w.messages.map((m) => m.id));
  return { messages: [...page.messages.filter((m) => !have.has(m.id)), ...w.messages], hasOlder: page.hasOlder };
}

/**
 * A newer page over what's loaded, as a reconnect's snapshot brings: the page wins, and the older
 * messages before where it starts stay. A page with nothing older is the whole transcript.
 * Undefined when the two don't meet (more than a page came since): there's a gap between them.
 */
export function joinPage(w: TranscriptWindow, page: TranscriptWindow): TranscriptWindow | undefined {
  if (!page.hasOlder || !w.messages.length || !page.messages.length) return page;
  const at = new Map(w.messages.map((m, i) => [m.id, i]));
  const meet = page.messages.find((m) => at.has(m.id));
  if (!meet) return undefined;
  const ids = new Set(page.messages.map((m) => m.id));
  return { messages: [...w.messages.slice(0, at.get(meet.id)).filter((m) => !ids.has(m.id)), ...page.messages], hasOlder: w.hasOlder };
}

function patchMsg(w: TranscriptWindow, id: string, fn: (m: Msg) => Msg): TranscriptWindow {
  const i = w.messages.findIndex((m) => m.id === id);
  return i < 0 ? w : { ...w, messages: replaceAt(w.messages, i, fn(w.messages[i]!)) };
}

/**
 * A tool patch over a part. Patches always say whether output and input are cut (limits.ts
 * capToolPatch): "not cut" (0, false) clears the flag, so the part matches a fresh snapshot's; an
 * output cut without `cutStart` (an older runner) kept its start.
 */
export function patchTool(p: ToolPart, patch: Partial<ToolPart>): ToolPart {
  const out: ToolPart = { ...p, ...patch, type: "tool", id: p.id };
  if (!out.truncated) {
    delete out.truncated;
    delete out.cutStart;
  } else if (patch.truncated && !patch.cutStart) delete out.cutStart;
  if (!out.inputTruncated) delete out.inputTruncated;
  return out;
}

const replaceAt = <T>(list: T[], i: number, v: T): T[] => list.map((x, j) => (j === i ? v : x));
