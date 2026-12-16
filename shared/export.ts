// `/export` (SPEC §9 Commands): a session's transcript as Markdown, for the page to download. Pure,
// built by the runner from the whole transcript it holds (exportTranscript).

import { AGENT_NAMES, type HarnessId, type Msg, type Part } from "./transcript";

/** A tool call's output past this many characters is cut in the file (the session keeps it whole). */
export const EXPORT_OUTPUT_MAX = 4000;

/** A fence longer than any run of backticks in `text`, so the block can't end early. */
const fence = (text: string) => "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
const block = (text: string, lang = "") => {
  const f = fence(text);
  return `${f}${lang}\n${text.replace(/\n$/, "")}\n${f}`;
};

const cut = (text: string, max = EXPORT_OUTPUT_MAX) => (text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text);

/** What a tool call is about, in a line: its command, its file, else its input. */
function toolLine(p: Extract<Part, { type: "tool" }>): string {
  const about = p.command ?? p.path ?? (p.input === undefined ? "" : JSON.stringify(p.input));
  return `**${p.name}**${about ? ` \`${cut(about, 300).replace(/`/g, "'").replace(/\n/g, " ")}\`` : ""}${p.status === "error" ? " (failed)" : ""}`;
}

function partText(p: Part): string | undefined {
  switch (p.type) {
    case "text":
      return p.text.trim() ? p.text.trim() : undefined;
    case "thinking":
      return undefined;
    case "image":
      return "*[image]*";
    case "tool": {
      const out = p.output?.trim();
      return out ? `${toolLine(p)}\n\n${block(cut(out))}` : toolLine(p);
    }
  }
}

/** Who said it, as the file's heading names them. */
function speaker(m: Msg, harness: HarnessId): string {
  if (m.role === "assistant") return AGENT_NAMES[harness];
  if (m.role === "notice") return "Tether";
  if (m.origin) return m.origin.name ? `From ${m.origin.name}` : "From elsewhere";
  return "You";
}

/** The file's name: the title, safe for any filesystem, and the date. */
export function exportName(title: string, at: number): string {
  const slug = title.normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/\s+/g, "-").slice(0, 60) || "session";
  return `${slug}-${new Date(at).toISOString().slice(0, 10)}.md`;
}

/** The transcript as Markdown: a heading, then each message under who said it; thinking left out, long outputs cut. */
export function transcriptMarkdown(msgs: readonly Msg[], o: { title: string; harness: HarnessId; projectPath: string; at: number }): string {
  const out = [`# ${o.title || "Untitled"}`, "", `${AGENT_NAMES[o.harness]} in \`${o.projectPath}\`, exported ${new Date(o.at).toISOString().replace("T", " ").slice(0, 16)} UTC.`];
  for (const m of msgs) {
    const parts = m.parts.flatMap((p) => partText(p) ?? []);
    if (!parts.length) continue;
    out.push("", `## ${speaker(m, o.harness)}`, "", parts.join("\n\n"));
  }
  return `${out.join("\n")}\n`;
}
