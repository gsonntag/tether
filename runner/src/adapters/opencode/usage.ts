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

const tokens = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

/** What a message's steps used: OpenCode keeps only the last step's tokens on the message, and each step's on its `step-finish` part. */
interface Steps {
  input: number;
  output: number;
  read: number;
  write: number;
  usd: number;
}

function stepOf(data: string): Steps | undefined {
  let p: any;
  try {
    p = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (p?.type !== "step-finish" || !p.tokens || typeof p.tokens !== "object") return undefined;
  const t = p.tokens;
  return { input: tokens(t.input), output: tokens(t.output) + tokens(t.reasoning), read: tokens(t.cache?.read), write: tokens(t.cache?.write), usd: typeof p.cost === "number" && Number.isFinite(p.cost) && p.cost > 0 ? p.cost : 0 };
}

export function record(row: UsageRow, steps?: Steps): Rec | undefined {
  let message: OcMessage | null;
  try {
    message = JSON.parse(row.data);
  } catch {
    return undefined;
  }
  if (message?.role !== "assistant") return undefined;
  const usage = message.tokens;
  // The steps' sum when they're there; the message's own (its last step) otherwise.
  const input = steps ? steps.input : tokens(usage?.input);
  const output = steps ? steps.output : tokens(usage?.output) + tokens(usage?.reasoning);
  const read = steps ? steps.read : tokens(usage?.cache?.read);
  const write = steps ? steps.write : tokens(usage?.cache?.write);
  // The message's cost adds up its steps already.
  const cost = typeof message.cost === "number" && Number.isFinite(message.cost) && message.cost >= 0 ? message.cost : undefined;
  const used = input + output + read + write > 0;
  // A cost of 0 with tokens used is a model OpenCode has no price for (a custom provider's): unpriced, not free.
  const usd = cost !== undefined && (cost > 0 || !used) ? cost : steps?.usd ? steps.usd : undefined;
  if (!used && !usd) return undefined;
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
        // A fork (and a moved session) copies its messages under new ids, keeping each one's own
        // creation time in its data: a copy is older than the session it's in, and is left out
        // (the original counts it).
        // (A row whose JSON is broken is passed on as is: record() skips it.)
        const created = `CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.time.created') END`;
        const own = `${created} IS NULL OR s.time_created IS NULL OR ${created} >= s.time_created`;
        const steps = new Map<string, Steps>();
        for (const p of db.query<{ message_id: string; data: string }, [number]>(`
          SELECT p.message_id, p.data FROM part p JOIN message m ON m.id = p.message_id JOIN session s ON s.id = m.session_id
          WHERE m.time_created >= ? AND (${own}) AND (CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.type') END) = 'step-finish'
        `).iterate(cutoff)) {
          if (stopped()) break;
          const st = stepOf(p.data);
          if (!st) continue;
          const had = steps.get(p.message_id);
          steps.set(p.message_id, had ? { input: had.input + st.input, output: had.output + st.output, read: had.read + st.read, write: had.write + st.write, usd: had.usd + st.usd } : st);
        }
        const rows = db.query<UsageRow, [number]>(`
          SELECT m.id, m.session_id, m.time_created, m.data, s.directory
          FROM message m JOIN session s ON s.id = m.session_id
          WHERE m.time_created >= ? AND (${own})
        `).iterate(cutoff);
        let count = 0;
        for (const row of rows) {
          if (++count % 500 === 0) await Bun.sleep(0);
          if (stopped()) break;
          const rec = record(row, steps.get(row.id));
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
