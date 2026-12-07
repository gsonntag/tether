// OpenCode's store, read-only (SPEC §6: discovery and history start no process). OpenCode keeps
// everything in one SQLite database (paths.ts; probed on 1.19.6): `session` (one row each, a
// subagent's with `parent_id`), `message` and `part` (JSON in `data`, the same shapes its server's
// events carry), `project`. It's opened with `readonly: true`; OpenCode writes it in WAL mode, so a
// reader sees each committed write. Only the columns read here are relied on, and a row whose JSON
// doesn't parse is skipped, so a newer OpenCode that adds columns or part types still reads.

import { Database } from "bun:sqlite";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { ContextUse, Msg } from "../../../../shared/transcript";
import { msgOf, usedTokens, type OcMessage, type OcPart } from "./parts";
import { ocDbPath, ocModelsCache } from "./paths";
import { hostDbs } from "./hostConfig";

export interface OcSession {
  id: string;
  parentId?: string;
  directory: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  agent?: string;
  /** `{ id, providerID, variant }` as OpenCode stored it */
  model?: { id?: string; providerID?: string; variant?: string };
  /** the session's own permission rules, oldest first (later ones win) */
  permission?: { permission: string; pattern: string; action: string }[];
}

const open = new Map<string, { ino: number; db: Database }>();

/** A database, opened read-only once (again when it was replaced); undefined when there's none. */
function dbAt(path: string): Database | undefined {
  let ino: number;
  try {
    ino = statSync(path).ino;
  } catch {
    return undefined;
  }
  const had = open.get(path);
  if (had && had.ino === ino) return had.db;
  try {
    had?.db.close();
  } catch {}
  open.delete(path);
  try {
    const db = new Database(path, { readonly: true });
    open.set(path, { ino, db });
    return db;
  } catch {
    return undefined;
  }
}

/** Closes the cached handles (tests that swap databases). */
export function closeStore() {
  for (const o of open.values())
    try {
      o.db.close();
    } catch {}
  open.clear();
  where.clear();
}

/**
 * Every store: the person's own OpenCode database, and each private host's (Tether-managed
 * sources, sources.ts). Discovery and history read them all alike.
 */
export const stores = () => [ocDbPath(), ...hostDbs()];

/** A query's rows in one store; none when it isn't there or the query fails (a table missing in another version). */
function rowsIn<T>(path: string | undefined, sql: string, ...params: (string | number)[]): T[] {
  const d = path ? dbAt(path) : undefined;
  if (!d) return [];
  try {
    return d.query(sql).all(...params) as T[];
  } catch {
    return [];
  }
}

/** Which store has a session (remembered once found). */
const where = new Map<string, string>();
export function storeOf(id: string): string | undefined {
  const known = where.get(id);
  if (known && rowsIn(known, "SELECT 1 AS x FROM session WHERE id = ?", id).length) return known;
  where.delete(id);
  for (const path of stores())
    if (rowsIn(path, "SELECT 1 AS x FROM session WHERE id = ?", id).length) {
      where.set(id, path);
      return path;
    }
  return undefined;
}

/** A query about one session, in its store. */
const rows = <T>(id: string, sql: string, ...params: (string | number)[]): T[] => rowsIn<T>(storeOf(id), sql, ...params);

const json = <T>(s: unknown): T | undefined => {
  if (typeof s !== "string" || !s) return undefined;
  try {
    return JSON.parse(s) as T;
  } catch {
    return undefined;
  }
};

function sessionOf(r: any): OcSession | undefined {
  if (typeof r?.id !== "string" || typeof r.directory !== "string") return undefined;
  return {
    id: r.id,
    ...(r.parent_id ? { parentId: r.parent_id } : {}),
    directory: r.directory,
    title: typeof r.title === "string" ? r.title : "",
    createdAt: Number(r.time_created) || 0,
    updatedAt: Number(r.time_updated) || Number(r.time_created) || 0,
    archived: r.time_archived != null,
    ...(typeof r.agent === "string" && r.agent ? { agent: r.agent } : {}),
    ...(json(r.model) ? { model: json(r.model) } : {}),
    ...(Array.isArray(json(r.permission)) ? { permission: json(r.permission) } : {}),
  };
}

/** Main sessions (not subagents, not archived in OpenCode), newest first; `directory`/`since` narrow it. */
export function listRoots(opts?: { directory?: string; since?: number }): OcSession[] {
  const clauses = ["parent_id IS NULL", "time_archived IS NULL"];
  const params: (string | number)[] = [];
  if (opts?.directory) clauses.push("directory = ?"), params.push(opts.directory);
  if (opts?.since) clauses.push("time_updated >= ?"), params.push(opts.since);
  return stores()
    .flatMap((path) => rowsIn(path, `SELECT * FROM session WHERE ${clauses.join(" AND ")} ORDER BY time_updated DESC`, ...params))
    .map(sessionOf)
    .filter((s): s is OcSession => !!s)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** One session (a subagent's too), archived or not. */
export function getSession(id: string): OcSession | undefined {
  return sessionOf(rows(id, "SELECT * FROM session WHERE id = ?", id)[0]);
}

/** A session's subagents: the sessions it started, oldest first. */
export function childrenOf(parentId: string): OcSession[] {
  return rows(parentId, "SELECT * FROM session WHERE parent_id = ? ORDER BY time_created", parentId)
    .map(sessionOf)
    .filter((s): s is OcSession => !!s);
}

/** A session's messages with their parts, oldest first, as OpenCode stored them. */
export function rawHistory(id: string): { info: OcMessage; parts: OcPart[] }[] {
  const parts = new Map<string, OcPart[]>();
  for (const r of rows<{ id: string; message_id: string; data: string }>(id, "SELECT id, message_id, data FROM part WHERE session_id = ? ORDER BY message_id, id", id)) {
    const p = json<OcPart>(r.data);
    if (!p) continue;
    const list = parts.get(r.message_id) ?? [];
    list.push({ ...p, id: r.id, messageID: r.message_id });
    parts.set(r.message_id, list);
  }
  const out: { info: OcMessage; parts: OcPart[] }[] = [];
  for (const r of rows<{ id: string; data: string; time_created: number }>(id, "SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created, id", id)) {
    const info = json<OcMessage>(r.data);
    if (!info || (info.role !== "user" && info.role !== "assistant")) continue;
    out.push({ info: { ...info, id: r.id, time: { ...info.time, created: info.time?.created ?? r.time_created } }, parts: parts.get(r.id) ?? [] });
  }
  return out;
}

/** A session's transcript. */
export function readMsgs(id: string): Msg[] {
  return rawHistory(id)
    .map(({ info, parts }) => msgOf(info, parts))
    .filter((m): m is Msg => !!m);
}

/**
 * A session's store revision: changes when any of its rows does. Every session shares one
 * database, so its file's time says only that something changed somewhere.
 */
export function sessionRevision(id: string): string | undefined {
  const s = rows<{ u: number }>(id, "SELECT time_updated AS u FROM session WHERE id = ?", id)[0];
  if (!s) return undefined;
  const m = rows<{ n: number; u: number }>(id, "SELECT count(*) AS n, max(time_updated) AS u FROM message WHERE session_id = ?", id)[0];
  const p = rows<{ n: number; u: number }>(id, "SELECT count(*) AS n, max(time_updated) AS u FROM part WHERE session_id = ?", id)[0];
  return `${s.u}:${m?.n ?? 0}:${m?.u ?? 0}:${p?.n ?? 0}:${p?.u ?? 0}`;
}

/** When a session last changed (ms): its newest row. */
export function sessionChangedAt(id: string): number | undefined {
  const s = rows<{ u: number }>(id, "SELECT time_updated AS u FROM session WHERE id = ?", id)[0];
  if (!s) return undefined;
  const m = rows<{ u: number }>(id, "SELECT max(time_updated) AS u FROM message WHERE session_id = ?", id)[0];
  const p = rows<{ u: number }>(id, "SELECT max(time_updated) AS u FROM part WHERE session_id = ?", id)[0];
  return Math.max(Number(s.u) || 0, Number(m?.u) || 0, Number(p?.u) || 0);
}

/** A session's database file (the person's own by default) and its write-ahead log, as one stamp: cheap to check before any query. */
export function fileStamp(id?: string): string {
  const path = (id && storeOf(id)) || ocDbPath();
  return [path, `${path}-wal`]
    .map((f) => {
      try {
        const s = statSync(f);
        return `${s.ino}:${s.mtimeMs}:${s.size}`;
      } catch {
        return "-";
      }
    })
    .join("|");
}

// ---------- context ----------

/** Context windows OpenCode's server reported (`/config/providers`), by `<provider>/<model>`: they cover config-defined models too. */
export const knownWindows = new Map<string, number>();

let catalog: { stamp: string; windows: Map<string, number> } | undefined;

/** A model's context window: from OpenCode's server when seen, else its cached models.dev catalog. */
export function contextWindow(providerID: string | undefined, modelID: string | undefined): number | undefined {
  if (!providerID || !modelID) return undefined;
  const known = knownWindows.get(`${providerID}/${modelID}`);
  if (known) return known;
  const file = ocModelsCache();
  let stamp = "";
  try {
    const s = statSync(file);
    stamp = `${s.mtimeMs}:${s.size}`;
  } catch {
    return undefined;
  }
  if (catalog?.stamp !== stamp) {
    const windows = new Map<string, number>();
    try {
      const all = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
      for (const [p, provider] of Object.entries<any>(all ?? {}))
        for (const [m, model] of Object.entries<any>(provider?.models ?? {})) {
          const c = Number(model?.limit?.context);
          if (c > 0) windows.set(`${p}/${m}`, c);
        }
    } catch {}
    catalog = { stamp, windows };
  }
  return catalog.windows.get(`${providerID}/${modelID}`);
}

/** The session's context as its last assistant message left it, when its model's window is known. */
export function storedContext(id: string): ContextUse | undefined {
  for (const r of rows<{ data: string }>(id, "SELECT data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 50", id)) {
    const m = json<OcMessage>(r.data);
    if (m?.role !== "assistant") continue;
    const used = usedTokens(m.tokens);
    if (!used) continue;
    const total = contextWindow(m.providerID, m.modelID);
    return total ? { used, total } : undefined;
  }
  return undefined;
}

/** Approvals saved as "always" for a session's project (OpenCode's `permission` table): `<permission> <pattern>` each. */
export function savedAllows(sessionId: string): string[] {
  return rows<{ action: string; resource: string }>(sessionId, "SELECT p.action AS action, p.resource AS resource FROM permission p JOIN session s ON s.project_id = p.project_id WHERE s.id = ?", sessionId).map((r) => `${r.action} ${r.resource}`.trim());
}
