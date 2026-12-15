// Transcript search (searchTranscripts): every stored session's own transcript file, read raw, newest
// sessions first. A line is parsed only when it holds the words somewhere, so most of a store is
// skipped unread. It stops at `limit` sessions or its time budget, whichever comes first.

import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type { TranscriptHit } from "../../../../shared/protocol";
import type { Module } from "..";
import { entryText, snippet } from "./search";

const BUDGET_MS = 5000;
const SNIPPETS = 3;
const COUNT_CAP = 99;

export const searchModule: Module = {
  name: "search",
  start(ctx) {
    ctx.ops.register("searchTranscripts", async ({ query, limit }) => {
      const q = typeof query === "string" ? query.trim().toLowerCase() : "";
      if (q.length < 2 || q.length > 200) return { hits: [] };
      const max = typeof limit === "number" && limit > 0 ? Math.min(limit, 100) : 40;
      const sessions = (await ctx.sessions.all?.()) ?? ctx.sessions.list();
      const until = Date.now() + BUDGET_MS;
      const hits: TranscriptHit[] = [];
      let partial = false;
      for (const s of sessions) {
        if (s.parentSessionId || (ctx.hiddenFolder?.(s.projectPath) ?? false)) continue;
        if (hits.length >= max) break;
        if (Date.now() > until) {
          partial = true;
          break;
        }
        // The title counts too: a session named for the words is a hit even if nothing said them.
        const titled = s.title.toLowerCase().includes(q);
        const file = await ctx.sessions.storeFile?.(s.id, s.projectPath).catch(() => undefined);
        const found = file ? await scan(file, q, until).catch(() => undefined) : undefined;
        if (!titled && !found?.count) continue;
        hits.push({
          sessionId: s.id,
          title: s.title,
          projectPath: s.projectPath,
          harness: s.harness,
          updatedAt: s.updatedAt,
          ...(s.archived ? { archived: true } : {}),
          count: found?.count ?? 0,
          snippets: found?.snippets ?? [],
        });
      }
      return { hits, ...(partial ? { partial: true } : {}) };
    });
  },
};

async function scan(file: string, q: string, until: number) {
  const snippets: TranscriptHit["snippets"] = [];
  let count = 0;
  const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.toLowerCase().includes(q)) continue;
      const said = entryText(line);
      const text = said && snippet(said.text, q);
      if (!said || !text) continue;
      count++;
      if (snippets.length < SNIPPETS) snippets.push({ role: said.role, text });
      if (count >= COUNT_CAP || Date.now() > until) break;
    }
  } finally {
    lines.close();
  }
  return { count, snippets };
}
