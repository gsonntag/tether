// The files in a private Codex home (codex-keys/<id>, sources.ts) that nothing needs once its host
// has stopped. Codex itself keeps a 120 MB plugin cache (.tmp) and a few MB of logs and scratch
// databases per home and never shrinks them; Tether removes them here. What a stopped thread still
// needs stays: sessions/ (its rollouts: offline.ts, discovery.ts, usage), thread_history_* (what
// thread/turns/list serves after a resume), costs.json (the host's own ledger), source.json,
// config.toml, and anything not named below (a later Codex may add files a thread needs).
//
// Only ever called with the home's host stopped and its source's lock held (sources.ts
// tidyPrivateHome): a running host's SQLite WALs could be torn.

import { lstat, readdir, readFile, rm, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { processStart } from "../../procStart";

/** A private home's folder name: the 32 hex of its source id. Nothing else in codex-keys is touched. */
export const HOME_NAME = /^[a-f0-9]{32}$/;
/** A stopped home untouched this long is compacted. */
export const COMPACT_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
/** Removed from every stopped home: Codex's curated-plugin cache (re-fetched at each start before plugins=false). */
const ALWAYS = [".tmp"];
/** Removed from a stopped home idle COMPACT_IDLE_MS: scratch, logs, reinstalled skills, and the dead host's files. */
const COMPACT = [/^\.tmp$/, /^tmp$/, /^logs_/, /^goals_/, /^memories_/, /^queue_/, /^skills$/, /^bearer$/, /^daemon\.json$/, /^s$/];
/** A home with more files than this isn't judged idle (its walk would cost too much); it's left. */
const WALK_MAX = 50_000;

/**
 * Whether the home's host may be running: its record's process is alive (same start time), or its
 * socket answers (a Codex left behind by a host that died). A record that can't be read counts as
 * running: it's left alone.
 */
export async function hostMayRun(home: string): Promise<boolean> {
  let text: string | undefined;
  try { text = await readFile(join(home, "daemon.json"), "utf8"); } catch (e: any) { if (e?.code !== "ENOENT") return true; }
  if (text !== undefined) {
    try {
      const r = JSON.parse(text);
      if (r?.pid > 0 && processStart(r.pid, { zombieGone: true }) === r.birth) return true;
    } catch { return true; }
  }
  return socketAnswers(join(home, "s"));
}

function socketAnswers(path: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    lstat(path).then((s) => {
      if (!s.isSocket()) return resolve(false);
      const c = createConnection({ path });
      // No answer in time: maybe a busy host. Left alone.
      const timer = setTimeout(() => { c.destroy(); resolve(true); }, timeoutMs);
      c.once("connect", () => { clearTimeout(timer); c.destroy(); resolve(true); });
      c.once("error", (e: any) => { clearTimeout(timer); c.destroy(); resolve(e?.code !== "ECONNREFUSED" && e?.code !== "ENOENT"); });
    }, (e: any) => resolve(e?.code !== "ENOENT"));
  });
}

/** Removes one entry of a home without following a link: a link is unlinked, never its target. */
async function remove(path: string): Promise<boolean> {
  let s;
  try { s = await lstat(path); } catch { return false; }
  if (s.isDirectory()) await rm(path, { recursive: true, force: true });
  else await unlink(path);
  return true;
}

/** The newest change to a regular file in the home (links aren't followed), or undefined past WALK_MAX. */
async function lastWrite(home: string): Promise<number | undefined> {
  let newest = 0;
  let n = 0;
  const walk = async (dir: string): Promise<boolean> => {
    for (const d of await readdir(dir, { withFileTypes: true })) {
      if (++n > WALK_MAX) return false;
      const path = join(dir, d.name);
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) { if (!(await walk(path))) return false; continue; }
      try { newest = Math.max(newest, (await lstat(path)).mtimeMs); } catch {}
    }
    return true;
  };
  if (!(await walk(home))) return undefined;
  // No files at all: when the folder itself last changed.
  return newest || (await lstat(home)).mtimeMs;
}

export interface Tidied { tmp: boolean; compacted: string[] }

/**
 * Tidies one stopped home: its .tmp always; the COMPACT list once nothing in it was written for
 * COMPACT_IDLE_MS. The caller has checked the host is down (hostMayRun) under the source's lock.
 */
export async function tidyStoppedHome(home: string, now = Date.now()): Promise<Tidied> {
  const out: Tidied = { tmp: false, compacted: [] };
  for (const name of ALWAYS) if (await remove(join(home, name))) out.tmp = true;
  const last = await lastWrite(home);
  if (last === undefined || now - last < COMPACT_IDLE_MS) return out;
  for (const name of await readdir(home)) if (COMPACT.some((p) => p.test(name)) && (await remove(join(home, name)))) out.compacted.push(name);
  return out;
}

/** The private homes under `root`: real folders (not links) named by a source id. */
export async function homeNames(root: string): Promise<string[]> {
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); } catch { return []; }
  return entries.filter((d) => d.isDirectory() && !d.isSymbolicLink() && HOME_NAME.test(d.name)).map((d) => d.name);
}
