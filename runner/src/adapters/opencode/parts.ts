// OpenCode's messages and parts (probed on 1.19.6) in Tether's transcript shapes (SPEC §5). The same
// JSON comes from the store's `message.data` / `part.data` columns and from `opencode serve`'s
// events (`message.updated`, `message.part.updated`), so the reader and the live driver share this.
//
// A message is user or assistant; its parts are `text`, `reasoning`, `tool` (one call, with its
// state: pending → running → completed | error), `file`, `agent`, `subtask`, `compaction`, and
// bookkeeping (`step-start`, `step-finish`, `snapshot`, `patch`, `retry`) that Tether doesn't show.

import type { Msg, Part, ToolPart, ToolStatus } from "../../../../shared/transcript";
import { classifyTool } from "../toolKind";

export interface OcTokens {
  total?: number;
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: { read?: number; write?: number };
}

export interface OcMessage {
  id: string;
  sessionID?: string;
  role: "user" | "assistant";
  time?: { created?: number; completed?: number };
  /** assistant: what produced it */
  modelID?: string;
  providerID?: string;
  /** user: what it asked for */
  model?: { providerID?: string; modelID?: string; variant?: string };
  variant?: string;
  agent?: string;
  mode?: string;
  error?: { name?: string; data?: { message?: string } };
  tokens?: OcTokens;
  cost?: number;
  finish?: string;
  /** assistant: a compaction's summary */
  summary?: boolean | object;
  parentID?: string;
}

export interface OcToolState {
  status?: "pending" | "running" | "completed" | "error";
  input?: Record<string, unknown>;
  output?: string;
  error?: string;
  title?: string;
  metadata?: Record<string, unknown>;
  time?: { start?: number; end?: number };
}

export interface OcPart {
  id: string;
  messageID?: string;
  sessionID?: string;
  type: string;
  text?: string;
  synthetic?: boolean;
  ignored?: boolean;
  tool?: string;
  callID?: string;
  state?: OcToolState;
  mime?: string;
  url?: string;
  filename?: string;
  name?: string;
  description?: string;
  prompt?: string;
  agent?: string;
}

/** Tether's id for an OpenCode model: `<provider>/<model>`, as OpenCode's own `--model` takes it. */
export const modelKey = (providerID: string | undefined, modelID: string | undefined) => (providerID && modelID ? `${providerID}/${modelID}` : modelID || undefined);

/** `<provider>/<model>` back into OpenCode's two fields (the provider is up to the first slash). */
export function splitModel(model: string): { providerID: string; modelID: string } | undefined {
  const i = model.indexOf("/");
  return i > 0 && i < model.length - 1 ? { providerID: model.slice(0, i), modelID: model.slice(i + 1) } : undefined;
}

const STATUS: Record<string, ToolStatus> = { pending: "running", running: "running", completed: "done", error: "error" };

/** The subagent session a `task` call started (its metadata names it once it runs). */
export const taskChild = (p: OcPart): string | undefined => {
  const id = p.state?.metadata?.sessionId;
  return typeof id === "string" && id ? id : undefined;
};

/** One tool call as a ToolPart. Its id is the part's (callIDs are the provider's, and may repeat). */
export function toolOf(p: OcPart): ToolPart {
  const name = p.tool ?? "tool";
  const input = p.state?.input ?? {};
  const status = STATUS[p.state?.status ?? "running"] ?? "running";
  const output = p.state?.status === "error" ? p.state.error : p.state?.output;
  const child = name === "task" ? taskChild(p) : undefined;
  return {
    type: "tool",
    id: p.id,
    name,
    input,
    status,
    ...classifyTool(name, input),
    ...(typeof output === "string" ? { output } : {}),
    ...(child ? { childSessionId: `opencode:${child}` } : {}),
  };
}

/** A part as the transcript shows it; undefined for bookkeeping and for what the model alone sees. */
export function partOf(p: OcPart): Part | undefined {
  switch (p.type) {
    case "text":
      // Synthetic text is OpenCode's own (a file's contents read in for the model), not anyone's words.
      return p.synthetic || p.ignored || !p.text ? undefined : { type: "text", text: p.text };
    case "reasoning":
      return p.text ? { type: "thinking", text: p.text } : undefined;
    case "tool":
      return toolOf(p);
    case "file": {
      const data = p.url?.match(/^data:([^;,]+);base64,(.*)$/s);
      if (data && p.mime?.startsWith("image/")) return { type: "image", mimeType: p.mime, data: data[2]! };
      return { type: "text", text: `[Attached: ${p.filename || p.url || "a file"}]` };
    }
    case "agent":
      return p.name ? { type: "text", text: `@${p.name}` } : undefined;
    case "subtask":
      return { type: "text", text: p.prompt || p.description || "" };
    default:
      return undefined;
  }
}

/** Why an assistant message ended in error; a stop (abort) isn't an error. */
export function errorOf(m: OcMessage): string | undefined {
  if (!m.error || m.error.name === "MessageAbortedError") return undefined;
  return m.error.data?.message || m.error.name || "Failed";
}

/**
 * One OpenCode message as a transcript message; undefined when there's nothing to show (a user
 * message of only synthetic parts, a compaction's summary, which the transcript leaves out).
 */
export function msgOf(m: OcMessage, parts: OcPart[]): Msg | undefined {
  const ts = m.time?.created ?? 0;
  if (m.role === "user" && parts.some((p) => p.type === "compaction")) return { id: m.id, role: "notice", level: "info", ts, parts: [{ type: "text", text: "Conversation compacted" }] };
  if (m.role === "assistant" && m.summary === true) return undefined;
  const shown = parts.map(partOf).filter((p): p is Part => !!p);
  const error = m.role === "assistant" ? errorOf(m) : undefined;
  if (!shown.length && !error && m.role === "user") return undefined;
  const model = m.role === "assistant" ? modelKey(m.providerID, m.modelID) : undefined;
  return { id: m.id, role: m.role, ts, parts: shown, ...(model ? { model } : {}), ...(error ? { error } : {}) };
}

/** The context in use after an assistant message: what its last step sent and got (OpenCode's own count). */
export function usedTokens(t: OcTokens | undefined): number | undefined {
  if (!t) return undefined;
  const sum = (t.input ?? 0) + (t.output ?? 0) + (t.reasoning ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0);
  const used = t.total || sum;
  return used > 0 ? used : undefined;
}
