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

// The JSON is OpenCode's, and a newer version may change a field's type: every field is checked
// where it's read, a part that still can't be shown is skipped, never the whole transcript.
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** The subagent session a `task` call started (its metadata names it once it runs). */
export const taskChild = (p: OcPart): string | undefined => str(obj(obj(p.state)?.metadata)?.sessionId) || undefined;

/** One tool call as a ToolPart. Its id is the part's (callIDs are the provider's, and may repeat). */
export function toolOf(p: OcPart): ToolPart {
  const name = str(p.tool) || "tool";
  const state = obj(p.state) as OcToolState | undefined;
  const input = obj(state?.input) ?? {};
  const status = STATUS[str(state?.status) ?? "running"] ?? "running";
  const output = state?.status === "error" ? str(state.error) : str(state?.output);
  const child = name === "task" ? taskChild(p) : undefined;
  return {
    type: "tool",
    id: p.id,
    name,
    input,
    status,
    ...classifyTool(name, input),
    ...(output !== undefined ? { output } : {}),
    ...(child ? { childSessionId: `opencode:${child}` } : {}),
  };
}

function shownPart(p: OcPart): Part | undefined {
  switch (p.type) {
    case "text": {
      // Synthetic text is OpenCode's own (a file's contents read in for the model), not anyone's words.
      const text = str(p.text);
      return p.synthetic === true || p.ignored === true || !text ? undefined : { type: "text", text };
    }
    case "reasoning": {
      const text = str(p.text);
      return text ? { type: "thinking", text } : undefined;
    }
    case "tool":
      return toolOf(p);
    case "file": {
      const url = str(p.url);
      const mime = str(p.mime);
      const data = url?.match(/^data:([^;,]+);base64,(.*)$/s);
      if (data && mime?.startsWith("image/")) return { type: "image", mimeType: mime, data: data[2]! };
      return { type: "text", text: `[Attached: ${str(p.filename) || url || "a file"}]` };
    }
    case "agent": {
      const name = str(p.name);
      return name ? { type: "text", text: `@${name}` } : undefined;
    }
    case "subtask":
      return { type: "text", text: str(p.prompt) || str(p.description) || "" };
    default:
      return undefined;
  }
}

/** A part as the transcript shows it; undefined for bookkeeping, for what the model alone sees, and for a part whose JSON isn't a shape Tether knows. */
export function partOf(p: OcPart): Part | undefined {
  if (!obj(p) || typeof p.id !== "string" || typeof p.type !== "string") return undefined;
  try {
    return shownPart(p);
  } catch {
    return undefined;
  }
}

/** Why an assistant message ended in error; a stop (abort) isn't an error. */
export function errorOf(m: OcMessage): string | undefined {
  const error = obj(m.error);
  if (!error || error.name === "MessageAbortedError") return undefined;
  return str(obj(error.data)?.message) || str(error.name) || "Failed";
}

/**
 * One OpenCode message as a transcript message; undefined when there's nothing to show (a user
 * message of only synthetic parts, a compaction's summary, which the transcript leaves out) or when
 * it isn't a message Tether can read.
 */
export function msgOf(m: OcMessage, parts: OcPart[]): Msg | undefined {
  if (!obj(m) || typeof m.id !== "string" || (m.role !== "user" && m.role !== "assistant")) return undefined;
  const list = Array.isArray(parts) ? parts.filter((p) => !!obj(p)) : [];
  const ts = num(obj(m.time)?.created) ?? 0;
  if (m.role === "user" && list.some((p) => p.type === "compaction")) return { id: m.id, role: "notice", level: "info", ts, parts: [{ type: "text", text: "Conversation compacted" }] };
  if (m.role === "assistant" && m.summary === true) return undefined;
  const shown = list.map(partOf).filter((p): p is Part => !!p);
  const error = m.role === "assistant" ? errorOf(m) : undefined;
  if (!shown.length && !error && m.role === "user") return undefined;
  const model = m.role === "assistant" ? modelKey(str(m.providerID), str(m.modelID)) : undefined;
  return { id: m.id, role: m.role, ts, parts: shown, ...(model ? { model } : {}), ...(error ? { error } : {}) };
}

/** The context in use after an assistant message: what its last step sent and got (OpenCode's own count). */
export function usedTokens(t: OcTokens | undefined): number | undefined {
  if (!t || !obj(t)) return undefined;
  const n = (v: unknown) => num(v) ?? 0;
  const cache = obj(t.cache);
  const sum = n(t.input) + n(t.output) + n(t.reasoning) + n(cache?.read) + n(cache?.write);
  const used = n(t.total) || sum;
  return used > 0 ? used : undefined;
}
