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

/**
 * Every store: the person's own OpenCode database, and each private host's (Tether-managed
 * sources, sources.ts). Discovery and history read them all alike.
 */
export const stores = () => [ocDbPath(), ...hostDbs()];

/** A database, opened read-only once (again when it was replaced); undefined when there's none. */
function db(path = ocDbPath()): Database | undefined {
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
    const d = new Database(path, { readonly: true });
    // A reader in WAL mode waits only on a checkpoint or recovery: wait that out rather than fail.
    d.run("PRAGMA busy_timeout = 250");
    open.set(path, { ino, db: d });
    return d;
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
  stamps.clear();
  where.clear();
}

/** SQLite's "locked" answers: OpenCode is writing, or checkpointing its WAL. */
const isBusy = (e: unknown) => /SQLITE_(BUSY|LOCKED)|database is locked|database table is locked/i.test(`${(e as { code?: string })?.code ?? ""} ${(e as Error)?.message ?? ""}`);
/** A table or column this OpenCode version doesn't have: read as nothing, so another version still lists. */
const isSchema = (e: unknown) => /no such (table|column)/i.test((e as Error)?.message ?? "");
const BUSY_TRIES = 4;

/**
 * Runs `read` on the store: `none` when there's no store (or another version lacks the table). A
 * lock is waited out briefly (the connection's busy timeout, then a few retries); any other
 * failure, or a lock that outlasts them, throws, so a caller never takes a failed read for an
 * empty one.
 */
function withDb<T>(read: (d: Database) => T, none: T, path?: string): T {
  for (let attempt = 1; ; attempt++) {
    const d = db(path);
    if (!d) return none;
    try {
      return read(d);
    } catch (e) {
      if (isSchema(e)) return none;
      if (!isBusy(e) || attempt >= BUSY_TRIES) throw e;
      Bun.sleepSync(25 * attempt);
    }
  }
}

/** A query's rows in a store, the person's own by default (see withDb). */
function rowsAt<T>(path: string | undefined, sql: string, ...params: (string | number)[]): T[] {
  return withDb((d) => d.query(sql).all(...params) as T[], [], path);
}
const rows = <T>(sql: string, ...params: (string | number)[]): T[] => rowsAt<T>(undefined, sql, ...params);

/** Which store has a session (remembered once found); the person's own when none does. */
const where = new Map<string, string>();
export function storeOf(id: string): string {
  const has = (path: string) => !!quiet(() => rowsAt(path, "SELECT 1 AS x FROM session WHERE id = ?", id).length);
  const known = where.get(id);
  if (known && has(known)) return known;
  where.delete(id);
  const hosts = hostDbs();
  for (const path of hosts)
    if (has(path)) {
      where.set(id, path);
      return path;
    }
  return ocDbPath();
}
/** A query about one session, in its store. */
const rowsOf = <T>(id: string, sql: string, ...params: (string | number)[]): T[] => rowsAt<T>(storeOf(id), sql, ...params);

/** Several queries in one read transaction: one snapshot of a store, never half of a write. */
function snapshot<T>(read: (q: <R>(sql: string, ...params: (string | number)[]) => R[]) => T, none: T, path?: string): T {
  return withDb((d) => d.transaction(() => read(<R>(sql: string, ...params: (string | number)[]) => d.query(sql).all(...params) as R[]))(), none, path);
}

/** `f()`, or undefined when the store can't be read now (for callers that only want a hint). */
export function quiet<T>(f: () => T): T | undefined {
  try {
    return f();
  } catch {
    return undefined;
  }
}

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
    // A host's store that can't be read now leaves its sessions out; the person's own failing still throws.
    .flatMap((path) => {
      const read = () => rowsAt(path, `SELECT * FROM session WHERE ${clauses.join(" AND ")} ORDER BY time_updated DESC`, ...params);
      return path === ocDbPath() ? read() : (quiet(read) ?? []);
    })
    .map(sessionOf)
    .filter((s): s is OcSession => !!s)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** One session (a subagent's too), archived or not. */
export function getSession(id: string): OcSession | undefined {
  return sessionOf(rowsOf(id, "SELECT * FROM session WHERE id = ?", id)[0]);
}

/** A session's subagents: the sessions it started, oldest first. */
export function childrenOf(parentId: string): OcSession[] {
  return rowsOf(parentId, "SELECT * FROM session WHERE parent_id = ? ORDER BY time_created", parentId)
    .map(sessionOf)
    .filter((s): s is OcSession => !!s);
}

/**
 * A session's messages with their parts, oldest first, as OpenCode stored them: read in one
 * transaction, so a turn being written shows whole or not at all. Throws when the store can't be
 * read (see withDb): never an empty or partial history for a failed read.
 */
export function rawHistory(id: string): { info: OcMessage; parts: OcPart[] }[] {
  const [messages, partRows] = snapshot(
    (q) => [
      q<{ id: string; data: string; time_created: number }>("SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created, id", id),
      q<{ id: string; message_id: string; data: string }>("SELECT id, message_id, data FROM part WHERE session_id = ? ORDER BY message_id, id", id),
    ] as const,
    [[], []] as const,
    storeOf(id),
  );
  const parts = new Map<string, OcPart[]>();
  for (const r of partRows) {
    const p = json<OcPart>(r.data);
    if (!p || typeof p !== "object" || typeof p.type !== "string") continue;
    const list = parts.get(r.message_id) ?? [];
    list.push({ ...p, id: r.id, messageID: r.message_id });
    parts.set(r.message_id, list);
  }
  const out: { info: OcMessage; parts: OcPart[] }[] = [];
  for (const r of messages) {
    const info = json<OcMessage>(r.data);
    if (!info || typeof info !== "object" || (info.role !== "user" && info.role !== "assistant")) continue;
    const time = info.time && typeof info.time === "object" ? info.time : {};
    out.push({ info: { ...info, id: r.id, time: { ...time, created: typeof time.created === "number" ? time.created : r.time_created } }, parts: parts.get(r.id) ?? [] });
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
 * A session's store revision and when it last changed, from one query over its rows. Every
 * OpenCode write sets the row's `time_updated` (an edit of an old part too), so the per-table
 * count, newest time and sum of times change with any insert, edit or delete. It's computed at
 * most once per change of the database files (fileStamp) for each session and kept until the
 * next, so watchers, pinned rows and retries share it; each query walks only that session's rows
 * through OpenCode's `session_id` indexes.
 */
const stamps = new Map<string, { file: string; rev: string; at: number }>();
const STAMPS_KEPT = 200;

export function sessionStamp(id: string, fresh = false): { rev: string; at: number } | undefined {
  const file = fileStamp(id);
  const had = stamps.get(id);
  if (had?.file === file && !fresh) return had;
  const r = rowsOf<{ s: number; mn: number; mu: number | null; ms: number; pn: number; pu: number | null; ps: number }>(
    id,
    `SELECT s.time_updated AS s,
       (SELECT count(*) FROM message WHERE session_id = ?1) AS mn, (SELECT max(time_updated) FROM message WHERE session_id = ?1) AS mu, (SELECT total(time_updated) FROM message WHERE session_id = ?1) AS ms,
       (SELECT count(*) FROM part WHERE session_id = ?1) AS pn, (SELECT max(time_updated) FROM part WHERE session_id = ?1) AS pu, (SELECT total(time_updated) FROM part WHERE session_id = ?1) AS ps
     FROM session s WHERE s.id = ?1`,
    id,
  )[0];
  if (!r) {
    stamps.delete(id);
    return undefined;
  }
  const out = { file, rev: `${r.s}:${r.mn}:${r.mu ?? 0}:${r.ms}:${r.pn}:${r.pu ?? 0}:${r.ps}`, at: Math.max(Number(r.s) || 0, Number(r.mu) || 0, Number(r.pu) || 0) };
  stamps.delete(id);
  stamps.set(id, out);
  if (stamps.size > STAMPS_KEPT) stamps.delete(stamps.keys().next().value!);
  return out;
}

/** A session's store revision: changes when any of its rows does (sessionStamp). Throws when the store can't be read. */
export const sessionRevision = (id: string): string | undefined => sessionStamp(id)?.rev;

/** When a session last changed (ms): its newest row. */
export const sessionChangedAt = (id: string): number | undefined => sessionStamp(id)?.at;

/** The database file and its write-ahead log, as one stamp: cheap to check before any query. */
export function fileStamp(id?: string): string {
  const path = id ? storeOf(id) : ocDbPath();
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
  for (const r of rowsOf<{ data: string }>(id, "SELECT data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 50", id)) {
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
  return rowsOf<{ action: string; resource: string }>(sessionId, "SELECT p.action AS action, p.resource AS resource FROM permission p JOIN session s ON s.project_id = p.project_id WHERE s.id = ?", sessionId).map((r) => `${r.action} ${r.resource}`.trim());
}

/** The folders of sessions with messages written since `since` (ms), subagents' too. Throws when the store can't be read. */
export function recentDirectories(since: number): string[] {
  return rows<{ d: string }>("SELECT DISTINCT s.directory AS d FROM session s WHERE s.id IN (SELECT session_id FROM message WHERE time_updated >= ?) OR s.time_updated >= ?", since, since)
    .map((r) => r.d)
    .filter((d): d is string => typeof d === "string" && !!d);
}
