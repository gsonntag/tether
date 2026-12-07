import type { Msg } from "../../../../shared/transcript";
import { rawHistory } from "./db";
import { msgOf, partOf } from "./parts";

/** Wire to Adapter.move.exportHistory for both native and context moves. */
export async function exportHistory(nativeId: string): Promise<Msg[]> {
  const raw = rawHistory(nativeId);
  const summaries = new Map<string, string>();
  const notices = new Set(raw.filter(({ info, parts }) => info.role === "user" && parts.some((p) => p.type === "compaction")).map(({ info }) => info.id));
  const history: Msg[] = [];
  for (const { info, parts } of raw) {
    if (info.role === "assistant" && info.summary === true) {
      const summary = parts.map(partOf).flatMap((p) => p?.type === "text" ? [p.text] : []).join("\n");
      if (!summary) continue;
      if (info.parentID && notices.has(info.parentID)) {
        const previous = summaries.get(info.parentID);
        summaries.set(info.parentID, previous ? `${previous}\n\n${summary}` : summary);
      } else {
        history.push({ id: info.id, role: "notice", ts: info.time?.created ?? 0, parts: [], compactSummary: summary });
      }
      continue;
    }
    const message = msgOf(info, parts);
    if (message) history.push(message);
  }
  for (const message of history) {
    const summary = summaries.get(message.id);
    if (summary) message.compactSummary = summary;
  }
  return history;
}
