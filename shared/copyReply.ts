// Copy on the reply that ends a turn: which replies get it, and what it copies.
import type { Msg, Part } from "./transcript";

/**
 * The transcript without the commands Tether answered (SPEC §9 Commands): a `tetherCommand` message
 * of yours and its answer (the notice that `answers` it). They aren't turns, and one answered
 * mid-turn (/diff, /copy) sits inside the running turn without ending it. Any other notice after
 * one (the turn's "Stopped", an error) stays.
 */
export function withoutCommands(msgs: Msg[]): Msg[] {
  if (!msgs.some((m) => m.tetherCommand)) return msgs;
  const commands = new Set(msgs.flatMap((m) => (m.role === "user" && m.tetherCommand ? [m.id] : [])));
  return msgs.filter((m) => !commands.has(m.id) && !(m.role === "notice" && m.answers && commands.has(m.answers)));
}

/**
 * The replies that end a finished turn: an assistant message followed (past notices) by your next
 * message, or the last one when no turn runs. Not one still streaming, and not one with no text.
 */
export function turnEnds(all: Msg[], running: boolean): Set<string> {
  const msgs = withoutCommands(all);
  const out = new Set<string>();
  let next: Msg["role"] | undefined;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role === "notice") continue;
    const after = next;
    next = m.role;
    if (m.role !== "assistant" || m.streaming || m.shell) continue;
    if (after ? after !== "user" : running) continue;
    // Parts left out to keep it small (shared/limits.ts) may hold its text: the runner reads it whole.
    if (!m.partsOmitted && !m.partsBefore && !m.parts.some((p) => p.type === "text" && p.text.trim())) continue;
    out.add(m.id);
  }
  return out;
}

/**
 * The indexes of the parts Copy takes: the text after the reply's last tool call or image (its
 * answer), or every text part when nothing follows the last one.
 */
export function replyTextParts(parts: Part[]): number[] {
  const texts = (from: number) => parts.flatMap((p, i) => (i >= from && p.type === "text" && p.text.trim() ? [i] : []));
  let last = -1;
  parts.forEach((p, i) => {
    if (p.type === "tool" || p.type === "image") last = i;
  });
  const after = texts(last + 1);
  return after.length ? after : texts(0);
}

/** The text Copy puts on the clipboard: those parts, a blank line between them. */
export const replyText = (parts: Part[], indexes: number[]) =>
  indexes
    .map((i) => parts[i])
    .flatMap((p) => (p?.type === "text" ? [p.text.trim()] : []))
    .join("\n\n");

/**
 * `/copy [n]` (SPEC §9 Commands): the reply that ends the nth finished turn back (1, the last), and
 * the parts Copy takes from it; undefined when there are fewer.
 */
export function replyBack(msgs: Msg[], n: number, running: boolean): { msgId: string; parts: number[] } | undefined {
  const id = [...turnEnds(msgs, running)][Math.max(1, Math.floor(n)) - 1];
  const m = id ? msgs.find((x) => x.id === id) : undefined;
  return m ? { msgId: m.id, parts: replyTextParts(m.parts) } : undefined;
}
