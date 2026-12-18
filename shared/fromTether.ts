// Messages Tether sends to a harness on the person's behalf (an answer passed on after a runner
// restart, SPEC §7) start with this marker. The harness stores them as user turns; readers (live
// and stored alike) recognize the marker and show them as Tether's, not as something you typed.

import { isRestoreNote, splitRestoreNote } from "./restoreNote";
import { parseShellMessage } from "./shellRun";

export const FROM_TETHER = "[From Tether] ";

/** How the Home agent's check-ins (removed) were marked: older history still reads them as Tether's. */
export const FROM_TETHER_CHECKIN = "[From Tether: check-in] ";

/** The text without the marker when it is one of Tether's messages, else undefined. */
export const fromTether = (text: string): string | undefined =>
  text.startsWith(FROM_TETHER) ? text.slice(FROM_TETHER.length) : text.startsWith(FROM_TETHER_CHECKIN) ? text.slice(FROM_TETHER_CHECKIN.length) : undefined;

/**
 * The messaging apps the person could once reach Tether by (texting was removed), by the origin
 * kind their messages show as. Kept only so older history still reads right.
 */
export const MESSAGING_APPS = { imessage: "iMessage", discord: "Discord" } as const;
export type TextedKind = keyof typeof MESSAGING_APPS;

/**
 * The person's own words, as the removed Home agent got them through a connector, started with
 * "[From <app>] ": older history still shows them as the person's, marked as sent from that app.
 */
export const textedMark = (kind: TextedKind) => `[From ${MESSAGING_APPS[kind]}] `;

/** Every connector's marker, by its kind. */
export const TEXTED_MARKS = Object.fromEntries(Object.keys(MESSAGING_APPS).map((k) => [k, textedMark(k as TextedKind)])) as Record<TextedKind, string>;

export const FROM_IMESSAGE = TEXTED_MARKS.imessage;
export const FROM_DISCORD = TEXTED_MARKS.discord;

/** What the person sent by a connector: which one and their words, else undefined. */
export function fromTexted(text: string): { kind: TextedKind; text: string } | undefined {
  for (const [kind, mark] of Object.entries(TEXTED_MARKS) as [TextedKind, string][]) if (text.startsWith(mark)) return { kind, text: text.slice(mark.length) };
  return undefined;
}

/** "via iMessage", "via Discord" */
export const TEXTED_VIA: Record<TextedKind, string> = MESSAGING_APPS;

/** Who wrote a message Tether passed on. `session`: another session (the peers module), by title and id. */
export interface TetherOrigin {
  kind: "tether" | "shell" | "session" | TextedKind;
  name?: string;
  sessionId?: string;
  /** a session's note to every session (tether_broadcast) */
  all?: boolean;
}

/**
 * A message from another session (SPEC §9a) starts with this marker: `[From session "<title>"
 * (<id>)] ` (` to all]` for a broadcast), and may end with a hint for the agent on how to answer,
 * `\n\n[Tether: …]`, which the transcript doesn't show.
 */
const SESSION_MARK = /^\[From session "([^"\n]{0,200})" \(([a-z]+:[^\s()]{1,200})\)( to all)?\] /;
const HINT = /\n\n\[Tether: [^\n]*\]$/;

/** A title as it goes in the marker or a tool's answer: one line, no control characters, no quotes. */
export const markTitle = (title: string) => title.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029"]+/g, " ").trim().slice(0, 120) || "Untitled";

/**
 * A message from session `from` to another, with the hint the receiving agent reads. `hops`: how
 * many sessions passed it on (caps.ts), kept in the hint so a queued message keeps it across a restart.
 */
export function sessionMessage(from: { id: string; title: string }, text: string, hint?: string, all = false, hops?: number, via = false): string {
  // `via`: the chain it's part of came from another of the person's computers (SPEC §9a): a session
  // it reaches on the Mac doesn't start sessions on the Mac's hosts without asking there.
  const mark = hops ? (via ? `hop ${hops}, ${VIA}.` : `hop ${hops}.`) : via ? `${VIA}.` : "";
  const h = [mark, hint?.replace(/[\n\]]+/g, " ") ?? ""].filter(Boolean).join(" ");
  return `[From session "${markTitle(from.title)}" (${from.id})${all ? " to all" : ""}] ${text}${h ? `\n\n[Tether: ${h}]` : ""}`;
}

/** The hops a message from another session carries (its hint's `hop N.`), else undefined. */
export function peerHops(text: string): number | undefined {
  if (!SESSION_MARK.test(text)) return undefined;
  const m = /\n\n\[Tether: hop (\d+)(?:, via another computer)?\.[^\n]*\]$/.exec(text);
  return m ? Number(m[1]) : undefined;
}

const VIA = "via another computer";

/** Whether a message from another session is part of a chain that came from another computer (sessionMessage's `via`). */
export function peerVia(text: string): boolean {
  return SESSION_MARK.test(text) && /\n\n\[Tether: (?:hop \d+, )?via another computer\.[^\n]*\]$/.test(text);
}

/** A message from another session: who sent it and its text without the marker and hint. */
export function parseSessionMessage(text: string): { title: string; sessionId: string; all: boolean; text: string } | undefined {
  const m = SESSION_MARK.exec(text);
  if (!m) return undefined;
  return { title: m[1]!, sessionId: m[2]!, all: !!m[3], text: text.slice(m[0].length).replace(HINT, "") };
}

/**
 * A message Tether sent, as the transcript shows it (live and stored alike): its own messages as
 * Tether's, a `!` command's output as that command's (shared/shellRun.ts), and another session's
 * message as that session's, never as something you typed. Undefined for anything else.
 */
export function tetherOrigin(text: string): { origin: TetherOrigin; text: string } | undefined {
  const t = fromTether(text);
  if (t !== undefined) return { origin: { kind: "tether" }, text: t };
  const im = fromTexted(text);
  if (im) return { origin: { kind: im.kind }, text: im.text };
  const sh = parseShellMessage(text);
  if (sh) return { origin: { kind: "shell", name: sh.command }, text: sh.text };
  const peer = parseSessionMessage(text);
  if (peer) return { origin: { kind: "session", name: peer.title, sessionId: peer.sessionId, ...(peer.all ? { all: true } : {}) }, text: peer.text };
  return undefined;
}

/**
 * A title made from a first message (the sidebar's): Tether's own markers never show. A command's
 * output reads as its command ("$ npm test"), Tether's own message as its text.
 */
export function titleText(text: string): string {
  // Tether's lines for the agent (a restore's, stopped subagents': shared/restoreNote.ts) aren't what the message says.
  const noted = splitRestoreNote(text.trimStart());
  if (noted.note !== undefined || noted.subagents !== undefined) text = noted.text;
  const t = text.trimStart();
  // Typed by a person (defang's mark): their text, as it reads.
  if (t.startsWith("\u200b")) return t.slice(1);
  const sh = parseShellMessage(t);
  if (sh) return `$ ${sh.command}`;
  return fromTether(t) ?? fromTexted(t)?.text ?? parseSessionMessage(t)?.text ?? text;
}

/** Whether a text reads as one of Tether's own: its messages, or a restore's line for the agent. */
const tethers = (text: string) => !!tetherOrigin(text) || isRestoreNote(text);

/** Text a person typed never passes for one of Tether's own messages (a zero-width space in front). */
export const defang = (text: string): string => (tethers(text.trimStart()) ? `\u200b${text}` : text);

/** The text as shown and copied: without defang's mark (the agent still gets it). */
export const undefang = (text: string): string => (text.startsWith("\u200b") && tethers(text.slice(1).trimStart()) ? text.slice(1) : text);
