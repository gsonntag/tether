// What the page does for a command Tether answered with an action (SPEC §9 Commands): open Diff or
// Usage, copy a reply, download the transcript, a side chat, a fork, or ask before a command that
// costs money. The notice carries a button for it; the page that sent the command does it at once
// (Msg.actionFor is that send's clientId, which only this page knows).

import { useSyncExternalStore } from "react";
import type { NoticeAction } from "../../shared/commands";
import type { Msg, Part } from "../../shared/transcript";

// ---------- the sends this page made ----------

/** clientIds of this page's sends, newest last, kept a while: a notice for one is ours to act on. */
const sent: string[] = [];
const SENT_KEEP = 50;

/** A send from this page: a notice answering it is acted on here. Returns the id. */
export function sentHere(clientId: string = crypto.randomUUID()): string {
  sent.push(clientId);
  if (sent.length > SENT_KEEP) sent.splice(0, sent.length - SENT_KEEP);
  return clientId;
}

/** Whether this page should do the notice's action now: its send asked for it, and it hasn't been done. Taken once. */
export function takeAction(msg: Pick<Msg, "action" | "actionFor">): boolean {
  if (!msg.action || !msg.actionFor || msg.action.kind === "confirm") return false;
  const i = sent.indexOf(msg.actionFor);
  if (i < 0) return false;
  sent.splice(i, 1);
  return true;
}

// ---------- what the button says ----------

/** The notice's button. */
export function actionLabel(a: NoticeAction): string {
  switch (a.kind) {
    case "diff":
      return a.scope === "turn" ? "Open Turn" : "Open Diff";
    case "usage":
      return "Open Usage";
    case "sessions":
      return a.query ? "Search" : "Open sessions";
    case "copy":
      return "Copy";
    case "export":
      return "Download";
    case "login":
      return "Open Credentials";
    case "side":
      return "Open side chat";
    case "open":
      return "Open it";
    case "confirm":
      return "Run";
  }
}

/** How an action went, by notice id, for its button ("Copied", "Couldn't copy"). */
export type ActionResult = "busy" | "done" | "failed";
const results = new Map<string, ActionResult>();
const listeners = new Set<() => void>();
export function setActionResult(msgId: string, r: ActionResult | undefined) {
  if (r) results.set(msgId, r);
  else results.delete(msgId);
  listeners.forEach((l) => l());
}
export function useActionResult(msgId: string): ActionResult | undefined {
  const now = () => results.get(msgId);
  return useSyncExternalStore((l) => (listeners.add(l), () => void listeners.delete(l)), now, now);
}

/** The button after it ran: copy and download say so. */
export function doneLabel(a: NoticeAction, r: ActionResult | undefined): string {
  if (r === "busy") return a.kind === "export" ? "Preparing…" : a.kind === "copy" ? "Copying…" : actionLabel(a);
  if (r === "failed") return a.kind === "copy" ? "Couldn't copy: try again" : a.kind === "export" ? "Couldn't download: try again" : actionLabel(a);
  if (r === "done") return a.kind === "copy" ? "Copied" : a.kind === "export" ? "Downloaded" : actionLabel(a);
  return actionLabel(a);
}

// ---------- the work, apart from the page ----------

/**
 * A reply's text for `/copy`: its parts as the page has them, any cut short or left out fetched
 * whole (`fetchPart`), joined as Copy joins them. `indexes` count the whole message; the page's
 * copy may have left its first `before` parts out (Msg.partsBefore).
 */
export async function copyTextOf(parts: Part[] | undefined, indexes: number[], fetchPart: (i: number) => Promise<Part>, before = 0): Promise<string> {
  const out: string[] = [];
  for (const i of indexes) {
    const have = i >= before ? parts?.[i - before] : undefined;
    const p = have && !have.truncated ? have : await fetchPart(i);
    if (p.type === "text" && p.text.trim()) out.push(p.text.trim());
  }
  return out.join("\n\n");
}

/** `/export`: the file's slices (exportTranscript), joined. */
export async function fetchExport(call: (a: { exportId?: string; offset?: number }) => Promise<{ exportId: string; name: string; chunk: string; done: boolean }>): Promise<{ name: string; text: string }> {
  let r = await call({});
  let text = r.chunk;
  for (let i = 0; !r.done && i < 10_000; i++) {
    r = await call({ exportId: r.exportId, offset: text.length });
    text += r.chunk;
  }
  return { name: r.name, text };
}

/** Saves `text` as a file named `name` (the browser's download). */
export function download(name: string, text: string, type = "text/markdown") {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** `/resume` bare: on a phone the session list is Home; elsewhere the search panel opens. With words, the search panel always. */
export const sessionsTarget = (query: string | undefined, phone: boolean): "home" | "search" => (!query && phone ? "home" : "search");

// ---------- where a notice's action goes ----------

/** Each open session view's doer, by its view key. */
const doers = new Map<string, (msg: Msg) => void>();

/** The session view `key` does the actions of notices for its page's sends. Returns the undo. */
export function onNoticeAction(key: string, f: (msg: Msg) => void): () => void {
  doers.set(key, f);
  return () => {
    if (doers.get(key) === f) doers.delete(key);
  };
}

/** A notice came in for the session `key`: done now if this page asked for it and that view is open. */
export function noticeArrived(key: string, msg: Msg) {
  const f = doers.get(key);
  if (!f || msg.role !== "notice" || !takeAction(msg)) return;
  setTimeout(() => f(msg), 0);
}
