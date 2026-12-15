// Transcript search's pure part: what a store line says and the words around a match. A store is
// one JSON entry per line (Claude Code: {type, message: {role, content}}; Codex: {type:
// "response_item", payload: {type: "message", role, content}}); the text is in `text` fields or a
// string `content`. Tool calls and their output aren't searched: only what the person and the agent said.

export type Role = "user" | "assistant";

const MAX_DEPTH = 6;

/** The words in one store entry and who said them; undefined for anything else (tool output, metadata). */
export function entryText(line: string): { role: Role; text: string } | undefined {
  let e: unknown;
  try {
    e = JSON.parse(line);
  } catch {
    return;
  }
  if (!e || typeof e !== "object") return;
  const o = e as Record<string, unknown>;
  const msg = (o.message ?? o.payload) as Record<string, unknown> | undefined;
  if (!msg || typeof msg !== "object") return;
  if (o.payload && (msg as { type?: unknown }).type !== "message") return;
  const role = (msg.role ?? o.type) as unknown;
  if (role !== "user" && role !== "assistant") return;
  // Claude's meta entries (command output, caveats) aren't what anyone said.
  if (o.isMeta === true) return;
  const parts: string[] = [];
  collect(msg.content, parts, 0);
  const text = parts.join("\n").trim();
  return text ? { role, text } : undefined;
}

function collect(v: unknown, out: string[], depth: number) {
  if (depth > MAX_DEPTH || v == null) return;
  if (typeof v === "string") return void out.push(v);
  if (Array.isArray(v)) return v.forEach((x) => collect(x, out, depth + 1));
  if (typeof v !== "object") return;
  const o = v as Record<string, unknown>;
  // Only text blocks: a tool_result's content, a tool_use's input and thinking aren't said.
  const type = o.type;
  if (typeof type === "string" && !["text", "input_text", "output_text"].includes(type)) return;
  if (typeof o.text === "string") out.push(o.text);
}

/** `text` around the first match of `query` (already lower case), on one line, about `width` long. */
export function snippet(text: string, query: string, width = 160): string | undefined {
  const flat = text.replace(/\s+/g, " ");
  const at = flat.toLowerCase().indexOf(query);
  if (at < 0) return;
  const before = Math.max(0, Math.floor((width - query.length) / 3));
  const start = Math.max(0, at - before);
  const end = Math.min(flat.length, start + width);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end).trim()}${end < flat.length ? "…" : ""}`;
}
