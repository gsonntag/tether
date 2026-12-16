#!/usr/bin/env bun
// Moves a switched host's old desktop runner state into the runner the desktop app joined
// (docs: one runner per host, §3.7 "Merge state"). The person runs it, once, after "Switch to the
// runner already on this host" (or after stopping tether-desktop-runner by hand), with both
// runners stopped:
//
//   systemctl --user stop tether-runner
//   bun ~/tether-prod/runner/scripts/merge-runner-state.ts                 # dry run: prints every decision
//   bun ~/tether-prod/runner/scripts/merge-runner-state.ts --apply         # backs up ~/.config/tether, then merges
//   systemctl --user start tether-runner
//
// Options (defaults are this layout: the desktop runner in ~/.tether, the cloud runner in ~/.config/tether):
//   --from <dir>        the old desktop runner's config folder (~/.tether/config)
//   --from-data <dir>   its data folder (~/.tether/data)
//   --into <dir>        the joined runner's config folder (TETHER_CONFIG_DIR in ~/.config/tether/runner.env,
//                       else ~/.config/tether)
//   --into-data <dir>   its data folder (TETHER_DATA_DIR in its runner.env; the config folder when that isn't set)
//   --apply             do it (without it: a dry run, nothing written)
//   --dry-run           the default, said out loud
//   --credentials       also copy API keys (credentials.json) and Claude accounts (claude-accounts/)
//                       that the joined runner doesn't have. Without it they're only listed, by name.
//   --backup-dir <dir>  where the backup goes (default <into>.bak-merge-<time>, beside it; with
//                       --remove-old, <from>.bak-old-<time>, beside the old config folder)
//   --remove-old        a separate step, after the merge was applied: removes the old runner's
//                       state from --from and --from-data (dry run unless --apply). It first checks
//                       those folders hold only that runner's data, that the merge ran from them,
//                       that nothing it reads changed there since (by content hash) and nothing it
//                       left out is still there, and makes and verifies a backup of them. Stored keys
//                       and Claude accounts stay unless --credentials is given too (which needs a
//                       merge with --credentials). Moved sessions' history (modules/move: the
//                       agents read it at that path), the checkpoints' index (modules/git/checkpoints)
//                       and codex-threads.json always stay. Under modules/ only the files each module
//                       writes there go; anything else there, or a session (its folder or worktree)
//                       inside the old folders, stops it. Only a runner on the old folders stops it;
//                       tether-runner may run.
//
// What is merged (it prints each decision):
//   runner.json sessions   ids only in --from: copied (title, worktree, pins, archived, unread,
//                          source, fallback chain, sideOf, forkedFrom…), without what belonged to the
//                          old runner's processes (a running turn, its subagents, its TUI); queued
//                          messages and a waiting rate-limit retry come along held, so nothing goes
//                          out until you resume. Ids in both: --into's are kept and the differing
//                          fields listed.
//   requests               the old runner's open approvals and questions are dropped (their harness
//                          processes are gone) and listed; closed request ids are copied.
//   notices.json, shell-cards/   merged per session (union by message id); a command card still
//                          marked running in the old runner is left out (its process ended with it).
//   attachments/           files missing in --into are copied.
//   costs.json             merged per session (reports by id; the same report with other numbers is
//                          a conflict: --into's is kept, and it is listed).
//   modules/links          short links: union by code (expired ones dropped, conflicts listed).
//   modules/peers          children records copied when missing.
//   codex-threads.json     Codex threads' records (a carried-over transcript, a moved history, the
//                          Default model) copied by thread id when missing; a thread on a private
//                          Codex host isn't (its host isn't merged), one the joined runner has
//                          otherwise is left out. The file stays where it is.
//   name, settings, sharedWith, paused, …: --into's are kept; --from's are printed.
//   fallbackPresets        --into's are kept; one of --from's it lacks is left out (below).
//
// Left out: whatever of the old runner's the merge doesn't carry while the joined runner has its
// own, other one: a session in both that differs, a fallback preset, an attachment, a cost report,
// a short link code or a peers record in conflict, a key or Claude account the joined runner has
// otherwise (--credentials), Azure keys past what it holds, a costs or credentials file the runner
// can't read, the private Codex/OpenCode hosts. It is printed and kept in the record; --remove-old
// refuses while any of it is still in the old folders (keys, accounts and hosts only with
// --credentials). An item an earlier merge from the same folders carried, unchanged since, isn't
// left out, though the joined runner may have changed its copy. What belonged to the old runner's
// processes or app (open requests, running command cards, expired links, the endpoint, windows,
// sockets, caches, push subscriptions) is dropped on purpose and isn't counted. Moved sessions'
// history (modules/move) isn't merged: the agents were told its absolute path, so --remove-old
// leaves it where it is, and codex-threads.json too.
//
// Never merged: the desktop app's endpoint.json, upstreams, sockets, caches, push subscriptions,
// checkpoints, and private Codex/OpenCode hosts (codex-keys/, opencode-keys/: their threads live
// in the harness stores). The source folders are never changed by the merge.
//
// Safety: it refuses to run while a runner uses any of these folders (its process, found through
// /proc, or the tether-runner / tether-desktop-runner user unit active when its folders are among
// them: tether-runner's from its runner.env, the desktop runner's ~/.tether), checked again right before
// the first write. Every merged file is loaded first with the runner's own readers (runner.json,
// credentials.json, costs.json, notices and command cards, short links) from a private temporary
// copy; one that wouldn't load refuses the whole merge. Before writing, it copies --into (and
// --into-data) to the backup folder and reads every file back against its hash; only a verified
// backup lets it go on. Writes and copies go to a temporary name (random, created exclusively: a
// file or link already there stops it) and are renamed into place, so a failure never leaves half a
// folder; on any failure it prints the backup and the commands that restore it.
// A record of the merge (merged-desktop-runner.json in --into: what the old folders held then, and
// what was left out) is what --remove-old later checks.
//
// --into defaults to TETHER_CONFIG_DIR in ~/.config/tether/runner.env (the unit's EnvironmentFile)
// when that sets one; --into-data to TETHER_DATA_DIR in the runner.env that belongs to --into.

import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statfsSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
// The runner's own readers: a merged file is loaded with them before anything is written.
import { loadConfig } from "../src/config";
import { CostLedger } from "../src/costs";
import { AZURE_MAX_KEYS, CredentialStore } from "../src/credentials";
import { NoticeStore } from "../src/core/notices";
import { Prefs } from "../src/core/prefs";
import { ShortLinks } from "../src/modules/links/store";

// ---------------------------------------------------------------------------------------------------
// Types (loose: the files are read as JSON and checked as they're used)

type Json = Record<string, any>;

export interface Options {
  from: string;
  fromData: string;
  into: string;
  intoData: string;
  apply: boolean;
  credentials: boolean;
  removeOld: boolean;
  backupDir?: string;
  /** where a default folder came from (a runner.env), said at the top */
  defaultsFrom?: string[];
  /** the home folder the units' folders are found from (unitFolders); the user's when absent */
  home?: string;
}

/** A runner process as seen from outside: its pid and, when known, the folders it uses. */
export interface RunnerProcess {
  pid: number;
  command: string;
  configDir?: string;
  dataDir?: string;
}

export interface Deps {
  /** runner processes of this user (index.ts under a runner folder) */
  processes(): RunnerProcess[];
  /** whether a systemd user unit is active (false where there's no systemd) */
  unitActive(unit: string): boolean;
  now(): number;
  log(line: string): void;
  /** bytes free for a new folder at `path` (its nearest existing ancestor's file system) */
  freeBytes?(path: string): number;
}

/** A file the merge writes: its path and content (mode 600), or a folder to copy. */
type Write = { kind: "file"; path: string; content: string } | { kind: "copy"; from: string; to: string };

export interface Plan {
  /** what it says, line by line */
  lines: string[];
  writes: Write[];
  /** where the joined runner's folders are backed up before anything is written */
  backup: string;
  /** reasons it can't go on (printed, exit 1) */
  refusals: string[];
  /** what of the old runner's isn't merged and isn't the joined runner's already: --remove-old won't remove it */
  leftOut: LeftOut[];
  /** the old runner's merged files as they were when the plan read them (sourceSnapshot), for the record */
  snapshot?: Record<string, string>;
  /**
   * The old runner's items now in the joined runner (key → sha256 of the item as the old runner has
   * it), this merge's and earlier ones' from the same folders: an item the joined runner has changed
   * since an earlier merge carried it isn't taken for one left out.
   */
  carried?: Record<string, string>;
}

/** Something in the old runner's folders that wasn't merged, and why. */
export interface LeftOut {
  path: string;
  why: string;
  /** what to do about it, when moving the file out isn't it (a session in runner.json) */
  hint?: string;
}

/** The record --remove-old checks: the merge ran, from where, and where its backup is. */
export const RECORD = "merged-desktop-runner.json";
export const UNITS = ["tether-runner.service", "tether-desktop-runner.service"];

/**
 * Fields of a session that belonged to the old runner's processes: a running turn, its subagents, its
 * TUI, a fallback's "continue on reset" timer (fallbackResumeAt: the joined runner would send
 * "continue" at start), a source switch waiting for its next process start (nextBilling,
 * sourceSwitchFailed) and a thread being made for a source change (carrying).
 */
export const PROCESS_FIELDS = ["running", "liveSubagents", "restartWait", "autoContinuedAt", "continues", "tui", "fallbackResumeAt", "nextBilling", "sourceSwitchFailed", "carrying"] as const;
/** runner.json fields that stay --into's; --from's are printed. */
const KEPT_FIELDS = ["name", "settings", "fallbackPresets", "lastFallbackOrder", "extraAccountNames", "accountNames", "lastSubscription", "sharedWith", "paused"] as const;

// What a runner keeps in its folders (index.ts, credentials.ts, the modules): --remove-old deletes
// only folders that hold nothing else.
// terminal-cost.key: the key the old runner's TUIs signed their cost reports with (terminal/hooks.ts);
// those TUIs ended with it, and the joined runner has its own.
const CONFIG_NAMES = new Set(["runner.json", "endpoint.json", "notices.json", "shell-cards", "attachments", "modules", "hooks.sock", "terminal-cost.key", "codex-threads.json", "claude-windows.json", "antigravity-windows.json", "upstreams.d"]);
/**
 * What each module keeps in its folder, CONFIG_DIR/modules/<name> (index.ts gives every module one,
 * made at start, so most are empty): --remove-old removes these files (and their leftover temps) and
 * refuses on anything else under modules/. links.json and children.json are merged (MERGED_CONFIG);
 * the rest is the old runner's own or a cache: push.json (each device's subscription to that runner;
 * a device subscribes to the joined runner itself), peers/secret and peers.sock (the old runner's
 * peer key and socket), updates' auto.json and antigravity-compat.json (its update state), usage's
 * cache.json, git's prs.json (PRs looked up again from gh). modules/move and modules/git/checkpoints
 * stay where they are (KEPT_IN_PLACE).
 */
const MODULE_FILES: Record<string, Set<string>> = {
  push: new Set(["push.json"]),
  move: new Set(),
  fork: new Set(),
  sideChats: new Set(),
  worktrees: new Set(),
  peers: new Set(["children.json", "secret", "peers.sock"]),
  updates: new Set(["auto.json", "antigravity-compat.json"]),
  links: new Set(["links.json"]),
  usage: new Set(["cache.json"]),
  git: new Set(["prs.json"]),
  files: new Set(),
  search: new Set(),
};
/** Sockets among the runner's files; every other known name is a plain file (or, in CONFIG_NAMES/DATA_NAMES, a folder). */
const SOCKETS = new Set(["hooks.sock", "peers.sock"]);
/** Leftovers in a module's folder that go with it: a links file set aside as broken, git's agent-diff temporary folders (two index files). */
const MODULE_LEFTOVERS: Record<string, RegExp> = { links: /^links\.json\.corrupt-\d+$/, git: /^agent-diff-[A-Za-z0-9]{6}$/ };
const DATA_NAMES = new Set(["costs.json", "credentials.json", "claude-accounts", "codex-keys", "opencode-keys", "antigravity-usage", "fake-harness"]);
/**
 * What --remove-old always leaves where it is, by path in the config folder: moved sessions' history
 * (movedBase in src/core/moved.ts; a moved session's agent was told this absolute path) and the Codex
 * threads' records (src/adapters/codex/remember.ts; merged by thread id, the file kept for what wasn't).
 */
const KEPT_IN_PLACE: Record<string, string> = {
  "modules/move": "moved sessions' history: their agents were told this path",
  "modules/git/checkpoints": "turn checkpoints' index of the merged sessions; the checkpoints themselves are refs in their repos",
  "codex-threads.json": "Codex threads' records, merged by thread id; kept for any not merged",
};
/** Stored keys and accounts: kept by --remove-old unless --credentials. */
const CREDENTIAL_NAMES = new Set(["credentials.json", "claude-accounts", "codex-keys", "opencode-keys"]);
/** What the merge reads from the old runner's folders: --remove-old refuses when any of it changed since. */
const MERGED_CONFIG = ["runner.json", "notices.json", "shell-cards", "attachments", "modules/links/links.json", "modules/peers/children.json"];
const MERGED_DATA = ["costs.json", "credentials.json", "claude-accounts"];
/** Named Azure keys a credentials file may hold: the runner refuses the whole file at AZURE_MAX_KEYS. */
export const AZURE_NAMED_MAX = AZURE_MAX_KEYS - 1;
/**
 * The file a leftover temp of a runner's atomic write belongs to (`<name>.tmp`, `<name>.<pid>.tmp`,
 * `<name>.<uuid>.tmp` as in credentials.ts and costs.ts, `<name>.<12 hex>.tmp` as in terminal/hooks.ts),
 * when `path` is a plain file and `<name>` one the runner keeps there (`names`); else undefined. Any
 * other `*.tmp` is someone else's and is never removed.
 */
export function tempOf(path: string, names: Set<string>): string | undefined {
  const name = basename(path);
  const m = /^(.+)\.(?:\d+|[0-9a-f]{12}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.tmp$/.exec(name) ?? /^(.+)\.tmp$/.exec(name);
  if (!m || !names.has(m[1]!)) return undefined;
  try {
    return lstatSync(path).isFile() ? m[1] : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------------
// Reading

function readJson(path: string): Json | undefined {
  try {
    const v = JSON.parse(readFileSync(path, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : undefined;
  } catch (e: any) {
    // Not there (ENOTDIR: a file where a folder should be, which the write check names).
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return undefined;
    throw new Error(`${path} can't be read as JSON (${e?.message ?? e})`);
  }
}

const isLink = (p: string) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

const isDir = (p: string) => {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * A path with every link resolved: the real path of its nearest existing ancestor, plus the rest.
 * Two spellings of one folder (a link, `..`, a trailing slash) give the same answer, also for a folder
 * that doesn't exist yet (a backup).
 */
export function canonical(p: string): string {
  let cur = resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(cur), ...rest);
    } catch {}
    const parent = dirname(cur);
    if (parent === cur) return resolve(p);
    rest.unshift(basename(cur));
    cur = parent;
  }
}
const real = canonical;

/** How two real paths relate: the same, one inside the other, or apart. */
const within = (inner: string, outer: string) => inner === outer || inner.startsWith(outer.endsWith("/") ? outer : `${outer}/`);

/** A folder the tool reads, writes or backs up to: its option, the path given, and what it is. */
export interface Tree {
  flag: string;
  path: string;
  /** sources are read (and, by --remove-old, removed); targets are written; a backup is created */
  role: "source" | "target" | "backup";
}

/**
 * Refusals for protected folders that overlap: a target or backup that is, holds or sits inside a
 * source, a backup inside a target (or holding one), and so on, compared by their real paths (links
 * resolved). A source's config and data may be one folder, and so may a target's: that is a runner's
 * own layout when its data folder isn't set.
 */
export function overlapRefusals(given: Tree[]): string[] {
  const out: string[] = [];
  const shown = (t: Tree, r: string) => `${t.flag} ${t.path}${r !== resolve(t.path) ? ` (really ${r})` : ""}`;
  // One folder given twice in one role (--into and --into-data both the default) is said once.
  const trees: Tree[] = [];
  const reals: string[] = [];
  for (const t of given) {
    const r = canonical(t.path);
    const i = trees.findIndex((u, k) => u.role === t.role && t.role !== "backup" && reals[k] === r);
    if (i >= 0) trees[i] = { ...trees[i]!, flag: `${trees[i]!.flag} and ${t.flag}` };
    else {
      trees.push(t);
      reals.push(r);
    }
  }
  for (let i = 0; i < trees.length; i++)
    for (let j = i + 1; j < trees.length; j++) {
      const [a, b] = [trees[i]!, trees[j]!];
      const [ra, rb] = [reals[i]!, reals[j]!];
      if (a.role === b.role && a.role !== "backup") continue;
      if (ra === rb) out.push(`${shown(b, rb)} is the same folder as ${shown(a, ra)}`);
      else if (within(rb, ra)) out.push(`${shown(b, rb)} is inside ${shown(a, ra)}`);
      else if (within(ra, rb)) out.push(`${shown(a, ra)} is inside ${shown(b, rb)}`);
    }
  return out;
}

/**
 * Why a write to `path` (under the target folder `root`) is refused: a link anywhere between the root's
 * real folder and the path, a parent that isn't a real folder of yours, or something other than a
 * plain file of yours where the file goes. A link would send the write outside the folder the backup
 * covers. `fresh`: the path must not exist at all (a copy never goes over anything).
 */
export function writeRefusal(root: string, path: string, fresh = false): string | undefined {
  const uid = process.getuid?.();
  const rel = relative(root, path);
  if (rel.startsWith("..") || rel === "" || resolve(root, rel) !== resolve(path)) return `${path} isn't inside ${root}`;
  const base = canonical(root);
  try {
    const st = lstatSync(base);
    if (!st.isDirectory()) return `${root} isn't a folder`;
    if (uid !== undefined && st.uid !== uid) return `${root} isn't your folder (owner uid ${st.uid})`;
  } catch (e: any) {
    if (e?.code === "ENOENT") return undefined; // the target folder is made fresh, as real folders
    return `${root} can't be checked (${e?.code ?? e?.message ?? e})`;
  }
  const parts = rel.split("/").filter(Boolean);
  let cur = base;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]!);
    const last = i === parts.length - 1;
    let st;
    try {
      st = lstatSync(cur);
    } catch (e: any) {
      if (e?.code === "ENOENT") return undefined; // created fresh from here down
      return `${cur} can't be checked (${e?.code ?? e?.message ?? e})`;
    }
    if (st.isSymbolicLink()) {
      let to = "";
      try {
        to = readlinkSync(cur);
      } catch {}
      return `${cur} is a link${to ? ` (to ${to})` : ""}: the merge doesn't write through links, so ${path} is refused`;
    }
    if (uid !== undefined && st.uid !== uid) return `${cur} isn't yours (owner uid ${st.uid}), so ${path} is refused`;
    if (!last && !st.isDirectory()) return `${cur} isn't a folder, so ${path} is refused`;
    if (last && fresh) return `${cur} exists already`;
    if (last && !st.isFile()) return `${cur} isn't a plain file`;
  }
  return undefined;
}

/** Short, one line: a value as printed in the report. */
const show = (v: unknown, max = 120) => {
  const s = JSON.stringify(v) ?? "undefined";
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

const titleOf = (p: Json) => (typeof p.title === "string" && p.title ? ` "${p.title.slice(0, 60)}"` : typeof p.projectPath === "string" ? ` (${p.projectPath})` : "");

// ---------------------------------------------------------------------------------------------------
// Is a runner using these folders?

/** Runner processes of this user, from /proc (Linux), else `ps` (macOS: folders unknown, so every one counts). */
export function findRunnerProcesses(): RunnerProcess[] {
  const uid = process.getuid?.();
  const out: RunnerProcess[] = [];
  if (existsSync("/proc/self/cmdline")) {
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
      try {
        if (uid !== undefined && lstatSync(`/proc/${name}`).uid !== uid) continue;
        const args = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").filter(Boolean);
        const script = args.find((a) => a.endsWith("src/index.ts"));
        if (!script) continue;
        let cwd = "";
        try {
          cwd = readlinkSync(`/proc/${name}/cwd`);
        } catch {}
        const path = resolve(cwd || "/", script);
        if (!/\/runner\/src\/index\.ts$/.test(path)) continue;
        const p: RunnerProcess = { pid: Number(name), command: args.join(" ") };
        try {
          const env = Object.fromEntries(
            readFileSync(`/proc/${name}/environ`, "utf8")
              .split("\0")
              .filter(Boolean)
              .map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]),
          );
          // A relative folder is the runner process's, from its own working folder.
          const base = cwd || "/";
          p.configDir = env.TETHER_CONFIG_DIR ? resolve(base, env.TETHER_CONFIG_DIR) : join(env.HOME || homedir(), ".config", "tether");
          p.dataDir = env.TETHER_DATA_DIR ? resolve(base, env.TETHER_DATA_DIR) : p.configDir;
        } catch {}
        out.push(p);
      } catch {}
    }
    return out;
  }
  try {
    const ps = Bun.spawnSync(["ps", "-axo", "pid=,command="]).stdout.toString();
    for (const line of ps.split("\n")) {
      const m = /^\s*(\d+)\s+(.*runner\/src\/index\.ts.*)$/.exec(line);
      if (m && Number(m[1]) !== process.pid) out.push({ pid: Number(m[1]), command: m[2]! });
    }
  } catch {}
  return out;
}

export function unitActive(unit: string): boolean {
  try {
    return Bun.spawnSync(["systemctl", "--user", "is-active", "--quiet", unit]).exitCode === 0;
  } catch {
    return false;
  }
}

/** Free bytes where `path` would go: its nearest existing ancestor's file system. */
export function freeBytes(path: string): number {
  let cur = resolve(path);
  while (!existsSync(cur) && dirname(cur) !== cur) cur = dirname(cur);
  const s = statfsSync(cur);
  return Number(s.bavail) * Number(s.bsize);
}

export const realDeps: Deps = { processes: findRunnerProcesses, unitActive, now: Date.now, log: (l) => console.log(l), freeBytes };

/**
 * The folders each unit's runner uses: tether-runner's are its runner.env's (~/.config/tether/runner.env:
 * TETHER_CONFIG_DIR, else ~/.config/tether; TETHER_DATA_DIR, else its config folder); the desktop
 * app's host runner, tether-desktop-runner, uses ~/.tether/config and ~/.tether/data (host-scripts.cjs).
 */
export function unitFolders(home: string): Record<string, string[]> {
  const env = readEnvFile(join(home, ".config", "tether", "runner.env"));
  const cfg = env.TETHER_CONFIG_DIR && isAbsolute(env.TETHER_CONFIG_DIR) ? env.TETHER_CONFIG_DIR : join(home, ".config", "tether");
  const data = env.TETHER_DATA_DIR && isAbsolute(env.TETHER_DATA_DIR) ? env.TETHER_DATA_DIR : cfg;
  return {
    "tether-runner.service": [...new Set([cfg, data])],
    "tether-desktop-runner.service": [join(home, ".tether", "config"), join(home, ".tether", "data")],
  };
}

/**
 * Why it can't run now: a runner process using one of the folders, or a unit active whose runner uses
 * one of them (unitFolders). `oldOnly` (--remove-old, which never touches --into): only the old
 * runner's folders count. Says what to stop, never how: the person stops their runner however it runs.
 */
export function runningRefusals(o: Options, deps: Deps, oldOnly = false): string[] {
  const given = oldOnly ? [o.from, o.fromData] : [o.from, o.fromData, o.into, o.intoData];
  const dirs = new Set(given.map(real));
  const out: string[] = [];
  for (const p of deps.processes()) {
    const uses = [p.configDir, p.dataDir].filter((d): d is string => !!d).map(real);
    if (!uses.length || uses.some((d) => dirs.has(d))) out.push(`a runner is running (pid ${p.pid}${uses.length ? `, using ${[...new Set(uses)].join(" and ")}` : ""}): stop it first`);
  }
  const folders = unitFolders(o.home ?? homedir());
  for (const unit of UNITS) {
    const on = (folders[unit] ?? []).filter((d) => dirs.has(real(d)));
    if (on.length && deps.unitActive(unit)) out.push(`${unit} is running on ${on.join(" and ")}: stop it first`);
  }
  return out;
}

/** Bytes under `dir` (files; folders, links and sockets count nothing). 0 when it isn't there. */
export function treeBytes(dir: string): number {
  let n = 0;
  const walk = (p: string) => {
    let st;
    try {
      st = lstatSync(p);
    } catch {
      return;
    }
    if (st.isFile()) n += st.size;
    else if (st.isDirectory()) for (const name of readdirSync(p)) walk(join(p, name));
  };
  walk(dir);
  return n;
}

const human = (n: number) => (n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(1)} GB` : n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);
/** Room kept free beyond a backup's own size. */
const SPARE = 64 << 20;

/** A backup of `bytes` at `dir`: what it says, and a refusal when the file system hasn't room for it. */
function backupRoom(dir: string, bytes: number, deps: Deps): { line: string; refusal?: string } {
  const free = (deps.freeBytes ?? freeBytes)(dir);
  const line = `about ${human(bytes)}, ${human(free)} free there`;
  return { line, ...(free < bytes + SPARE ? { refusal: `not enough room for the backup in ${dirname(resolve(dir))}: it needs about ${human(bytes)} (and ${human(SPARE)} spare), ${human(free)} is free. Free some space, or give --backup-dir on another disk` } : {}) };
}

// ---------------------------------------------------------------------------------------------------
// The merge plan (reads only)

/** The merge's backup folder: --backup-dir, else `<into>.bak-merge-<time>` beside --into. */
export const mergeBackupPath = (o: Options, now: number) => o.backupDir ?? `${o.into.replace(/\/+$/, "")}.bak-merge-${stamp(now)}`;

/** The folders a merge reads, writes and backs up to; none may overlap another of a different kind. */
const mergeTrees = (o: Options, backup: string): Tree[] => [
  { flag: "--from", path: o.from, role: "source" },
  { flag: "--from-data", path: o.fromData, role: "source" },
  { flag: "--into", path: o.into, role: "target" },
  { flag: "--into-data", path: o.intoData, role: "target" },
  { flag: o.backupDir ? "--backup-dir" : "the backup", path: backup, role: "backup" },
];

/** The target folder a write goes under (the longer of --into and --into-data when one holds the other). */
const rootOf = (o: Options, path: string) => [o.into, o.intoData].filter((r) => path.startsWith(`${r.replace(/\/+$/, "")}/`)).sort((a, b) => b.length - a.length)[0] ?? o.into;

/** Every write of the plan, and the record, checked for links and folders that aren't yours. */
export function writeRefusals(o: Options, writes: Write[]): string[] {
  const out: string[] = [];
  const check = (path: string, fresh: boolean) => {
    const r = writeRefusal(rootOf(o, path), path, fresh);
    if (r) out.push(r);
  };
  for (const w of writes) check(w.kind === "file" ? w.path : w.to, w.kind === "copy");
  check(join(o.into, RECORD), false);
  return [...new Set(out)];
}

/**
 * What the plan keeps of each item of the old runner's: carried (copied, or the same in the joined
 * runner), or left out (the joined runner has its own, other one). --remove-old refuses while
 * anything left out is still in the old folders.
 */
export interface Track {
  carry(key: string, item: unknown): void;
  /** the joined runner's own is kept: left out, unless an earlier merge from these folders carried this item as it is now */
  conflict(key: string, item: unknown, left: LeftOut): void;
}

const digest = (item: unknown) => createHash("sha256").update(JSON.stringify(item) ?? "undefined").digest("hex");

function tracker(o: Options, leftOut: LeftOut[]): { track: Track; carried: Record<string, string> } {
  let rec: Json | undefined;
  try {
    rec = readJson(join(o.into, RECORD));
  } catch {}
  const earlier: Record<string, string> = rec && rec.from === real(o.from) && rec.fromData === real(o.fromData) && rec.carried && typeof rec.carried === "object" ? rec.carried : {};
  const carried: Record<string, string> = { ...earlier };
  return {
    carried,
    track: {
      carry: (key, item) => {
        carried[key] = digest(item);
      },
      conflict: (key, item, left) => {
        if (earlier[key] !== digest(item)) leftOut.push(left);
      },
    },
  };
}

/** What the merge would do. Reads only (the runner's readers load merged files from a private temporary folder, removed after). */
export function planMerge(o: Options, deps: Deps): Plan {
  const lines: string[] = [];
  const writes: Write[] = [];
  const refusals: string[] = [];
  const leftOut: LeftOut[] = [];
  const say = (l: string) => lines.push(l);
  const backup = mergeBackupPath(o, deps.now());

  for (const [what, dir] of [["--from", o.from], ["--into", o.into]] as const) if (!isDir(real(dir))) refusals.push(`${what} ${dir} isn't a folder`);
  if (refusals.length) return { lines, writes, backup, refusals, leftOut };
  // Nothing written may land in what is read, nor a backup in what it backs up (or the other way).
  refusals.push(...overlapRefusals(mergeTrees(o, backup)));
  const fromCfg = readJson(join(o.from, "runner.json"));
  const intoCfg = readJson(join(o.into, "runner.json"));
  if (!fromCfg) refusals.push(`${o.from} has no runner.json: it isn't a runner's config folder`);
  if (!intoCfg) refusals.push(`${o.into} has no runner.json: start the joined runner once first`);
  refusals.push(...runningRefusals(o, deps));
  if (refusals.length || !fromCfg || !intoCfg) return { lines, writes, backup, refusals, leftOut };
  // Taken before the rest is read: a change after this shows as a change to --remove-old.
  const snapshot = sourceSnapshot(o);
  const { track, carried } = tracker(o, leftOut);
  const cfgPath = join(o.from, "runner.json");
  const editHint = `if you don't need the old runner's, delete them from ${cfgPath} and run the merge again (dry run, then --apply)`;

  const now = deps.now();
  for (const l of o.defaultsFrom ?? []) say(l);
  say(`From the old runner ${fromCfg.runnerId ?? "?"}: ${o.from} (data ${o.fromData})`);
  say(`Into the runner ${intoCfg.runnerId ?? "?"}: ${o.into} (data ${o.intoData})`);

  // runner.json ------------------------------------------------------------------------------------
  const merged: Json = structuredClone(intoCfg);
  const sessions: Json = { ...(intoCfg.sessions ?? {}) };
  const fromSessions: Json = fromCfg.sessions ?? {};
  say("");
  say(`Sessions (${Object.keys(fromSessions).length} in the old runner):`);
  let copied = 0;
  for (const [id, prefs] of Object.entries<Json>(fromSessions)) {
    if (!prefs || typeof prefs !== "object") continue;
    if (Object.hasOwn(sessions, id)) {
      const theirs = sessions[id] as Json;
      const differ = [...new Set([...Object.keys(prefs), ...Object.keys(theirs)])].filter((k) => JSON.stringify(prefs[k]) !== JSON.stringify(theirs[k])).sort();
      say(`  keep  ${id}${titleOf(theirs)}: in both, the joined runner's kept${differ.length ? `; differs: ${differ.join(", ")}` : ""}`);
      // As the merge would carry it (no process fields): anything else that differs isn't carried.
      const mine = carry(prefs, now).prefs;
      const lost = [...new Set([...Object.keys(mine), ...Object.keys(theirs)])].filter((k) => JSON.stringify(mine[k]) !== JSON.stringify(theirs[k])).sort();
      if (lost.length) track.conflict(`session:${id}`, prefs, { path: cfgPath, why: `session ${id}${titleOf(prefs)}: the joined runner's kept, the old runner's differs in ${lost.join(", ")}`, hint: editHint });
      else track.carry(`session:${id}`, prefs);
      continue;
    }
    track.carry(`session:${id}`, prefs);
    const { prefs: p, notes } = carry(prefs, now);
    sessions[id] = p;
    copied++;
    say(`  copy  ${id}${titleOf(p)}${notes.length ? `: ${notes.join("; ")}` : ""}`);
  }
  merged.sessions = sessions;

  const open: Json[] = Array.isArray(fromCfg.requests) ? fromCfg.requests : [];
  if (open.length) {
    say("");
    say("Open requests in the old runner (dropped: their harness processes are gone):");
    for (const r of open) say(`  drop  ${r?.request?.id ?? "?"} (session ${Array.isArray(r?.chain) ? r.chain[0] : "?"}${r?.request?.tool ? `, ${r.request.tool}` : ""})`);
  }
  const closed: Json[] = Array.isArray(intoCfg.closedRequests) ? [...intoCfg.closedRequests] : [];
  const closedIds = new Set(closed.map((c) => c?.id));
  let closedAdded = 0;
  for (const c of Array.isArray(fromCfg.closedRequests) ? fromCfg.closedRequests : [])
    if (c?.id && !closedIds.has(c.id)) {
      closed.push(c);
      closedIds.add(c.id);
      closedAdded++;
    }
  if (closedAdded) merged.closedRequests = closed;
  if (closedAdded) say(`Closed requests: ${closedAdded} copied.`);

  const kept = KEPT_FIELDS.filter((k) => fromCfg[k] !== undefined && JSON.stringify(fromCfg[k]) !== JSON.stringify(intoCfg[k]));
  if (kept.length) {
    say("");
    say("Runner settings: the joined runner's are kept. The old runner had:");
    for (const k of kept) say(`  ${k}: ${show(fromCfg[k])}`);
  }
  // Fallback presets are the person's own lists, not the runner's settings: one the joined runner lacks is left out.
  const theirPresets: Json[] = Array.isArray(intoCfg.fallbackPresets) ? intoCfg.fallbackPresets : [];
  for (const preset of Array.isArray(fromCfg.fallbackPresets) ? (fromCfg.fallbackPresets as Json[]) : []) {
    const theirs = theirPresets.find((q) => q?.id === preset?.id);
    if (theirs && JSON.stringify(theirs) === JSON.stringify(preset)) continue;
    track.conflict(`preset:${preset?.id}`, preset, { path: cfgPath, why: `fallback preset "${preset?.name ?? preset?.id}": the joined runner's presets kept`, hint: editHint });
  }

  // Credentials -------------------------------------------------------------------------------------
  const creds = planCredentials(o, merged, say, writes, leftOut, track);

  if (copied || closedAdded || creds.runnerJson) writes.push({ kind: "file", path: join(o.into, "runner.json"), content: JSON.stringify(merged, null, 2) });

  // notices.json and shell-cards/ -------------------------------------------------------------------
  planNotices(o, say, writes);
  // attachments/ ------------------------------------------------------------------------------------
  planMissingFiles(join(o.from, "attachments"), join(o.into, "attachments"), "Attachments", say, writes, track);
  // costs.json --------------------------------------------------------------------------------------
  planCosts(o, say, writes, leftOut, track);
  // modules -----------------------------------------------------------------------------------------
  planLinks(o, now, say, writes, track);
  planChildren(o, say, writes, track);
  // codex-threads.json ------------------------------------------------------------------------------
  planCodexThreads(o, say, writes, leftOut, track);

  // What isn't merged ------------------------------------------------------------------------------
  const handled = new Set(["runner.json", "notices.json", "shell-cards", "attachments", "costs.json", "credentials.json", "claude-accounts", "codex-threads.json"]);
  const skipped: string[] = [];
  const inPlace: [string, string][] = [];
  for (const [dir, label] of [[o.from, ""], ...(real(o.fromData) !== real(o.from) && isDir(o.fromData) ? [[o.fromData, "data/"]] : [])] as [string, string][])
    for (const name of readdirSync(dir).sort()) {
      if (handled.has(name)) continue;
      if (name === "modules" && isDir(join(dir, name))) {
        for (const m of readdirSync(join(dir, name)).sort()) {
          const stays = dir === o.from ? Object.keys(KEPT_IN_PLACE).filter((k) => k === `modules/${m}` || k.startsWith(`modules/${m}/`)) : [];
          for (const k of stays) if (existsSync(join(dir, k))) inPlace.push([join(dir, k), KEPT_IN_PLACE[k]!]);
          if (m !== "links" && m !== "peers" && !stays.includes(`modules/${m}`)) skipped.push(`${label}modules/${m}`);
        }
        for (const f of isDir(join(dir, name, "peers")) ? readdirSync(join(dir, name, "peers")) : []) if (f !== "children.json") skipped.push(`${label}modules/peers/${f}`);
        continue;
      }
      skipped.push(`${label}${name}`);
    }
  if (skipped.length) {
    say("");
    say(`Not merged (the old runner's own, caches, or private Codex/OpenCode hosts): ${skipped.join(", ")}`);
  }
  if (inPlace.length) {
    say("");
    say("Not merged, and left where it is (--remove-old keeps it):");
    for (const [p, why] of inPlace) say(`  ${p} (${why})`);
  }
  if (!writes.length) {
    say("");
    say("Nothing to merge.");
  }
  if (leftOut.length) {
    say("");
    const threads = leftOut.some((l) => basename(l.path) === "codex-threads.json");
    say(`Left out (--remove-old won't remove the old folders while these are there; keys, Claude accounts and private hosts count only with --credentials${threads ? "; codex-threads.json stays where it is anyway" : ""}):`);
    for (const [path, whys] of groupLeftOut(leftOut)) say(`  ${path}: ${whys.slice(0, 3).join("; ")}${whys.length > 3 ? `; ${whys.length - 3} more` : ""}`);
  }
  refusals.push(...writeRefusals(o, writes));
  // Every merged file as the runner will read it at its next start.
  if (!refusals.length) refusals.push(...runnerChecks(o, writes, now));
  // The backup: the joined runner's folders, whole (its data folder holds the private Codex/OpenCode homes).
  const bytes = backupSources(o).reduce((n, [, dir]) => n + treeBytes(dir), 0);
  const room = backupRoom(backup, bytes, deps);
  say("");
  const created = createdFolders(o, writes);
  say(`Backup first: ${backup}, a copy of ${backupSources(o).map(([, d]) => d).join(" and ")} (${room.line}; the data folder includes the private Codex/OpenCode homes).${created.length ? ` ${created.join(" and ")} isn't there yet: the merge creates it.` : ""}`);
  if (room.refusal) refusals.push(room.refusal);
  return { lines, writes, backup, refusals, leftOut, snapshot, carried };
}

/** Left-out items by path, in order: path → why each. */
function groupLeftOut(leftOut: LeftOut[]): Map<string, string[]> {
  const by = new Map<string, string[]>();
  for (const l of leftOut) by.set(l.path, [...(by.get(l.path) ?? []), l.why]);
  return by;
}

/** The joined runner's folders the backup copies, by their name in it: real paths (a --into that is a link is backed up by its contents). */
function backupSources(o: Options): [string, string][] {
  const into = real(o.into);
  const intoData = real(o.intoData);
  return [["config", into], ...(!within(intoData, into) && isDir(intoData) ? [["data", intoData] as [string, string]] : [])];
}

/**
 * A separate data folder that isn't there yet and that the merge writes to (costs, keys, accounts): the
 * merge creates it, so the backup has nothing of it, and putting the backup back moves it aside.
 */
export function createdFolders(o: Options, writes: Write[]): string[] {
  const intoData = real(o.intoData);
  if (within(intoData, real(o.into)) || existsSync(o.intoData) || isLink(o.intoData)) return [];
  const under = `${o.intoData.replace(/\/+$/, "")}/`;
  return writes.some((w) => (w.kind === "file" ? w.path : w.to).startsWith(under)) ? [intoData] : [];
}

/**
 * Creates `path` with `content` (mode 600), never over anything: opened O_CREAT|O_EXCL|O_NOFOLLOW, so
 * a file or link already there (one planted at a temporary name) makes it throw (EEXIST) and is left
 * as it is. A failure after it was created removes it.
 */
export function createFile(path: string, content: string | Uint8Array, mode = 0o600) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    writeFileSync(fd, content);
    fchmodSync(fd, mode);
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    unlinkSync(path);
    throw e;
  }
  closeSync(fd);
}

/** A temporary name beside `path` no one can guess. */
const tempName = (path: string) => `${path}.merge-tmp-${randomBytes(8).toString("hex")}`;

/** Writes `content` (mode 600) under the private folder `dir`, making its parents. */
function stage(dir: string, name: string, content: string): string {
  const p = join(dir, name);
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  createFile(p, content);
  return p;
}

/** Private temporary folders in use (staged copies of keys among them): removed on SIGINT, SIGTERM, SIGHUP too. */
const liveTemps = new Set<string>();
/** withTemp calls under way: the handlers are on while there's one. */
let depth = 0;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const signalNumber: Record<(typeof SIGNALS)[number], number> = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 };

/** Removes every temporary folder in use, then ends the process as the signal would (exit 128 + its number). */
export function onSignal(signal: (typeof SIGNALS)[number], exit: (code: number) => void = (c) => process.exit(c)) {
  for (const d of liveTemps) rmSync(d, { recursive: true, force: true });
  liveTemps.clear();
  exit(128 + signalNumber[signal]);
}
const handlers = SIGNALS.map((sig) => [sig, () => onSignal(sig)] as const);

/**
 * Runs `fn` with a private temporary folder (700), removed after. While it exists, SIGINT, SIGTERM and
 * SIGHUP don't kill the process where it stands (leaving staged keys in $TMPDIR): their handlers
 * remove it. In this synchronous code a signal that comes meanwhile is taken by the handler instead of
 * the default action; the folder is removed in `finally` either way.
 */
export function withTemp<T>(fn: (dir: string) => T): T {
  // The handlers first: a signal right after the folder is made finds them there.
  if (!depth++) for (const [sig, h] of handlers) process.on(sig, h);
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "tether-merge-check-"));
    liveTemps.add(dir);
    return fn(dir);
  } finally {
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      liveTemps.delete(dir);
    }
    if (!--depth) for (const [sig, h] of handlers) process.off(sig, h);
  }
}

const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Whether the runner's CredentialStore reads this credentials file: undefined if so, else why not. */
export function credentialsProblem(c: Json): string | undefined {
  if (c.version !== 3) return `its version is ${c.version ?? "missing"} (this tool copies only version 3)`;
  return withTemp((dir) => {
    try {
      new CredentialStore(stage(dir, "credentials.json", JSON.stringify(c)));
      return undefined;
    } catch (e) {
      return `the runner can't read it: ${why(e)}`;
    }
  });
}

/**
 * Each file the merge writes, loaded with the runner's own reader from a private temporary copy:
 * runner.json (loadConfig, Prefs: every session read back), credentials.json (CredentialStore),
 * costs.json (CostLedger: readable, every session there), notices.json and shell-cards/ (NoticeStore,
 * with the joined runner's other card files: every merged notice there), short links (ShortLinks:
 * every unexpired code resolves). Returns a refusal for each that wouldn't load.
 */
export function runnerChecks(o: Options, writes: Write[], now: number): string[] {
  const files = new Map<string, string>();
  for (const w of writes) if (w.kind === "file") files.set(w.path, w.content);
  const bad: string[] = [];
  const check = (path: string, fn: () => void) => {
    try {
      fn();
    } catch (e) {
      bad.push(`the merged ${path} wouldn't load in the runner (${why(e)}): nothing is written`);
    }
  };
  withTemp((dir) => {
    const cfgPath = join(o.into, "runner.json");
    const cfg = files.get(cfgPath);
    if (cfg !== undefined)
      check(cfgPath, () => {
        const want = JSON.parse(cfg);
        const p = stage(dir, "runner.json", cfg);
        // No fixed id ("", not undefined: that would take TETHER_RUNNER_ID from this shell).
        const loaded = loadConfig(p, "");
        if (typeof want.runnerId === "string" && loaded.runnerId !== want.runnerId) throw new Error("its runner id would change");
        const prefs = new Prefs(p, 0);
        const lost = Object.keys(want.sessions ?? {}).filter((id) => JSON.stringify(prefs.get(id)) !== JSON.stringify(want.sessions[id]));
        if (lost.length) throw new Error(`sessions not read back: ${lost.slice(0, 5).join(", ")}`);
      });
    const credPath = join(o.intoData, "credentials.json");
    const creds = files.get(credPath);
    if (creds !== undefined)
      check(credPath, () => {
        new CredentialStore(stage(dir, "credentials.json", creds));
      });
    const costsPath = join(o.intoData, "costs.json");
    const costs = files.get(costsPath);
    if (costs !== undefined)
      check(costsPath, () => {
        const ledger = new CostLedger(stage(dir, "costs.json", costs));
        if (ledger.unreadableFile) throw new Error("the runner can't read it, and its next save would replace it");
        const lost = Object.keys(JSON.parse(costs).sessions ?? {}).filter((id) => !ledger.has(id));
        if (lost.length) throw new Error(`sessions not read back: ${lost.slice(0, 5).join(", ")}`);
      });
    // Notices and command cards are one store: staged together, with the joined runner's other card files.
    const noticesPath = join(o.into, "notices.json");
    const cardsDir = join(o.into, "shell-cards");
    const cards = [...files.keys()].filter((p) => dirname(p) === cardsDir);
    if (files.has(noticesPath) || cards.length)
      check(files.has(noticesPath) ? noticesPath : join(cardsDir, basename(cards[0]!)), () => {
        const base = join(dir, "notices");
        const notices = files.get(noticesPath) ?? (existsSync(noticesPath) ? readFileSync(noticesPath, "utf8") : "{}");
        const store = stage(base, "notices.json", notices);
        for (const f of isDir(cardsDir) ? readdirSync(cardsDir).filter((f) => f.endsWith(".json")) : []) if (!files.has(join(cardsDir, f))) stage(base, join("shell-cards", f), readFileSync(join(cardsDir, f), "utf8"));
        for (const p of cards) stage(base, join("shell-cards", basename(p)), files.get(p)!);
        const loaded = new NoticeStore(store);
        const want: [string, string][] = [];
        if (files.has(noticesPath)) for (const [id, e] of Object.entries<Json>(JSON.parse(notices))) for (const n of e?.notices ?? []) want.push([id, n?.msg?.id]);
        for (const p of cards) {
          const c = JSON.parse(files.get(p)!);
          for (const n of c.cards ?? []) want.push([c.sessionId, n?.msg?.id]);
        }
        const lost = want.filter(([id, m]) => !loaded.get(id).some((n) => n.msg.id === m));
        if (lost.length) throw new Error(`notices not read back: ${lost.slice(0, 5).map(([id, m]) => `${id}/${m}`).join(", ")}`);
      });
    const linksPath = join(o.into, "modules", "links", "links.json");
    const links = files.get(linksPath);
    if (links !== undefined)
      check(linksPath, () => {
        const loaded = new ShortLinks(stage(dir, "links.json", links), () => now);
        const lost = Object.entries<Json>(JSON.parse(links).links ?? {}).filter(([code, e]) => e?.expiresAt > now && loaded.resolve(code)?.sessionId !== e.sessionId);
        if (lost.length) throw new Error(`short links not read back: ${lost.slice(0, 5).map(([c]) => c).join(", ")}`);
      });
    // codex-threads.json: read as the runner does (JSON.parse of the whole file, an object of records).
    const threadsPath = join(o.into, "codex-threads.json");
    const threads = files.get(threadsPath);
    if (threads !== undefined)
      check(threadsPath, () => {
        const loaded = JSON.parse(readFileSync(stage(dir, "codex-threads.json", threads), "utf8"));
        if (!loaded || typeof loaded !== "object" || Array.isArray(loaded)) throw new Error("it isn't an object of thread records");
      });
  });
  return bad;
}

/** A session's prefs as they go to the joined runner: no process of the old runner's, the queue held. */
export function carry(prefs: Json, now: number): { prefs: Json; notes: string[] } {
  const p: Json = structuredClone(prefs);
  const notes: string[] = [];
  if (p.archived) notes.push("archived");
  if (p.pinned) notes.push("pinned");
  if (p.unread) notes.push(`unread (${p.unread})`);
  if (p.worktree?.path) notes.push(`worktree ${p.worktree.path}`);
  if (p.source && p.source !== "subscription") notes.push(`source ${p.source}`);
  if (p.running) notes.push("a turn was running there: not continued");
  for (const k of PROCESS_FIELDS) delete p[k];
  if (p.setup === "running") p.setup = "failed";
  // A waiting rate-limit retry: its message goes first in the queue, held, instead of being retried.
  if (p.retry && typeof p.retry === "object") {
    const r = p.retry as Json;
    if (typeof r.text === "string") {
      p.queue = [{ id: `merged-retry-${String(r.id ?? now)}`, text: r.text, ...(Array.isArray(r.attachments) && r.attachments.length ? { attachments: r.attachments } : {}), queuedAt: now }, ...(Array.isArray(p.queue) ? p.queue : [])];
      notes.push("its waiting retry is now a held queued message");
    }
    delete p.retry;
    delete p.retryThrottled;
  }
  if (Array.isArray(p.queue) && p.queue.length) {
    p.queue = p.queue.map((m: Json) => (typeof m?.at === "number" && !m.held ? { ...m, held: "restart" } : m));
    p.queueHeldBy = "restart";
    notes.push(`${p.queue.length} queued message${p.queue.length === 1 ? "" : "s"}, held until you resume`);
  }
  return { prefs: p, notes };
}

function planCredentials(o: Options, merged: Json, say: (l: string) => void, writes: Write[], leftOut: LeftOut[], track: Track): { runnerJson: boolean } {
  const fromCreds = readJson(join(o.fromData, "credentials.json"));
  const intoCreds = readJson(join(o.intoData, "credentials.json"));
  const accountsDir = join(o.fromData, "claude-accounts");
  const accounts = isDir(accountsDir) ? readdirSync(accountsDir).filter((a) => isDir(join(accountsDir, a))).sort() : [];
  const privateHosts = ["codex-keys", "opencode-keys"].flatMap((d) => (isDir(join(o.fromData, d)) ? readdirSync(join(o.fromData, d)).map((x) => `${d}/${x}`) : []));
  const slots = (c: Json | undefined) => [...["anthropic", "openai", "azure", "bedrock"].filter((k) => c?.[k]), ...Object.entries<Json>(c?.azureKeys ?? {}).map(([id, s]) => `azure key "${s?.name ?? id}"`)];
  const fromSlots = slots(fromCreds);
  if (!fromSlots.length && !accounts.length && !privateHosts.length) return { runnerJson: false };
  // Private hosts hold their own threads: never merged, so --remove-old --credentials keeps refusing while they're there.
  for (const h of privateHosts) leftOut.push({ path: join(o.fromData, h), why: "a private Codex/OpenCode host (its threads live there): never merged" });
  say("");
  const accountName = (id: string) => {
    const n = (merged.extraAccountNames ?? {})[`account:${id}`] ?? readJson(join(o.from, "runner.json"))?.extraAccountNames?.[`account:${id}`];
    return n?.displayName ? `${id} (${n.displayName})` : id;
  };
  if (!o.credentials) {
    say("Keys and accounts in the old runner (not copied: re-enter them in Settings, or run again with --credentials):");
    if (fromSlots.length) say(`  API keys: ${fromSlots.join(", ")}`);
    if (accounts.length) say(`  Claude accounts: ${accounts.map(accountName).join(", ")}`);
    if (privateHosts.length) say(`  private Codex/OpenCode hosts (never copied): ${privateHosts.join(", ")}`);
    return { runnerJson: false };
  }
  say("Keys and accounts (--credentials: copied where the joined runner has none):");
  let runnerJson = false;
  // Both files as the runner reads them (version 3, every key valid), or no key is copied.
  const fromProblem = fromCreds && credentialsProblem(fromCreds);
  const intoProblem = fromCreds && !fromProblem && intoCreds ? credentialsProblem(intoCreds) : undefined;
  if (fromCreds && (fromProblem || intoProblem)) {
    const reason = fromProblem ? `the old runner's credentials.json: ${fromProblem}` : `the joined runner's credentials.json: ${intoProblem}`;
    say(`  API keys: none copied (${reason}). Not copied: ${fromSlots.join(", ") || "none"}`);
    leftOut.push({ path: join(o.fromData, "credentials.json"), why: `API keys not copied (${reason})` });
  } else if (fromCreds) {
    const credPath = join(o.fromData, "credentials.json");
    const out: Json = structuredClone(intoCreds ?? { version: 3 });
    const added: string[] = [];
    const keptTheirs: string[] = [];
    const full: string[] = [];
    for (const k of ["anthropic", "openai", "azure", "bedrock"])
      if (fromCreds[k]) {
        if (out[k]) {
          keptTheirs.push(k);
          if (JSON.stringify(out[k]) !== JSON.stringify(fromCreds[k])) track.conflict(`key:${k}`, fromCreds[k], { path: credPath, why: `API key ${k}: the joined runner's own kept` });
        } else {
          track.carry(`key:${k}`, fromCreds[k]);
          out[k] = fromCreds[k];
          added.push(k);
          // A key's settings come with it when there are none.
          if (k === "azure" && fromCreds.azureSettings && !out.azureSettings) out.azureSettings = fromCreds.azureSettings;
          if (k === "azure" && fromCreds.azureKeyName && !out.azureKeyName) out.azureKeyName = fromCreds.azureKeyName;
          if (k === "bedrock" && fromCreds.bedrockSettings && !out.bedrockSettings) out.bedrockSettings = fromCreds.bedrockSettings;
        }
      }
    const names = new Set(Object.values<Json>(out.azureKeys ?? {}).map((s) => String(s?.name ?? "").toLowerCase()));
    for (const [id, s] of Object.entries<Json>(fromCreds.azureKeys ?? {})) {
      const name = String(s?.name ?? id);
      if (out.azureKeys?.[id] || names.has(name.toLowerCase())) {
        keptTheirs.push(`azure key "${name}"`);
        // The same key under that id, or under that name, is carried; another one isn't.
        const same = Object.entries<Json>(out.azureKeys ?? {}).some(([i, t]) => (i === id || String(t?.name ?? i).toLowerCase() === name.toLowerCase()) && t?.key === s?.key);
        if (!same) track.conflict(`azure:${id}`, s, { path: credPath, why: `azure key "${name}": the joined runner's own kept` });
      }
      // The runner refuses a file with AZURE_MAX_KEYS named keys or more (and so every key in it).
      else if (Object.keys(out.azureKeys ?? {}).length >= AZURE_NAMED_MAX) full.push(`azure key "${name}"`);
      else {
        track.carry(`azure:${id}`, s);
        out.azureKeys = { ...(out.azureKeys ?? {}), [id]: s };
        names.add(name.toLowerCase());
        added.push(`azure key "${name}"`);
      }
    }
    if (added.length) writes.push({ kind: "file", path: join(o.intoData, "credentials.json"), content: JSON.stringify(out, null, 2) });
    say(`  API keys copied: ${added.length ? added.join(", ") : "none"}${keptTheirs.length ? `; the joined runner's kept: ${keptTheirs.join(", ")}` : ""}`);
    if (full.length) {
      say(`  Not copied, the joined runner holds at most ${AZURE_NAMED_MAX} named Azure keys: ${full.join(", ")}`);
      leftOut.push({ path: credPath, why: `Azure keys not copied (the joined runner is full): ${full.join(", ")}` });
    }
  }
  const intoAccounts = join(o.intoData, "claude-accounts");
  for (const a of accounts) {
    const mine = treeDigest(join(accountsDir, a));
    if (existsSync(join(intoAccounts, a))) {
      say(`  Claude account ${accountName(a)}: the joined runner has it; kept`);
      if (!isDir(join(intoAccounts, a)) || treeDigest(join(intoAccounts, a)) !== mine) track.conflict(`account:${a}`, mine, { path: join(accountsDir, a), why: `Claude account ${accountName(a)}: the joined runner's own kept` });
      continue;
    }
    track.carry(`account:${a}`, mine);
    writes.push({ kind: "copy", from: join(accountsDir, a), to: join(intoAccounts, a) });
    say(`  Claude account ${accountName(a)}: copied`);
    const name = readJson(join(o.from, "runner.json"))?.extraAccountNames?.[`account:${a}`];
    if (name && !merged.extraAccountNames?.[`account:${a}`]) {
      merged.extraAccountNames = { ...(merged.extraAccountNames ?? {}), [`account:${a}`]: name };
      runnerJson = true;
    }
  }
  if (privateHosts.length) say(`  private Codex/OpenCode hosts (never copied): ${privateHosts.join(", ")}`);
  return { runnerJson };
}

/** A shell card still marked running: its process ended with the old runner; never handed to the new one (it would end that process group). */
const runningCard = (n: Json) => n?.msg?.shell && (n.msg.shell.state === "running" || n.msg.shell.pgid);

function unionNotices(a: Json[], b: Json[]): { list: Json[]; added: number } {
  const have = new Set(a.map((n) => n?.msg?.id));
  const add = b.filter((n) => n?.msg?.id && !have.has(n.msg.id) && !runningCard(n));
  return { list: [...a, ...add].sort((x, y) => (x.msg?.ts ?? 0) - (y.msg?.ts ?? 0)), added: add.length };
}

function planNotices(o: Options, say: (l: string) => void, writes: Write[]) {
  const from = readJson(join(o.from, "notices.json")) ?? {};
  const into = readJson(join(o.into, "notices.json")) ?? {};
  const out: Json = { ...into };
  let sessions = 0;
  let notices = 0;
  let running = 0;
  for (const [id, e] of Object.entries<Json>(from)) {
    if (!Array.isArray(e?.notices)) continue;
    running += e.notices.filter(runningCard).length;
    const had = out[id] as Json | undefined;
    const { list, added } = unionNotices(Array.isArray(had?.notices) ? had!.notices : [], e.notices);
    if (!added) continue;
    out[id] = { at: Math.max(had?.at ?? 0, e.at ?? 0), notices: list };
    sessions++;
    notices += added;
  }
  if (notices) writes.push({ kind: "file", path: join(o.into, "notices.json"), content: JSON.stringify(out) });
  // Command cards: one file per session (shell-cards/<hash of its id>.json), the same name in both.
  let cards = 0;
  const cardsDir = join(o.from, "shell-cards");
  for (const f of isDir(cardsDir) ? readdirSync(cardsDir).filter((f) => f.endsWith(".json")).sort() : []) {
    const c = readJson(join(cardsDir, f));
    if (!c || typeof c.sessionId !== "string" || !Array.isArray(c.cards)) continue;
    running += c.cards.filter(runningCard).length;
    const theirs = readJson(join(o.into, "shell-cards", f));
    const { list, added } = unionNotices(Array.isArray(theirs?.cards) ? theirs!.cards : [], c.cards);
    if (!added) continue;
    cards += added;
    writes.push({ kind: "file", path: join(o.into, "shell-cards", f), content: JSON.stringify({ sessionId: c.sessionId, at: Math.max(theirs?.at ?? 0, c.at ?? 0), cards: list }) });
  }
  if (notices || cards || running) {
    say("");
    say(`Notices: ${notices} added in ${sessions} session${sessions === 1 ? "" : "s"}; command cards: ${cards} added${running ? `; ${running} still marked running in the old runner left out` : ""}.`);
  }
}

/** Files under `from` that `to` doesn't have (by relative path): copied. Same name, other content: theirs kept, listed. */
function planMissingFiles(from: string, to: string, label: string, say: (l: string) => void, writes: Write[], track: Track) {
  if (!isDir(from)) return;
  const added: string[] = [];
  const differ: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) {
        const rel = relative(from, p);
        const target = join(to, rel);
        if (!existsSync(target)) {
          added.push(rel);
          writes.push({ kind: "copy", from: p, to: target });
          track.carry(`${label.toLowerCase()}:${rel}`, sha(p));
        } else if (!sameFile(p, target)) {
          differ.push(rel);
          track.conflict(`${label.toLowerCase()}:${rel}`, sha(p), { path: p, why: `in both with other content, the joined runner's kept` });
        }
      }
    }
  };
  walk(from);
  if (added.length || differ.length) {
    say("");
    say(`${label}: ${added.length} file${added.length === 1 ? "" : "s"} copied${differ.length ? `; in both with other content, the joined runner's kept: ${differ.join(", ")}` : ""}.`);
  }
}

const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

/** One hash of a folder: each entry's relative path and its content hash, link target, or "dir". */
function treeDigest(dir: string): string {
  const parts: string[] = [];
  const walk = (p: string, rel: string) => {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) parts.push(`${rel}\0link\0${readlinkSync(p)}`);
    else if (st.isDirectory()) {
      parts.push(`${rel}\0dir`);
      for (const name of readdirSync(p).sort()) walk(join(p, name), join(rel, name));
    } else if (st.isFile()) parts.push(`${rel}\0file\0${sha(p)}`);
  };
  walk(dir, ".");
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}
const sameFile = (a: string, b: string) => {
  try {
    return sha(a) === sha(b);
  } catch {
    return false;
  }
};

function planCosts(o: Options, say: (l: string) => void, writes: Write[], leftOut: LeftOut[], track: Track) {
  const fromPath = join(o.fromData, "costs.json");
  const intoPath = join(o.intoData, "costs.json");
  const from = readJson(fromPath);
  if (!from?.sessions) return;
  const into = readJson(intoPath) ?? { version: 1, sessions: {} };
  const notMerged = (reason: string) => {
    say("");
    say(`API costs: not merged (${reason}).`);
    leftOut.push({ path: fromPath, why: `API costs not merged (${reason})` });
  };
  if (from.version !== 1 || into.version !== 1) return notMerged(`costs.json version ${from.version} into ${into.version}; this tool knows 1`);
  // Each side as the runner reads it: one entry it refuses makes the whole file unreadable, and its next save would wipe it.
  if (new CostLedger(fromPath).unreadableFile) return notMerged(`the runner can't read the old runner's ${fromPath}`);
  if (existsSync(intoPath) && new CostLedger(intoPath).unreadableFile) return notMerged(`the runner can't read the joined runner's own ${intoPath}; it is left as it is`);
  const out: Json = { version: 1, sessions: { ...(into.sessions ?? {}) } };
  let copied = 0;
  let merged = 0;
  const conflicts: string[] = [];
  for (const [id, e] of Object.entries<Json>(from.sessions)) {
    const theirs = out.sessions[id] as Json | undefined;
    if (!theirs) {
      out.sessions[id] = e;
      for (const [rid, r] of Object.entries<Json>(e.reports ?? {})) track.carry(`cost:${id}/${rid}`, r);
      copied++;
      continue;
    }
    const reports: Json = { ...(theirs.reports ?? {}) };
    let added = 0;
    for (const [rid, r] of Object.entries<Json>(e.reports ?? {})) {
      if (!Object.hasOwn(reports, rid)) {
        reports[rid] = r;
        track.carry(`cost:${id}/${rid}`, r);
        added++;
      } else if (JSON.stringify(reports[rid]) !== JSON.stringify(r)) {
        conflicts.push(`${id}/${rid}`);
        track.conflict(`cost:${id}/${rid}`, r, { path: fromPath, why: `cost report ${id}/${rid}: the same report with other numbers, the joined runner's kept` });
      }
    }
    if (!added) continue;
    const reasons = [...new Set([...(theirs.reasons ?? []), ...(e.reasons ?? [])])];
    out.sessions[id] = { complete: !!theirs.complete && !!e.complete, reports, ...(reasons.length ? { reasons } : {}) };
    merged++;
  }
  if (copied || merged) writes.push({ kind: "file", path: join(o.intoData, "costs.json"), content: JSON.stringify(out) });
  if (copied || merged || conflicts.length) {
    say("");
    say(`API costs: ${copied} session${copied === 1 ? "" : "s"} copied, ${merged} merged${conflicts.length ? `; the same report with other numbers, the joined runner's kept: ${conflicts.join(", ")}` : ""}.`);
  }
}

function planLinks(o: Options, now: number, say: (l: string) => void, writes: Write[], track: Track) {
  const fromPath = join(o.from, "modules", "links", "links.json");
  const from = readJson(fromPath);
  if (!from?.links) return;
  const into = readJson(join(o.into, "modules", "links", "links.json")) ?? { links: {} };
  const out: Json = { ...into, links: { ...(into.links ?? {}) } };
  let added = 0;
  let expired = 0;
  const conflicts: string[] = [];
  for (const [code, e] of Object.entries<Json>(from.links)) {
    if (typeof e?.expiresAt === "number" && e.expiresAt <= now) {
      expired++;
      continue;
    }
    const theirs = out.links[code];
    if (!theirs) {
      out.links[code] = e;
      track.carry(`link:${code}`, e);
      added++;
    } else if (theirs.sessionId !== e.sessionId) {
      conflicts.push(code);
      track.conflict(`link:${code}`, e, { path: fromPath, why: `short link ${code}: the joined runner uses it for another session` });
    }
  }
  if (added) writes.push({ kind: "file", path: join(o.into, "modules", "links", "links.json"), content: JSON.stringify(out) });
  if (added || expired || conflicts.length) {
    say("");
    say(`Short links: ${added} copied${expired ? `, ${expired} expired left out` : ""}${conflicts.length ? `; codes the joined runner uses for another session, its own kept: ${conflicts.join(", ")}` : ""}.`);
  }
}

function planChildren(o: Options, say: (l: string) => void, writes: Write[], track: Track) {
  const fromPath = join(o.from, "modules", "peers", "children.json");
  const from = readJson(fromPath);
  if (!from) return;
  const into = readJson(join(o.into, "modules", "peers", "children.json")) ?? {};
  const out: Json = { ...into };
  let added = 0;
  for (const [id, c] of Object.entries(from))
    if (!Object.hasOwn(out, id)) {
      out[id] = c;
      track.carry(`child:${id}`, c);
      added++;
    } else if (JSON.stringify(out[id]) !== JSON.stringify(c)) track.conflict(`child:${id}`, c, { path: fromPath, why: `agent-started session record ${id}: the joined runner's kept` });
  if (!added) return;
  writes.push({ kind: "file", path: join(o.into, "modules", "peers", "children.json"), content: JSON.stringify(out) });
  say("");
  say(`Agent-started sessions (peers): ${added} record${added === 1 ? "" : "s"} copied.`);
}

/** A Codex thread's record without its timestamp (rewritten at every save): to tell two records apart. */
const threadRecord = (r: Json) => {
  const { at: _at, ...rest } = r;
  return rest;
};

/**
 * codex-threads.json (src/adapters/codex/remember.ts): the old runner's records of Codex threads it
 * made (a carried-over thread's transcript, a moved session's history injected, the Default model,
 * its settings until its first turn). Copied by thread id when the joined runner has none. A thread on
 * a private Codex host isn't: the host isn't merged, and the joined runner would take the record for
 * a host of its own to run. One the joined runner has otherwise is left out (its own kept).
 */
function planCodexThreads(o: Options, say: (l: string) => void, writes: Write[], leftOut: LeftOut[], track: Track) {
  const fromPath = join(o.from, "codex-threads.json");
  const intoPath = join(o.into, "codex-threads.json");
  const notMerged = (reason: string) => {
    say("");
    say(`Codex threads' records: not merged (${reason}).`);
    leftOut.push({ path: fromPath, why: `Codex threads' records not merged (${reason})` });
  };
  let from: Json | undefined;
  try {
    from = readJson(fromPath);
  } catch {
    return notMerged(`the old runner's ${fromPath} can't be read as JSON`);
  }
  if (!from || !Object.keys(from).length) return;
  let into: Json | undefined;
  try {
    into = readJson(intoPath);
  } catch {
    return notMerged(`the joined runner's own ${intoPath} can't be read as JSON; it is left as it is`);
  }
  const out: Json = { ...(into ?? {}) };
  let added = 0;
  const conflicts: string[] = [];
  const onPrivate: string[] = [];
  for (const [id, r] of Object.entries<Json>(from)) {
    if (!r || typeof r !== "object" || Array.isArray(r)) continue;
    if (r.source) {
      onPrivate.push(id);
      leftOut.push({ path: fromPath, why: `Codex thread ${id}: on a private Codex/OpenCode host, which isn't merged` });
      continue;
    }
    const theirs = out[id] as Json | undefined;
    if (!theirs) {
      out[id] = r;
      track.carry(`codex:${id}`, r);
      added++;
    } else if (JSON.stringify(threadRecord(theirs)) !== JSON.stringify(threadRecord(r))) {
      conflicts.push(id);
      track.conflict(`codex:${id}`, r, { path: fromPath, why: `Codex thread ${id}: the joined runner's record kept` });
    } else track.carry(`codex:${id}`, r);
  }
  if (added) writes.push({ kind: "file", path: intoPath, content: JSON.stringify(out) });
  if (added || conflicts.length || onPrivate.length) {
    say("");
    say(`Codex threads' records: ${added} copied${conflicts.length ? `; the joined runner's own kept: ${conflicts.join(", ")}` : ""}${onPrivate.length ? `; on a private Codex/OpenCode host, not merged: ${onPrivate.join(", ")}` : ""}.`);
  }
}

// ---------------------------------------------------------------------------------------------------
// Backup: a copy, a manifest of hashes, and a read-back of every file against it

export interface Manifest {
  at: number;
  /** what was copied: the source folder by its name in the backup */
  sources: Record<string, string>;
  /** relative path in the backup → sha256 (files), "dir", or "link:<target>" */
  entries: Record<string, string>;
  /** sockets, fifos: not copied */
  skipped: string[];
}

/**
 * Copies `src` to `dest`, which must not exist (each file, folder and link is created exclusively:
 * anything already at a name, a link too, makes it throw EEXIST, and nothing is written through it):
 * files with their mode, folders, links as links; sockets and fifos skipped. `made` is called once
 * `dest` itself was created (from then on it is this copy's to remove).
 */
function copyTree(src: string, dest: string, rel: string, m: Manifest, made?: () => void) {
  const st = lstatSync(src);
  if (st.isSymbolicLink()) {
    const target = readlinkSync(src);
    symlinkSync(target, dest);
    made?.();
    m.entries[rel] = `link:${target}`;
  } else if (st.isDirectory()) {
    mkdirSync(dest, { mode: 0o700 });
    made?.();
    for (const name of readdirSync(src).sort()) copyTree(join(src, name), join(dest, name), join(rel, name), m);
    chmodSync(dest, st.mode & 0o7777);
    m.entries[rel] = "dir";
  } else if (st.isFile()) {
    copyFileSync(src, dest, constants.COPYFILE_EXCL);
    made?.();
    chmodSync(dest, st.mode & 0o7777);
    m.entries[rel] = sha(src);
  } else m.skipped.push(rel);
}

/** Backs up folders (name in the backup → folder) to `dir`, then verifies it. Throws when it can't. */
export function makeBackup(dir: string, sources: Record<string, string>, now: number): Manifest {
  const exists = () => new Error(`the backup folder ${dir} exists already`);
  if (existsSync(dir) || isLink(dir)) throw exists();
  mkdirSync(dirname(resolve(dir)), { recursive: true, mode: 0o700 });
  // Made here, exclusively: one that appeared since the check (or a link) stops it.
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (e: any) {
    if (e?.code === "EEXIST") throw exists();
    throw e;
  }
  chmodSync(dir, 0o700);
  const m: Manifest = { at: now, sources, entries: {}, skipped: [] };
  for (const [name, src] of Object.entries(sources)) copyTree(src, join(dir, name), name, m);
  createFile(join(dir, "manifest.json"), JSON.stringify(m, null, 2));
  const bad = verifyBackup(dir);
  if (bad.length) throw new Error(`the backup in ${dir} didn't verify: ${bad.slice(0, 5).join("; ")}`);
  return m;
}

/** Reads the backup back against its manifest: every entry there, every file's hash. Returns what's wrong (empty: verified). */
export function verifyBackup(dir: string): string[] {
  let m: Manifest;
  try {
    m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  } catch (e: any) {
    return [`no readable manifest.json in ${dir} (${e?.message ?? e})`];
  }
  const bad: string[] = [];
  for (const [rel, want] of Object.entries(m.entries ?? {})) {
    const p = join(dir, rel);
    try {
      const st = lstatSync(p);
      if (want === "dir") {
        if (!st.isDirectory()) bad.push(`${rel} isn't a folder`);
      } else if (want.startsWith("link:")) {
        if (!st.isSymbolicLink() || readlinkSync(p) !== want.slice(5)) bad.push(`${rel} isn't the same link`);
      } else if (!st.isFile() || sha(p) !== want) bad.push(`${rel} differs`);
    } catch (e: any) {
      bad.push(`${rel} can't be read (${e?.code ?? e?.message ?? e})`);
    }
  }
  if (!Object.keys(m.entries ?? {}).length) bad.push("the manifest lists nothing");
  return bad;
}

const stamp = (now: number) => new Date(now).toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");

// ---------------------------------------------------------------------------------------------------
// Applying

/**
 * Writes `path` whole: to a temporary name beside it (random, created exclusively: something already
 * there, a link too, stops it and is left alone), then renamed into place.
 */
export function writeAtomic(path: string, content: string, tmp = tempName(path)) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  createFile(tmp, content.endsWith("\n") ? content : `${content}\n`);
  try {
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Copies a file or folder that isn't there yet (never over anything): to a temporary name beside it
 * (random, created exclusively), then renamed into place, so a failure never leaves half of it under
 * its real name. Something already at the temporary name stops it and is left alone.
 */
export function copyNew(from: string, to: string, tmp = tempName(to)) {
  if (existsSync(to) || isLink(to)) return;
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  const m: Manifest = { at: 0, sources: {}, entries: {}, skipped: [] };
  let made = false;
  try {
    copyTree(from, tmp, "", m, () => (made = true));
    renameSync(tmp, to);
  } catch (e) {
    if (made) rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

/**
 * What the old runner's folders held that the merge reads (MERGED_CONFIG, MERGED_DATA): path →
 * "sha256:<content hash>" (files), "dir", or "link:<target>". Kept in the merge's record;
 * --remove-old compares it with the folders as they are then.
 */
export function sourceSnapshot(o: Options): Record<string, string> {
  const out: Record<string, string> = {};
  const sameData = real(o.fromData) === real(o.from);
  const roots: [string, string, string[]][] = sameData ? [["config", o.from, [...MERGED_CONFIG, ...MERGED_DATA]]] : [["config", o.from, MERGED_CONFIG], ["data", o.fromData, MERGED_DATA]];
  const walk = (p: string, rel: string) => {
    let st;
    try {
      st = lstatSync(p);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) out[rel] = `link:${readlinkSync(p)}`;
    else if (st.isDirectory()) {
      out[rel] = "dir";
      for (const name of readdirSync(p).sort()) walk(join(p, name), join(rel, name));
    } else if (st.isFile()) out[rel] = `sha256:${sha(p)}`;
  };
  for (const [label, dir, names] of roots) for (const n of names) walk(join(dir, n), join(label, n));
  return out;
}

/**
 * The commands that put folders back as the backup has them (`unit` stopped first and started after;
 * null: none); a folder the merge created (`created`) is moved aside when it is there.
 */
export function restoreCommands(backup: string, sources: [string, string][], unit: string | null = null, created: string[] = []): string[] {
  const q = (p: string) => (/^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`);
  return [
    ...(unit ? [`systemctl --user stop ${unit}`] : []),
    ...sources.flatMap(([name, dir]) => [`mv ${q(dir)} ${q(`${dir}.after-merge`)}`, `cp -a ${q(join(backup, name))} ${q(dir)}`]),
    ...created.map((dir) => `if [ -e ${q(dir)} ]; then mv ${q(dir)} ${q(`${dir}.after-merge`)}; fi`),
    ...(unit ? [`systemctl --user start ${unit}`] : []),
  ];
}

/** Commands as printed: one per line, each but the last ending in `&&`, so one that fails stops the rest. */
export const chained = (cmds: string[]) => cmds.map((c, i) => (i < cmds.length - 1 ? `${c} &&` : c));

/** A failure after the backup was made: the backup's path and the commands that restore it. */
export class MergeFailed extends Error {
  constructor(
    message: string,
    readonly backup: string,
    readonly restore: string[],
  ) {
    super(message);
  }
}

export function applyMerge(o: Options, plan: Plan, deps: Deps): { backup: string; restore: string[] } {
  const now = deps.now();
  const backup = plan.backup;
  // Checked again just before: the plan may be a moment old.
  const bad = [...overlapRefusals(mergeTrees(o, backup)), ...writeRefusals(o, plan.writes), ...runningRefusals(o, deps)];
  if (bad.length) throw new Error(bad.join("; "));
  const sources = backupSources(o);
  const created = createdFolders(o, plan.writes);
  // No service named here: the person stops and starts their runner however it runs (README).
  const restore = restoreCommands(backup, sources, null, created);
  const snapshot = plan.snapshot ?? sourceSnapshot(o);
  makeBackup(backup, Object.fromEntries(sources), now);
  deps.log(`Backup of the joined runner's folders: ${backup} (verified)`);
  try {
    // The backup may have taken a while: a runner started meanwhile stops it before the first write.
    const started = runningRefusals(o, deps);
    if (started.length) throw new Error(started.join("; "));
    for (const w of plan.writes) {
      if (w.kind === "file") writeAtomic(w.path, w.content);
      else copyNew(w.from, w.to);
    }
    writeAtomic(join(o.into, RECORD), JSON.stringify({ at: now, from: real(o.from), fromData: real(o.fromData), backup, credentials: o.credentials, sources: snapshot, leftOut: plan.leftOut, carried: plan.carried ?? {}, ...(created.length ? { createdData: created } : {}) }, null, 2));
  } catch (e) {
    throw new MergeFailed(why(e), backup, restore);
  }
  return { backup, restore };
}

// ---------------------------------------------------------------------------------------------------
// --remove-old: the old runner's state goes, after checks and a verified backup

export interface RemovePlan {
  lines: string[];
  refusals: string[];
  /** where the old runner's folders are backed up before anything is removed */
  backup: string;
  /** paths to delete */
  remove: string[];
  /** folders to remove when they end up empty */
  thenEmpty: string[];
}

/** --remove-old's backup folder: --backup-dir, else `<from>.bak-old-<time>` beside the old config folder. */
export const removeBackupPath = (o: Options, now: number) => o.backupDir ?? `${resolve(o.from)}.bak-old-${stamp(now)}`;

export function planRemoveOld(o: Options, deps: Deps): RemovePlan {
  const lines: string[] = [];
  const refusals: string[] = [];
  const remove: string[] = [];
  const thenEmpty: string[] = [];
  const home = real(homedir());
  const backup = removeBackupPath(o, deps.now());
  const folders = [...new Set([o.from, o.fromData].filter(isDir).map((d) => resolve(d)))];
  if (!isDir(o.from)) refusals.push(`--from ${o.from} isn't a folder`);
  for (const d of folders) {
    const r = real(d);
    if (r !== d) refusals.push(`${d} is reached through a link (${r}): give its real path`);
    if (r === "/" || r === home || home.startsWith(`${r}/`)) refusals.push(`${d} is your home folder or above it`);
  }
  // What is removed may not be, hold or sit inside the joined runner's folders, the merge's backup
  // or this step's own backup (compared by real paths).
  const rec = readJson(join(o.into, RECORD));
  refusals.push(
    ...overlapRefusals([
      { flag: "--from", path: o.from, role: "source" },
      { flag: "--from-data", path: o.fromData, role: "source" },
      { flag: "--into", path: o.into, role: "target" },
      { flag: "--into-data", path: o.intoData, role: "target" },
      { flag: o.backupDir ? "--backup-dir" : "the backup", path: backup, role: "backup" },
      ...(typeof rec?.backup === "string" ? [{ flag: "the merge's backup", path: rec.backup as string, role: "backup" as const }] : []),
    ]),
  );
  // Only a runner on the old folders (or the desktop runner's unit) stops this: it never touches --into.
  refusals.push(...runningRefusals(o, deps, true));
  // The merge ran from these folders.
  if (!rec) refusals.push(`no ${RECORD} in ${o.into}: run the merge with --apply first`);
  else if (rec.from !== real(o.from) || rec.fromData !== real(o.fromData)) refusals.push(`the merge in ${o.into} was from ${rec.from} and ${rec.fromData}, not these folders`);
  else {
    const bad = typeof rec.backup === "string" ? verifyBackup(rec.backup) : ["no backup named"];
    if (bad.length) refusals.push(`the merge's backup ${rec.backup} doesn't verify: ${bad.slice(0, 3).join("; ")}`);
    refusals.push(...unmergedRefusals(o, rec));
  }
  // Only the old desktop runner's data: its runner.json is a desktop runner's, and nothing else is there.
  const cfg = readJson(join(o.from, "runner.json"));
  if (!cfg) refusals.push(`${o.from} has no runner.json`);
  else if (!existsSync(join(o.from, "endpoint.json")) && !/^runner-/.test(String(cfg.runnerId))) refusals.push(`${o.from} doesn't look like the desktop app's runner (no endpoint.json, runner id ${cfg.runnerId})`);
  const sameData = real(o.fromData) === real(o.from);
  const known = (dir: string) => (dir === o.from ? (sameData ? new Set([...CONFIG_NAMES, ...DATA_NAMES]) : CONFIG_NAMES) : DATA_NAMES);
  const kept: [string, string][] = [];
  const notOurs = (p: string) => refusals.push(`${p} isn't the runner's: this folder holds something else, so nothing is removed`);
  const linked = (p: string) => refusals.push(`${p} is a link: remove it yourself if you mean to`);
  /** A known name is what the runner makes there: a socket (SOCKETS), else a file, or a folder where `folderOk`. */
  const shaped = (p: string, name: string, folderOk: boolean) => {
    const st = lstatSync(p);
    return SOCKETS.has(name) ? st.isSocket() || st.isFile() : st.isFile() || (folderOk && st.isDirectory());
  };
  /**
   * modules/: only the modules' own files (MODULE_FILES, MODULE_LEFTOVERS) go, file by file, then
   * their folders if empty; anything else in it stops --remove-old. Moved sessions' history and the
   * checkpoints' index stay where they are (KEPT_IN_PLACE).
   */
  const planModules = (modules: string) => {
    if (!isDir(modules)) return void notOurs(modules);
    for (const m of readdirSync(modules).sort()) {
      const mp = join(modules, m);
      if (lstatSync(mp).isSymbolicLink()) {
        linked(mp);
        continue;
      }
      if (KEPT_IN_PLACE[`modules/${m}`]) {
        kept.push([mp, KEPT_IN_PLACE[`modules/${m}`]!]);
        continue;
      }
      const files = Object.hasOwn(MODULE_FILES, m) ? MODULE_FILES[m]! : undefined;
      if (!files || !isDir(mp)) {
        notOurs(mp);
        continue;
      }
      for (const f of readdirSync(mp).sort()) {
        const p = join(mp, f);
        const st = lstatSync(p);
        const leftover = MODULE_LEFTOVERS[m]?.test(f) ? (m === "git" ? st.isDirectory() && readdirSync(p).every((x) => (x === "a" || x === "b") && lstatSync(join(p, x)).isFile()) : st.isFile()) : false;
        if (st.isSymbolicLink()) linked(p);
        else if (KEPT_IN_PLACE[`modules/${m}/${f}`]) kept.push([p, KEPT_IN_PLACE[`modules/${m}/${f}`]!]);
        else if ((files.has(f) ? shaped(p, f, false) : !!tempOf(p, files)) || leftover) remove.push(p);
        else notOurs(p);
      }
      thenEmpty.push(mp);
    }
    thenEmpty.push(modules);
  };
  for (const dir of [o.from, ...(sameData ? [] : [o.fromData])]) {
    if (!isDir(dir)) continue;
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      if (lstatSync(p).isSymbolicLink()) {
        if (known(dir).has(name)) linked(p);
        else notOurs(p);
        continue;
      }
      // A leftover temp counts as the file it is of: a stored key's stays unless --credentials.
      const of = known(dir).has(name) ? name : tempOf(p, known(dir));
      if (!of || (of === name && !shaped(p, name, true))) {
        notOurs(p);
        continue;
      }
      if (CREDENTIAL_NAMES.has(of) && !o.credentials) kept.push([p, "stored keys or Claude accounts; --credentials removes them too"]);
      else if (dir === o.from && KEPT_IN_PLACE[name]) kept.push([p, KEPT_IN_PLACE[name]!]);
      else if (dir === o.from && name === "modules") planModules(p);
      else remove.push(p);
    }
    thenEmpty.push(dir);
  }
  // A session working in the old folders would lose its folder with them.
  const fromDirs = [...new Set([real(o.from), real(o.fromData)])];
  const sessionLines = new Set<string>();
  for (const c of [cfg, readJson(join(o.into, "runner.json"))])
    for (const [id, s] of Object.entries<Json>(c?.sessions && typeof c.sessions === "object" ? c.sessions : {})) {
      if (!s || typeof s !== "object") continue;
      const paths: [string, unknown][] = [["projectPath", s.projectPath], ["pinned row's projectPath", s.pinnedRow?.projectPath], ["worktree", s.worktree?.path], ["worktree's repo", s.worktree?.repo]];
      for (const [what, v] of paths) {
        if (typeof v !== "string" || !isAbsolute(v)) continue;
        const d = fromDirs.find((r) => within(canonical(v), r));
        if (d) sessionLines.add(`session ${id}'s ${what} ${v} is inside ${d}: nothing is removed while a session works there`);
      }
    }
  refusals.push(...sessionLines);
  lines.push(`Remove the old runner's state from ${[...new Set([o.from, o.fromData])].join(" and ")}:`);
  for (const p of remove) lines.push(`  remove  ${p}`);
  for (const [p, why] of kept) lines.push(`  keep    ${p} (${why})`);
  const room = backupRoom(backup, folders.reduce((n, d) => n + treeBytes(d), 0), deps);
  if (room.refusal) refusals.push(room.refusal);
  lines.push(`  then the folders themselves, if empty. A verified backup of ${folders.length > 1 ? "both folders" : "the folder"} is made first, in ${backup} (${room.line}).`);
  return { lines, refusals, backup, remove, thenEmpty };
}

/**
 * What --remove-old would lose: anything the merge reads that changed or appeared in the old
 * folders since the merge (its record's snapshot), and anything the merge left out that is still
 * there (a file moved out of the folder no longer counts). Keys, accounts and private hosts count
 * only with --credentials (else they stay), which also needs a merge with --credentials.
 */
function unmergedRefusals(o: Options, rec: Json): string[] {
  const out: string[] = [];
  const credential = (rel: string) => /^(config|data)\/(credentials\.json|claude-accounts)(\/|$)/.test(rel);
  /** A left-out path among the stored keys and accounts (CREDENTIAL_NAMES at the top of a folder of the old runner's). */
  const credentialPath = (p: string) => {
    const r = canonical(p);
    for (const root of [rec.fromData, rec.from, real(o.fromData), real(o.from)]) {
      if (typeof root !== "string" || !within(r, root) || r === root) continue;
      return CREDENTIAL_NAMES.has(relative(root, r).split("/")[0]!);
    }
    return false;
  };
  /** A left-out path --remove-old leaves where it is anyway (KEPT_IN_PLACE, in the old config folder). */
  const keptInPlace = (p: string) => {
    const r = canonical(p);
    for (const root of [rec.from, real(o.from)]) {
      if (typeof root !== "string" || !within(r, root) || r === root) continue;
      const rel = relative(root, r);
      return Object.keys(KEPT_IN_PLACE).some((k) => rel === k || rel.startsWith(`${k}/`));
    }
    return false;
  };
  const there = (p: string) => {
    try {
      lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };
  if (!rec.sources || typeof rec.sources !== "object") return [`the merge's record in ${o.into} doesn't say what the old folders held: run the merge again (dry run, then --apply) with this version first`];
  const now = sourceSnapshot(o);
  const changed = Object.entries(now)
    .filter(([rel, v]) => v !== "dir" && rec.sources[rel] !== v && (o.credentials || !credential(rel)))
    .map(([rel]) => rel);
  if (changed.length) out.push(`the old runner's folders changed since the merge (${changed.slice(0, 5).join(", ")}${changed.length > 5 ? `, ${changed.length - 5} more` : ""}): run the merge again (dry run, then --apply) first`);
  if (o.credentials && !rec.credentials) out.push("the merge didn't copy keys and accounts: --credentials here would remove ones the joined runner never got. Run the merge with --credentials first, or leave --credentials out here");
  if (rec.leftOut !== undefined && !Array.isArray(rec.leftOut)) out.push(`the merge's record in ${o.into} doesn't list what it left out: run the merge again (dry run, then --apply) first`);
  const left = (Array.isArray(rec.leftOut) ? (rec.leftOut as LeftOut[]) : []).filter((l) => typeof l?.path === "string" && (o.credentials || !credentialPath(l.path)) && !keptInPlace(l.path) && there(l.path));
  const hints = new Map<string, string | undefined>();
  for (const l of left) if (!hints.has(l.path)) hints.set(l.path, l.hint);
  for (const [path, whys] of groupLeftOut(left))
    out.push(`${path} wasn't merged (${whys.slice(0, 3).join("; ")}${whys.length > 3 ? `; ${whys.length - 3} more` : ""}): ${hints.get(path) ?? "move it out of the folder yourself if you don't need it"}`);
  return out;
}

export function applyRemoveOld(o: Options, plan: RemovePlan, deps: Deps): { backup: string } {
  const now = deps.now();
  const backup = plan.backup;
  const sources: Record<string, string> = { config: o.from };
  if (real(o.fromData) !== real(o.from) && isDir(o.fromData)) sources.data = o.fromData;
  makeBackup(backup, sources, now);
  deps.log(`Backup of the old runner's folders: ${backup} (verified)`);
  // The backup may have taken a while: a runner started on these folders meanwhile stops it.
  const restore = restoreCommands(backup, Object.entries(sources).map(([name, dir]) => [name, resolve(dir)]), null);
  const started = runningRefusals(o, deps, true);
  if (started.length) throw new MergeFailed(started.join("; "), backup, []);
  try {
    for (const p of plan.remove) rmSync(p, { recursive: true, force: true });
  } catch (e) {
    throw new MergeFailed(why(e), backup, restore);
  }
  for (const d of plan.thenEmpty)
    try {
      if (!readdirSync(d).length) rmdirSync(d);
    } catch {}
  return { backup };
}

// ---------------------------------------------------------------------------------------------------
// The command

const USAGE = "usage: merge-runner-state.ts [--from DIR] [--from-data DIR] [--into DIR] [--into-data DIR] [--credentials] [--backup-dir DIR] [--dry-run | --apply] [--remove-old]";

/** KEY=VALUE lines of a systemd EnvironmentFile (comments, `export`, quotes). Empty when it isn't there. */
export function readEnvFile(path: string): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(raw);
    if (!m || /^\s*[#;]/.test(raw)) continue;
    let v = m[2]!;
    if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.at(-1) === v[0]) v = v.slice(1, -1);
    out[m[1]!] = v;
  }
  return out;
}

export function parseArgs(argv: string[], home = homedir()): Options | { error: string } {
  const o: Options = { from: join(home, ".tether", "config"), fromData: join(home, ".tether", "data"), into: join(home, ".config", "tether"), intoData: "", apply: false, credentials: false, removeOld: false, home };
  let dry = false;
  const given = new Set<string>();
  const tilde = (v: string) => (v === "~" ? home : v.startsWith("~/") ? join(home, v.slice(2)) : resolve(v));
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a folder`);
      return tilde(v);
    };
    given.add(a);
    try {
      if (a === "--from") o.from = value();
      else if (a === "--from-data") o.fromData = value();
      else if (a === "--into") o.into = value();
      else if (a === "--into-data") o.intoData = value();
      else if (a === "--backup-dir") o.backupDir = value();
      else if (a === "--apply") o.apply = true;
      else if (a === "--dry-run") dry = true;
      else if (a === "--credentials") o.credentials = true;
      else if (a === "--remove-old") o.removeOld = true;
      else return { error: `unknown option ${a}\n${USAGE}` };
    } catch (e) {
      return { error: `${(e as Error).message}\n${USAGE}` };
    }
  }
  if (dry && o.apply) return { error: "--dry-run and --apply: pick one" };
  // The joined runner's folders, when not given: as its unit's runner.env sets them.
  const notes: string[] = [];
  const unitEnv = join(home, ".config", "tether", "runner.env");
  const absolute = (file: string, key: string, v: string, flag: string) => (isAbsolute(v) ? resolve(v) : { error: `${key} in ${file} isn't an absolute path (${v}): give ${flag}` });
  if (!given.has("--into")) {
    const v = readEnvFile(unitEnv).TETHER_CONFIG_DIR;
    if (v) {
      const dir = absolute(unitEnv, "TETHER_CONFIG_DIR", v, "--into");
      if (typeof dir !== "string") return dir;
      o.into = dir;
      notes.push(`--into ${dir}: TETHER_CONFIG_DIR in ${unitEnv}`);
    }
  }
  if (!given.has("--into-data")) {
    // The runner.env of the runner whose config folder is --into: one in that folder, or the unit's when it names it.
    const own = join(o.into, "runner.env");
    for (const f of [...new Set([own, unitEnv])]) {
      const env = readEnvFile(f);
      if (!Object.keys(env).length) continue;
      const cfg = env.TETHER_CONFIG_DIR && isAbsolute(env.TETHER_CONFIG_DIR) ? env.TETHER_CONFIG_DIR : join(home, ".config", "tether");
      if (f !== own && canonical(cfg) !== canonical(o.into)) continue;
      if (env.TETHER_DATA_DIR) {
        const dir = absolute(f, "TETHER_DATA_DIR", env.TETHER_DATA_DIR, "--into-data");
        if (typeof dir !== "string") return dir;
        o.intoData = dir;
        notes.push(`--into-data ${dir}: TETHER_DATA_DIR in ${f}`);
      }
      break;
    }
  }
  o.intoData ||= o.into;
  if (notes.length) o.defaultsFrom = notes;
  return o;
}

export function main(argv: string[], deps: Deps = realDeps, home = homedir()): number {
  const o = parseArgs(argv, home);
  if ("error" in o) {
    deps.log(o.error);
    return 2;
  }
  const mode = o.apply ? "" : " (dry run: nothing is changed)";
  try {
    if (o.removeOld) {
      for (const l of o.defaultsFrom ?? []) deps.log(l);
      const plan = planRemoveOld(o, deps);
      if (plan.refusals.length) {
        deps.log(`Refused; nothing was removed:\n${plan.refusals.map((r) => `  - ${r}`).join("\n")}`);
        return 1;
      }
      deps.log(`${plan.lines.join("\n")}${mode}`);
      if (!o.apply) {
        deps.log("\nDry run: nothing was removed. Run again with --remove-old --apply to do it.");
        return 0;
      }
      const { backup } = applyRemoveOld(o, plan, deps);
      const stays = plan.lines.filter((l) => l.startsWith("  keep ")).length;
      deps.log(`\nRemoved${stays ? " (what is kept above stays where it is)" : ""}. The backup ${backup} has everything that was there.`);
      return 0;
    }
    const plan = planMerge(o, deps);
    if (plan.refusals.length) {
      deps.log(`Refused; nothing was changed:\n${plan.refusals.map((r) => `  - ${r}`).join("\n")}`);
      return 1;
    }
    deps.log(`Merging the old desktop runner's state${mode}\n\n${plan.lines.join("\n")}`);
    if (!o.apply) {
      deps.log("\nDry run: nothing was changed. Run again with --apply to do it (the joined runner's folder is backed up first).");
      return 0;
    }
    const { backup, restore } = applyMerge(o, plan, deps);
    deps.log(`\nMerged (${plan.writes.length} change${plan.writes.length === 1 ? "" : "s"}). The old runner's folders are unchanged; the joined runner's were backed up to ${backup}. Start the joined runner again, however it runs (README "Moving a host to one runner").`);
    deps.log(
      `\nOnly if this merge went wrong, and before you use the joined runner, put the backup back, with the runner stopped. That reverts its folders to just before this merge: whatever the runner saved since (sessions' settings, queues, API costs, keys entered, refreshed Claude sign-ins) is lost.\n${chained(restore).map((l) => `  ${l}`).join("\n")}`,
    );
    return 0;
  } catch (e) {
    deps.log(`Failed: ${(e as Error).message}`);
    if (e instanceof MergeFailed) {
      deps.log(`\nThe backup ${e.backup} has the folders as they were before this run (verified).`);
      if (e.restore.length) deps.log(`To put it back:\n${chained(e.restore).map((l) => `  ${l}`).join("\n")}`);
      else deps.log("Nothing was changed after it was made.");
    }
    return 1;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
