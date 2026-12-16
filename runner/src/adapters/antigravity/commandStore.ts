// Antigravity's commands for a folder with no live session (SPEC §9 Commands: a stored session, a
// draft's listFolderCommands). agy only says what it has over ACP to an open conversation, and
// opening one for a folder makes a saved conversation, so Tether keeps what its sessions last listed
// instead: per folder, and the latest from any, in antigravity-commands.json across restarts.

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_DIR } from "../../config";

export type AgyCommand = { name: string; description?: string };

interface Kept {
  /** the latest list, from whichever folder */
  last?: AgyCommand[];
  /** each folder's latest, with when it was seen */
  folders?: Record<string, { at: number; list: AgyCommand[] }>;
}

/** At most this many folders are kept (the oldest go). */
const FOLDERS_MAX = 50;

let file: string | undefined = process.env.NODE_ENV === "test" ? undefined : join(CONFIG_DIR, "antigravity-commands.json");
let kept: Kept | undefined;

/** Tests: where it's kept (undefined: memory only), starting empty. */
export function commandsIn(path: string | undefined) {
  file = path;
  kept = undefined;
}

function load(): Kept {
  if (kept) return kept;
  kept = {};
  if (file) {
    try {
      const k = JSON.parse(readFileSync(file, "utf8"));
      if (k && typeof k === "object") kept = { ...(Array.isArray(k.last) ? { last: k.last } : {}), ...(k.folders && typeof k.folders === "object" ? { folders: k.folders } : {}) };
    } catch {}
  }
  return kept!;
}

function save() {
  if (!file || !kept) return;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(kept), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch {}
}

const same = (a: AgyCommand[] | undefined, b: AgyCommand[]) => !!a && JSON.stringify(a) === JSON.stringify(b);

/** What a session listed (`projectPath`: its folder; none: a reader's, from no folder in particular). */
export function keepCommands(list: AgyCommand[], projectPath?: string) {
  const k = load();
  const clean = list.filter((c) => typeof c?.name === "string" && c.name).map((c) => ({ name: c.name, ...(typeof c.description === "string" ? { description: c.description } : {}) }));
  const had = projectPath ? k.folders?.[projectPath] : undefined;
  if (same(k.last, clean) && (!projectPath || same(had?.list, clean))) return;
  k.last = clean;
  if (projectPath) {
    const folders = { ...k.folders, [projectPath]: { at: Date.now(), list: clean } };
    const names = Object.keys(folders).sort((a, b) => folders[b]!.at - folders[a]!.at);
    for (const n of names.slice(FOLDERS_MAX)) delete folders[n];
    k.folders = folders;
  }
  save();
}

/** The list for a folder: what a session there last listed, else the latest from any. */
export function keptCommands(projectPath: string): AgyCommand[] {
  const k = load();
  return k.folders?.[projectPath]?.list ?? k.last ?? [];
}
