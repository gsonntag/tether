// The sidebar's lists, derived from every runner's summaries.

import type { SummaryState } from "../../shared/summary";
import type { ProjectInfo, RunStatus, SessionSummary } from "../../shared/transcript";

export { activeRunnerFilter, aggregateProjects, filterRowsByRunner } from "./runnerFilter";

export interface Row extends SessionSummary {
  runnerId: string;
  /** under the open session: one its agent started (tether_start, SPEC §6a), not a subagent (subagents.ts) */
  spawned?: boolean;
}

/** Background subagents still running: the session is working, whatever its main agent does. */
export const shownStatus = <S extends { status: RunStatus; backgroundSubagents?: number }>(s: S): RunStatus => (s.backgroundSubagents && s.status === "idle" ? "running" : s.status);

/**
 * An older runner's Home agent folder (RunnerInfo.homeFolder): its live chats stay out of the lists,
 * as they did. Remove once no runner sends it (the Home agent is gone).
 */
const homeFolders = new Map<string, string>();
export function setHomeFolders(runners: { id: string; homeFolder?: string }[]) {
  homeFolders.clear();
  for (const r of runners) if (r.homeFolder) homeFolders.set(r.id, r.homeFolder);
}
export const isHomeChat = (runnerId: string, projectPath: string) => homeFolders.get(runnerId) === projectPath;

const rows = (summaries: Record<string, SummaryState>, runnerId?: string): Row[] =>
  Object.entries(summaries)
    .filter(([id]) => !runnerId || id === runnerId)
    .flatMap(([rId, s]) =>
      Object.values(s.sessions)
        .filter((x) => !isHomeChat(rId, x.projectPath))
        .map((x) => ({ ...x, status: shownStatus(x), runnerId: rId })),
    );

/** A row the lists show: not a subagent (under its parent) nor a side chat (under its session, SPEC §16a). */
export const listed = (r: Pick<SessionSummary, "parentSessionId" | "sideOf">) => !r.parentSessionId && !r.sideOf;

const newestFirst = (a: Row, b: Row) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);

/** Recent sessions across runners and projects, newest first; subagents are left out (they sit under their parent). */
export function recentSessions(summaries: Record<string, SummaryState>, query = "", runnerId?: string): Row[] {
  const q = query.trim().toLowerCase();
  return rows(summaries, runnerId)
    .filter((r) => listed(r) && (!r.archived || !!q) && (!q || r.title.toLowerCase().includes(q)))
    .sort(newestFirst);
}

/**
 * The Sidebar's Pinned group and the rest (Recent): pinned main sessions in the order they were
 * pinned, across runners. An archived one is never pinned (archiving unpins).
 */
export function splitPinned(list: Row[]): { pinned: Row[]; rest: Row[] } {
  // Each runner stamps its own pins: across runners the order is as good as their clocks.
  const isPinned = (r: Row) => !!r.pinned && !r.archived && listed(r);
  const pinned = list.filter(isPinned).sort((a, b) => a.pinned! - b.pinned! || a.runnerId.localeCompare(b.runnerId) || a.id.localeCompare(b.id));
  return { pinned, rest: list.filter((r) => !isPinned(r)) };
}

export interface ProjectGroup {
  /** the folder (one group per path, across runners) */
  path: string;
  /** its short name: the folder's, with as many parent folders as it takes to tell it from the others */
  label: string;
  rows: Row[];
}

const trimmed = (path: string) => path.replace(/(.)\/+$/, "$1");

/** The project a session is listed under: its folder, or for one in a worktree (SPEC §4) the repo's main checkout. */
export const projectOf = (r: Pick<SessionSummary, "projectPath" | "worktreeOf">) => trimmed(r.worktreeOf ?? r.projectPath);

/** Whether the session belongs in the project list of `folder`: its own, or the main checkout of its worktree. */
export const inProject = (r: Pick<SessionSummary, "projectPath" | "worktreeOf">, folder: string) => trimmed(r.projectPath) === trimmed(folder) || projectOf(r) === trimmed(folder);

/**
 * The Projects list with each worktree folder a session is known to be in (its worktreeOf) folded
 * into its main checkout's entry, so a worktree isn't a project of its own.
 */
export function foldWorktrees<P extends ProjectInfo & { runnerIds: string[] }>(projects: P[], rows: Pick<SessionSummary, "projectPath" | "worktreeOf">[]): P[] {
  const mainOf = new Map(rows.filter((r) => r.worktreeOf).map((r) => [trimmed(r.projectPath), trimmed(r.worktreeOf!)]));
  if (!mainOf.size) return projects;
  const by = new Map<string, P>();
  for (const p of projects) {
    const path = mainOf.get(trimmed(p.path)) ?? trimmed(p.path);
    const had = by.get(path);
    const own = path === trimmed(p.path);
    by.set(
      path,
      !had
        ? own ? p : { ...p, path, name: folderName(path) }
        : { ...had, ...(own ? { name: p.name } : {}), sessions: had.sessions + p.sessions, updatedAt: Math.max(had.updatedAt, p.updatedAt), harnesses: [...new Set([...had.harnesses, ...p.harnesses])], runnerIds: [...new Set([...had.runnerIds, ...p.runnerIds])] },
    );
  }
  return [...by.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Recent, by project: one group per folder (a worktree session's under its main checkout), in the order of each group's newest session (`list`
 * comes newest first, so a page of it groups the same way), sessions newest first within.
 */
export function groupByProject(list: Row[]): ProjectGroup[] {
  const by = new Map<string, Row[]>();
  for (const r of [...list].sort(newestFirst)) {
    const key = projectOf(r);
    const g = by.get(key);
    if (g) g.push(r);
    else by.set(key, [r]);
  }
  const labels = shortLabels([...by.keys()]);
  return [...by].map(([path, rows]) => ({ path, label: labels.get(path)!, rows }));
}

/** Each folder's short name: its last part, with as many parents as it takes to tell it from the others. */
export function shortLabels(paths: string[]): Map<string, string> {
  const groups = paths.map((path) => ({ path, parts: path.split("/").filter(Boolean), depth: 1, label: "" }));
  const tail = (g: (typeof groups)[number]) => g.parts.slice(-g.depth).join("/") || g.path;
  // Same-named folders take one more parent each round, until every label differs (or a path runs out).
  for (;;) {
    for (const g of groups) g.label = tail(g);
    const count = new Map<string, number>();
    for (const g of groups) count.set(g.label, (count.get(g.label) ?? 0) + 1);
    const clash = groups.filter((g) => count.get(g.label)! > 1 && g.depth < g.parts.length);
    if (!clash.length) break;
    for (const g of clash) g.depth++;
  }
  return new Map(groups.map((g) => [g.path, g.label]));
}

/** How the sidebar's tree orders its folders: by their newest session, or by name. */
export type TreeSort = "recent" | "name";

export interface FolderNode {
  /** the project's folder (a worktree session's: its main checkout) */
  path: string;
  label: string;
  /** its sessions the lists know, newest first */
  rows: Row[];
  /** every session the runner has there (listProjects), when it says */
  sessions?: number;
  /** its newest activity, its subfolders' included */
  updatedAt: number;
  /** listed folders inside it (their labels: the path from this one), when there are any */
  children?: FolderNode[];
  /** the runner's home folder: sessions started with No folder (labelled so) */
  noFolder?: boolean;
}

/** What the lists call the runner's home folder (RunnerInfo.userHome): sessions started with No folder. */
export const NO_FOLDER_LABEL = "No folder";

/** A home folder (or the root): other folders inside it stay folders of their own, never its subfolders. */
const homeLike = (path: string) => /^(\/|~|\/root|\/(Users|home)\/[^/]+|\/var\/home\/[^/]+)$/.test(path);

/**
 * Folders inside another listed folder (path containment, not a name prefix: /p/web-old isn't in
 * /p/web) go under the nearest one, labelled by the path from it. A home folder holds none.
 */
function nestFolders(flat: Omit<FolderNode, "label">[], home?: string): { node: FolderNode; top: boolean }[] {
  const nodes = new Map(flat.map((f) => [f.path, { ...f, label: "" } as FolderNode]));
  const parents = [...nodes.keys()].filter((p) => !homeLike(p) && p !== home).sort((a, b) => b.length - a.length);
  const out: { node: FolderNode; top: boolean }[] = [];
  for (const node of nodes.values()) {
    const parent = parents.find((p) => p !== node.path && node.path.startsWith(`${p}/`));
    if (parent) {
      const up = nodes.get(parent)!;
      (up.children ??= []).push(node);
      node.label = node.path.slice(parent.length + 1);
    }
    out.push({ node, top: !parent });
  }
  // Each folder is as recent as the newest thing in it.
  const latest = (n: FolderNode): number => (n.updatedAt = Math.max(n.updatedAt, ...(n.children ?? []).map(latest)));
  for (const { node, top } of out) if (top) latest(node);
  return out;
}

/** The folders from the tree's top down to `path` (its own last): the ones to open to show it. */
export function folderChain(tree: FolderNode[], path: string): string[] {
  for (const f of tree) {
    if (f.path === path) return [f.path];
    const sub = f.children ? folderChain(f.children, path) : [];
    if (sub.length) return [f.path, ...sub];
  }
  return [];
}

/**
 * The sidebar's tree under one runner: a folder per project, from the sessions the lists know and
 * the runner's projects (which may have none of those), each folder's sessions newest first.
 * `sort`: folders by their newest activity, or by name. `home`: the runner's home folder (RunnerInfo.userHome),
 * shown as No folder and holding no other folder.
 */
export function folderTree(list: Row[], projects: Pick<ProjectInfo, "path" | "sessions" | "updatedAt">[], sort: TreeSort, home?: string): FolderNode[] {
  home = home ? trimmed(home) : undefined;
  const by = new Map<string, FolderNode>();
  for (const r of [...list].sort(newestFirst)) {
    const key = projectOf(r);
    const f = by.get(key);
    if (f) {
      f.rows.push(r);
      f.updatedAt = Math.max(f.updatedAt, r.updatedAt);
    } else by.set(key, { path: key, label: "", rows: [r], updatedAt: r.updatedAt });
  }
  for (const p of projects) {
    const key = trimmed(p.path);
    const f = by.get(key);
    if (f) f.sessions = Math.max(f.sessions ?? 0, p.sessions);
    else by.set(key, { path: key, label: "", rows: [], sessions: p.sessions, updatedAt: p.updatedAt });
  }
  const nested = nestFolders([...by.values()], home);
  const top = nested.filter((n) => n.top).map((n) => n.node);
  const labels = shortLabels(top.filter((f) => f.path !== home).map((f) => f.path));
  for (const f of top) {
    if (f.path === home) Object.assign(f, { label: NO_FOLDER_LABEL, noFolder: true });
    else f.label = labels.get(f.path)!;
  }
  const order = sort === "name" ? (a: FolderNode, b: FolderNode) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }) || a.path.localeCompare(b.path) : (a: FolderNode, b: FolderNode) => b.updatedAt - a.updatedAt || a.path.localeCompare(b.path);
  for (const { node } of nested) node.children?.sort(order);
  return top.sort(order);
}

/** A folder's sessions and its subfolders', for what a closed folder shows (needs you, working). */
export const folderRows = (f: FolderNode): Row[] => [...f.rows, ...(f.children ?? []).flatMap(folderRows)];

/**
 * Whether a tree node (a folder, a runner) is open: as the person last left it on this device, else
 * open. A folder with no sessions the lists know never opens (a click shows its whole list).
 */
export const nodeOpen = (stored: boolean | undefined, empty = false) => !empty && (stored ?? true);

/**
 * The tree's stored state once a session is opened: the nodes on its way (its runner, its folder)
 * open again if they were closed, so the open session shows. Only on opening: closing a folder that
 * holds the open session afterwards sticks. Undefined: nothing to change.
 */
export function revealIn(stored: Record<string, boolean>, keys: string[]): Record<string, boolean> | undefined {
  const closed = keys.filter((k) => stored[k] === false);
  if (!closed.length) return undefined;
  const next = { ...stored };
  for (const k of closed) next[k] = true;
  return next;
}

/** Archived main sessions the lists still carry (they work, need you, or are open somewhere), newest first. */
export function archivedSessions(summaries: Record<string, SummaryState>, runnerId?: string): Row[] {
  return rows(summaries, runnerId)
    .filter((r) => listed(r) && !!r.archived)
    .sort(newestFirst);
}

/** Recent's groups, or none where the list stays flat: search results and a project's list. */
export const recentGroups = (list: Row[], o: { query?: string; filter?: string }): ProjectGroup[] | undefined => (o.query?.trim() || o.filter ? undefined : groupByProject(list));

/**
 * The session menu's pin item: "Pin" or "Unpin", or none where pinning isn't offered (a runner from
 * before pinSession, an archived session, a subagent, a side chat).
 */
export function pinMenuLabel(s: SessionSummary, canPin: boolean): "Pin" | "Unpin" | undefined {
  if (!canPin || !listed(s)) return undefined;
  return s.pinned ? "Unpin" : "Pin";
}

/** A session's subagents that the summaries know (live ones, mostly), newest first. */
export function childrenOf(summaries: Record<string, SummaryState>, runnerId: string, sessionId: string): Row[] {
  return rows(summaries)
    .filter((r) => r.runnerId === runnerId && r.parentSessionId === sessionId)
    .sort(newestFirst);
}

/**
 * Main sessions on a runner waiting for a person: open requests (a subagent's count in its
 * parent's), or a TUI in terminal mode asking (SPEC §8). Oldest waiting first.
 */
export function waitingOn(summaries: Record<string, SummaryState>, runnerId: string): Row[] {
  return rows(summaries)
    .filter((r) => r.runnerId === runnerId && listed(r) && ((r.requests ?? 0) > 0 || (r.mode === "terminal" && r.status === "waiting")))
    .sort((a, b) => a.updatedAt - b.updatedAt);
}

/** A session's side chats that the summaries know (SPEC §16a), newest first. */
export function sideChatsOf(summaries: Record<string, SummaryState>, runnerId: string, sessionId: string): Row[] {
  return rows(summaries)
    .filter((r) => r.runnerId === runnerId && r.sideOf === sessionId)
    .sort(newestFirst);
}

/** Merges two lists by session (the later one wins), newest first. */
export function mergeRows(a: Row[], b: Row[]): Row[] {
  const by = new Map<string, Row>();
  for (const r of [...a, ...b]) by.set(`${r.runnerId}\u0000${r.id}`, r);
  return [...by.values()].sort(newestFirst);
}

/** The last part of a path: "/home/me/web" -> "web". */
export const folderName = (path: string) => path.replace(/\/+$/, "").split("/").pop() || path;

export type InboxKind = "needs" | "failed" | "finished" | "working" | "watching" | "scheduled";
export interface InboxRow extends Row {
  inbox: InboxKind;
}

/** Why a session is on Home's inbox, if it is: the one rule Home and a closed runner (foldedRows) share. */
export const inboxKind = (r: Row): InboxKind | undefined =>
  (r.requests ?? 0) > 0 || r.status === "waiting" || (r.queuePaused && r.status === "idle") ? "needs" : r.unread === "failed" ? "failed" : r.unread === "finished" && !r.backgroundSubagents && !r.watching ? "finished" : r.status === "running" ? "working" : r.watching && !r.archived ? "watching" : r.scheduledAt !== undefined && !r.archived ? "scheduled" : undefined;

/** What a closed runner still lists: Home's inbox kinds that want a look (`watching` and `scheduled` wait quietly). */
const FOLDED: ReadonlySet<InboxKind> = new Set(["needs", "failed", "finished", "working"]);

/**
 * The sessions a closed runner group still shows under its header (SPEC §10), in the order given:
 * those that need the person, are working, or finished (or failed) unread. Read and idle: gone.
 */
export const foldedRows = (list: Row[]): Row[] =>
  list.filter((r) => {
    const k = !r.missing && inboxKind(r);
    return !!k && FOLDED.has(k);
  });

/** Sessions in the sidebar's Recent section: the newest few of a list (newest first, pinned and archived already out). */
export const RECENT_ROWS = 5;
export const recentRows = (list: Row[], n = RECENT_ROWS): Row[] => list.filter((r) => !r.archived && !r.pinned).slice(0, n);

/**
 * Home's inbox (SPEC §10), across runners: what needs you (open requests, a TUI asking), then
 * failed and finished turns nobody has looked at, then what is working, then sessions with a
 * message scheduled (SPEC §9; never needing you for that). Main sessions only (a subagent's
 * request counts in its parent's).
 */
export function inbox(summaries: Record<string, SummaryState>): InboxRow[] {
  const out: InboxRow[] = [];
  for (const r of rows(summaries)) {
    // A pinned session its runner can't find is only a saved row: never on Home.
    if (!listed(r) || r.missing) continue;
    const kind = inboxKind(r);
    if (kind) out.push({ ...r, inbox: kind });
  }
  const rank: Record<InboxKind, number> = { needs: 0, failed: 1, finished: 2, working: 3, watching: 4, scheduled: 5 };
  // Waiting longest first; scheduled soonest first; the rest newest first.
  return out.sort((a, b) => rank[a.inbox] - rank[b.inbox] || (a.inbox === "needs" ? a.updatedAt - b.updatedAt : a.inbox === "scheduled" ? a.scheduledAt! - b.scheduledAt! : b.updatedAt - a.updatedAt) || a.id.localeCompare(b.id));
}
