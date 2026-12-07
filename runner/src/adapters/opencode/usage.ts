import { Database } from "bun:sqlite";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { keyOf, OWN, type UsageRecords, type Rec } from "../../modules/usage/parse";
import type { UsageSource } from "../../modules/usage/scan";
import { modelKey, type OcMessage } from "./parts";
import { ocDbPath } from "./paths";

interface UsageRow {
  id: string;
  session_id: string;
  directory: string;
  time_created: number;
  data: string;
}

const tokens = (value: number | undefined) => typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

function record(row: UsageRow): Rec | undefined {
  let message: OcMessage | null;
  try {
    message = JSON.parse(row.data);
  } catch {
    return undefined;
  }
  if (message?.role !== "assistant") return undefined;
  const usage = message.tokens;
  const input = tokens(usage?.input);
  const output = tokens(usage?.output) + tokens(usage?.reasoning);
  const read = tokens(usage?.cache?.read);
  const write = tokens(usage?.cache?.write);
  const usd = typeof message.cost === "number" && Number.isFinite(message.cost) && message.cost >= 0 ? message.cost : undefined;
  if (!input && !output && !read && !write && !usd) return undefined;
  const model = modelKey(message.providerID, message.modelID) ?? "unknown";
  return [keyOf(`opencode:${row.id}`), Math.floor(row.time_created / 1000), model, input, output, read, write, 0, OWN, usd];
}

/**
 * One database's recent usage. Pass an explicit path, and its source, for a Tether-managed store
 * (a private host's, sources.ts): its requests are on that key, priced from the ledger, not by
 * OpenCode (which has no rates for Tether's providers).
 */
export function opencodeUsageSource(path = ocDbPath(), source?: string): UsageSource {
  const id = resolve(path);
  return {
    id,
    async read(cutoff, stopped) {
      const sessions = new Map<string, UsageRecords>();
      try {
        await stat(id);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return sessions;
        throw e;
      }
      const db = new Database(id, { readonly: true });
      try {
        const rows = db.query<UsageRow, [number]>(`
          SELECT m.id, m.session_id, m.time_created, m.data, s.directory
          FROM message m JOIN session s ON s.id = m.session_id
          WHERE m.time_created >= ?
        `).iterate(cutoff);
        let count = 0;
        for (const row of rows) {
          if (++count % 500 === 0) await Bun.sleep(0);
          if (stopped()) break;
          const rec = record(row);
          if (!rec) continue;
          // A private host's OpenCode prices nothing of Tether's providers: its $0 isn't a price.
          if (source) rec[9] = undefined;
          const key = `${id}:${row.session_id}`;
          let state = sessions.get(key);
          if (!state) {
            state = { harness: "opencode", session: row.session_id, project: row.directory, recs: [], ...(source ? { private: true, provider: source } : {}) };
            sessions.set(key, state);
          }
          state.recs.push(rec);
        }
        return sessions;
      } finally {
        db.close();
      }
    },
  };
}
