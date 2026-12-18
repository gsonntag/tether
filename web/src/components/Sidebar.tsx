import { openSearch } from "./SearchPanel";
import { Fragment, useEffect, useMemo, useState } from "react";
import { ContextMenu } from "@astryxdesign/core/ContextMenu";
import { DropdownMenu, DropdownMenuDivider, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { Icon } from "@astryxdesign/core/Icon";
import { useAppShellMobile } from "@astryxdesign/core/AppShell";
import { BarsArrowDownIcon, CheckIcon, ChevronRightIcon, Cog6ToothIcon, FolderIcon, HomeIcon, MagnifyingGlassIcon, PlusIcon, ServerIcon, UserCircleIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { rpc } from "../connection";
import { navigate, useRoute } from "../route";
import { archivedSessions, folderChain, folderRows, folderTree, foldedRows, nodeOpen, projectOf, recentRows, revealIn, foldWorktrees, folderName, inProject, isHomeChat, listed, mergeRows, recentSessions, splitPinned, waitingOn, type FolderNode, type Row, type TreeSort } from "../sessionList";
import { activeRunnerFilter, aggregateProjects } from "../runnerFilter";
import { avatarSrc } from "../avatar";
import { canPin } from "../runners";
import { defaultSettingsPage, isSettingsPage } from "../settings";
import { newSessionDraft, setRunnerFilter, useStore } from "../store";
import { runnerStatus } from "./RunnerStatus";
import { SessionRow, StatusDot } from "./SessionRow";
import { useChildren } from "./useChildren";
import { SubagentsPopover } from "./SubagentChips";
import { childrenOpen, childrenToggle, fewChildren, loadChildrenOpen, moreLabel, saveChildrenOpen } from "../subagents";
import { useNow } from "./useNow";
import { SidebarHandle } from "./WidthHandle";
import { HideSidebarButton } from "./SidebarToggle";
import { HOST_STATE_LABEL, hostConnection, hostDot, hostOfRunner, hostsBridge, hostWait, useHosts, type HostView } from "../desktop";
import { HostWaitLine } from "./HostWait";

/** Subagent rows shown under a session before "N more". */
const CHILD_ROWS = 5;
/** Sessions a folder shows before "All N sessions". */
const FOLDER_ROWS = 8;
const PAGE = 40;

// ---------- the tree's state, kept per device ----------

const TREE_KEY = "tether.sidebar.tree";
const SORT_KEY = "tether.sidebar.sort";
const ARCHIVED_KEY = "tether.sidebar.archived";
const RECENT_KEY = "tether.sidebar.recent";
const readJson = <T,>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
};
const writeJson = (key: string, v: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {}
};
const loadSort = (): TreeSort => (readJson<string>(SORT_KEY, "recent") === "name" ? "name" : "recent");

/** ⌘N (Ctrl+N elsewhere) opens New session where the browser lets a page have it (the desktop app). */
const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
/**
 * Browsers keep ⌘N/Ctrl+N for a new window, so the hint shows only in the desktop app (Electron),
 * which hands the key to the page. The key is listened for everywhere.
 */
const keyReaches = typeof navigator !== "undefined" && (/\bElectron\//.test(navigator.userAgent) || !!(globalThis as { tetherDesktop?: unknown }).tetherDesktop);

/**
 * `drawer`: the phone's drawer (App.tsx mobileNav content). On a phone the shell's top bar would
 * hold the nav too: there it's nothing, and each page's header has the button that opens the drawer.
 */
export function Sidebar({ drawer }: { drawer?: boolean }) {
  const mobile = useAppShellMobile();
  if (mobile.isMobile !== !!drawer) return null;
  return <SidebarBody drawer={drawer} />;
}

function SidebarBody({ drawer }: { drawer?: boolean }) {
  const runners = useStore((s) => s.runners);
  const user = useStore((s) => s.user);
  const summaries = useStore((s) => s.summaries);
  const projectsBy = useStore((s) => s.projects);
  const filter = useStore((s) => s.projectFilter);
  const runnerFilter = useStore((s) => s.runnerFilter);
  const linkOpen = useStore((s) => s.link === "open");
  const local = useStore((s) => s.local);
  // The desktop app's SSH hosts (desktop.ts); none in a browser.
  const desktopHosts = !!hostsBridge();
  const hosts = useHosts((s) => s.hosts);
  const route = useRoute();
  const now = useNow();
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(PAGE);
  const [sort, setSortState] = useState<TreeSort>(loadSort);
  const setSort = (s: TreeSort) => (setSortState(s), writeJson(SORT_KEY, s));
  /** folders and runners opened or closed here, by key; unset: the default (open when it has sessions) */
  const [open, setOpenState] = useState<Record<string, boolean>>(() => readJson(TREE_KEY, {}));
  const setOpen = (key: string, on: boolean) =>
    setOpenState((o) => {
      const next = { ...o, [key]: on };
      writeJson(TREE_KEY, next);
      return next;
    });
  const [archivedOpen, setArchivedOpenState] = useState<boolean>(() => readJson(ARCHIVED_KEY, false));
  const setArchivedOpen = (on: boolean) => (setArchivedOpenState(on), writeJson(ARCHIVED_KEY, on));
  const [recentOpen, setRecentOpenState] = useState<boolean>(() => readJson(RECENT_KEY, true));
  const setRecentOpen = (on: boolean) => (setRecentOpenState(on), writeJson(RECENT_KEY, on));
  const close = () => useStore.setState({ sidebarOpen: false });
  const hidden = useStore((s) => s.sidebarHidden);
  const online = runners.filter((r) => r.online);
  const onlineKey = online.map((r) => r.id).join(",");
  const activeRunner = activeRunnerFilter(runnerFilter, online);
  const runnerName = (id: string) => runners.find((r) => r.id === id)?.name ?? id;
  // A draft at once (DraftSession.tsx): where the page is, else where the last one started.
  const newSession = () => {
    if (online.length) newSessionDraft();
  };

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "n" || e.shiftKey || e.altKey || !(isMac ? e.metaKey : e.ctrlKey)) return;
      e.preventDefault();
      newSession();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  });

  // Older sessions the summary list doesn't carry: the runner searches all titles, or a whole folder.
  const [extra, setExtra] = useState<{ for: string; rows: Row[] }>({ for: "", rows: [] });
  const q = query.trim();
  const targetRunners = activeRunner ? online.filter((r) => r.id === activeRunner) : online;
  const extraKey = `${activeRunner ?? ""}\u0000${filter ?? ""}\u0000${q}`;
  useEffect(() => {
    if (!linkOpen || (!filter && !q)) return;
    let gone = false;
    const t = setTimeout(async () => {
      const lists = await Promise.all(
        targetRunners.map((r) =>
          rpc(r.id, "listSessions", filter ? { projectPath: filter, ...(q ? { query: q } : {}) } : { query: q })
            .then((x) => x.sessions.map((s) => ({ ...s, runnerId: r.id })))
            .catch(() => [] as Row[]),
        ),
      );
      if (!gone) setExtra({ for: extraKey, rows: lists.flat() });
    }, q ? 250 : 0);
    return () => {
      gone = true;
      clearTimeout(t);
    };
  }, [extraKey, linkOpen, onlineKey]);
  // An archive change made here: the cached copy takes it, so the row leaves (or comes back) at once.
  const archiveEdit = useStore((s) => s.archiveEdit);
  useEffect(() => {
    if (!archiveEdit) return;
    const { runnerId, sessionId, archived } = archiveEdit;
    setExtra((e) => ({ ...e, rows: e.rows.map((r) => (r.runnerId === runnerId && r.id === sessionId ? { ...r, archived: archived || undefined } : r)) }));
  }, [archiveEdit]);

  const rows = useMemo(() => {
    let list = recentSessions(summaries, q, activeRunner);
    if (filter) list = list.filter((r) => inProject(r, filter));
    if (extra.for === extraKey) {
      const extraFiltered = extra.rows.filter((r) => (!activeRunner || r.runnerId === activeRunner) && listed(r) && (!r.archived || !!q) && !isHomeChat(r.runnerId, r.projectPath));
      list = mergeRows(extraFiltered, list);
    }
    return list;
  }, [summaries, q, filter, extra, extraKey, activeRunner]);
  // Pinned sessions sit above the tree; a search or a folder lists everything as one list.
  const { pinned, rest } = useMemo(() => (q || filter ? { pinned: [], rest: rows } : splitPinned(rows)), [rows, q, filter]);
  const archived = useMemo(() => (q || filter ? [] : archivedSessions(summaries, activeRunner)), [summaries, q, filter, activeRunner]);
  // Recent: the newest few across runners, above the tree (they're in the tree too).
  const recent = useMemo(() => (q || filter ? [] : recentRows(rest)), [rest, q, filter]);

  // The tree: a runner level only when there's more than one runner to tell apart.
  const treeRunners = useMemo(() => {
    const ids = new Set<string>([...online.map((r) => r.id), ...rest.map((r) => r.runnerId)]);
    return runners.filter((r) => ids.has(r.id) && (!activeRunner || r.id === activeRunner));
  }, [runners, onlineKey, rest, activeRunner]);
  // SSH hosts whose runner isn't at the server (setting up, disconnected): rows of their own.
  const hostOnly = useMemo(() => hosts.filter((h) => !h.runnerId || !treeRunners.some((r) => r.id === h.runnerId)), [hosts, treeRunners]);
  const showRunners = treeRunners.length + (activeRunner ? 0 : hostOnly.length) > 1;
  const tree = useMemo(() => {
    const rowsBy = new Map<string, Row[]>();
    for (const r of rest) rowsBy.set(r.runnerId, [...(rowsBy.get(r.runnerId) ?? []), r]);
    const all = Object.values(summaries).flatMap((x) => Object.values(x.sessions));
    return treeRunners.map((r) => ({
      runner: r,
      // Closed, a runner still lists what's working, needs the person, or finished unread.
      folded: foldedRows(rowsBy.get(r.id) ?? []),
      // A worktree folder a session is in shows under its main checkout, as the lists group it.
      folders: folderTree(rowsBy.get(r.id) ?? [], foldWorktrees(aggregateProjects(projectsBy, r.id), all).slice(0, 30), sort, r.userHome),
    }));
  }, [rest, treeRunners, projectsBy, summaries, sort]);

  const selected = route.page === "session" ? route : undefined;
  /** the folders on the way to the open session's, its own last (nested folders: their parents first) */
  const chainOf = (runnerId: string, path: string) => {
    const chain = folderChain(tree.find((t) => t.runner.id === runnerId)?.folders ?? [], path);
    return (chain.length ? chain : [path]).map((p) => `${runnerId}\u0000${p}`);
  };
  // Opening a session opens the folder (and runner) it's in, once: closing them afterwards sticks.
  const openKey = selected ? `${selected.runnerId}\u0000${selected.sessionId}` : "";
  const openRow = selected ? rest.find((r) => r.runnerId === selected.runnerId && (r.id === selected.sessionId || summaries[r.runnerId]?.sessions[selected.sessionId]?.parentSessionId === r.id)) : undefined;
  useEffect(() => {
    if (!openRow) return;
    setOpenState((o) => {
      const next = revealIn(o, [...chainOf(openRow.runnerId, projectOf(openRow)), `runner:${openRow.runnerId}`]);
      if (!next) return o;
      writeJson(TREE_KEY, next);
      return next;
    });
  }, [openKey, !!openRow]);
  // An open subagent shows under its parent, so the parent's row is the one expanded.
  const selParent = useStore((s) => (selected ? (s.summaries[selected.runnerId]?.sessions[selected.sessionId]?.parentSessionId ?? s.views[`${selected.runnerId}\u0000${selected.sessionId}`]?.session?.parentSessionId) : undefined));
  const expanded = selected && { runnerId: selected.runnerId, sessionId: selParent ?? selected.sessionId };
  const children = useChildren(expanded?.runnerId, expanded?.sessionId);
  const listedRows = q || filter ? rest.slice(0, shown) : rest;
  const selectedRow = expanded && [...pinned, ...listedRows, ...(archivedOpen ? archived : [])].find((r) => r.runnerId === expanded.runnerId && r.id === expanded.sessionId);
  const childRow = (c: Row) => <SessionRow key={c.id} row={c} now={now} selected={!!selected && c.id === selected.sessionId} child />;
  // Subagents (and sessions its agent started) sit behind one toggle row, open or closed as this
  // device keeps it; open while one of them is the open session, until toggled.
  const [savedOpen, setSavedOpen] = useState(loadChildrenOpen);
  const [toggled, setToggled] = useState<{ for: string; open: boolean }>();
  const selKey = selected ? `${selected.runnerId}\u0000${selected.sessionId}` : "";
  const sectionOpen = childrenOpen(savedOpen, children, selected?.sessionId, toggled?.for === selKey ? toggled.open : undefined);
  // A session can have a hundred subagents: a few rows (running first, the open one always), the
  // rest behind "N more", which opens the whole list.
  const childRows = () => {
    if (!children.length) return null;
    const { label, running, said } = childrenToggle(children);
    const toggle = (
      <button
        type="button"
        className="t-child-toggle"
        aria-expanded={sectionOpen}
        aria-label={said}
        title={said}
        onClick={() => {
          const open = !sectionOpen;
          saveChildrenOpen(open);
          setSavedOpen(open);
          setToggled({ for: selKey, open });
        }}
      >
        <span className={`t-tree-chev${sectionOpen ? " open" : ""}`} aria-hidden="true">
          <Icon icon={ChevronRightIcon} size="sm" />
        </span>
        <span className="t-child-label">{label}</span>
        {running > 0 && (
          <span className="t-child-running" aria-hidden="true">
            <StatusDot status="running" />
            {running}
          </span>
        )}
      </button>
    );
    if (!sectionOpen) return <div className="t-children">{toggle}</div>;
    const { few, rest } = fewChildren(children, selected?.sessionId, CHILD_ROWS);
    return (
      <div className="t-children">
        {toggle}
        {few.map(childRow)}
        {rest.length > 0 && expanded && (
          <SubagentsPopover
            runnerId={expanded.runnerId}
            children={children}
            onPick={() => useStore.setState({ sidebarOpen: false })}
            trigger={
              <button type="button" className="t-more t-child-more">
                {moreLabel(rest)}
              </button>
            }
          />
        )}
      </div>
    );
  };

  /**
   * `grouped`: under its folder in the tree, so the row leaves the folder out. `underRunner`: under
   * its closed runner, so the row leaves the runner out. `noChildren`: Recent's copy of a row, whose
   * subagents show under the tree's.
   */
  const sessionRow = (r: Row, { grouped = false, underRunner = false, noChildren = false } = {}) => {
    const isExp = !!expanded && r.runnerId === expanded.runnerId && r.id === expanded.sessionId;
    return (
      <Fragment key={`${r.runnerId}:${r.id}`}>
        <SessionRow row={r} now={now} selected={isExp && !selParent} runnerLabel={!grouped && !underRunner && showRunners ? runnerName(r.runnerId) : undefined} canPin={canPin(runners, r.runnerId)} hideProject={grouped} />
        {isExp && !noChildren && childRows()}
      </Fragment>
    );
  };

  const openFolder = (path: string) => {
    useStore.setState({ projectFilter: path });
    setShown(PAGE);
  };
  const folder = (runnerId: string, f: FolderNode, online: boolean) => {
    const key = `${runnerId}\u0000${f.path}`;
    // A folder with no recent sessions (nor subfolders): a click opens its whole list, as a project's list.
    const empty = f.rows.length === 0 && !f.children?.length;
    const isOpen = nodeOpen(open[key], empty);
    const total = Math.max(f.sessions ?? 0, f.rows.length);
    let few = f.rows.slice(0, FOLDER_ROWS);
    const sel = expanded && f.rows.find((r) => r.runnerId === expanded.runnerId && r.id === expanded.sessionId);
    if (sel && !few.includes(sel)) few = [...few, sel];
    // Closed, it says what its subfolders' sessions do too.
    const all = folderRows(f);
    const waiting = all.some((r) => !!r.requests || r.status === "waiting");
    const working = all.some((r) => r.status === "running");
    return (
      <div className="t-tree-folder" key={key}>
        <div className={`t-tree-line${online ? " t-has-add" : ""}`}>
          <button
            type="button"
            className={`t-tree-row t-folder-row${empty ? " t-folder-quiet" : ""}`}
            title={f.path}
            aria-expanded={empty ? undefined : isOpen}
            aria-label={empty ? `Project ${f.label}: show all its sessions` : `Folder ${f.label}`}
            onClick={() => (empty ? openFolder(f.path) : setOpen(key, !isOpen))}
          >
            <span className={`t-tree-chev${isOpen ? " open" : ""}`} aria-hidden="true">
              <Icon icon={ChevronRightIcon} size="sm" />
            </span>
            <Icon icon={f.noFolder ? HomeIcon : FolderIcon} size="sm" />
            <span className="t-tree-label">{f.label}</span>
            {!isOpen && waiting ? <StatusDot status="waiting" /> : !isOpen && working ? <StatusDot status="running" /> : empty && total > 0 ? <span className="t-tree-count">{total}</span> : null}
          </button>
          {online && <AddButton label={f.noFolder ? "New session with no folder" : `New session in ${f.label}`} onClick={() => newSessionDraft({ runnerId, path: f.noFolder ? "~" : f.path })} />}
        </div>
        {isOpen && (
          <div className="t-tree-children">
            {few.map((r) => sessionRow(r, { grouped: true }))}
            {total > few.length && (
              <button type="button" className="t-more t-tree-more" onClick={() => openFolder(f.path)}>
                All {total} sessions
              </button>
            )}
            {f.children?.map((c) => folder(runnerId, c, online))}
          </div>
        )}
      </div>
    );
  };

  /** Whether the tree below shows this row (its runner and folders open, or listed under its closed runner): its subagents show there, not in Recent. */
  const inTree = (r: Row) => {
    const t = tree.find((x) => x.runner.id === r.runnerId);
    if (!t) return false;
    if (showRunners && !nodeOpen(open[`runner:${r.runnerId}`])) return t.folded.includes(r);
    return chainOf(r.runnerId, projectOf(r)).every((k) => nodeOpen(open[k]));
  };

  const needsYou = (id: string) => waitingOn(summaries, id).length;
  const needsTotal = runners.reduce((n, r) => n + needsYou(r.id), 0);

  return (
    <div className="t-side-frame" data-hidden={hidden || undefined}>
      <nav className="t-side" aria-label="Side navigation">
        <div className="t-side-brand">
          <span className="t-brand-mark" aria-hidden="true">
            <img src="/mark.svg" alt="" width={22} height={22} />
          </span>
          <span className="t-brand-name">Tether</span>
          {drawer ? (
            <button type="button" className="t-side-toggle t-side-close" aria-label="Close navigation" title="Close" onClick={close}>
              <Icon icon={XMarkIcon} size="sm" />
            </button>
          ) : null}
          {/* Settings (and on the web, the account) up here, beside hiding the sidebar: no bar at the bottom. */}
          {user && !local && <AccountMenu name={user.name || user.email} email={user.email} picture={user.picture} compact />}
          <button
            type="button"
            className={isSettingsPage(route.page) ? "t-settings t-side-icon selected" : "t-settings t-side-icon"}
            aria-label="Settings"
            title="Settings"
            aria-current={isSettingsPage(route.page) ? "page" : undefined}
            onClick={() => {
              navigate({ page: defaultSettingsPage(runners, user?.role, local) });
              close();
            }}
          >
            <Icon icon={Cog6ToothIcon} size="sm" />
          </button>
          {!drawer && <HideSidebarButton />}
        </div>
        <button type="button" className="t-new-session" disabled={!online.length} onClick={newSession}>
          <Icon icon={PlusIcon} size="sm" />
          <span>New session</span>
          {keyReaches && <kbd aria-hidden="true">{isMac ? "⌘ N" : "Ctrl N"}</kbd>}
        </button>
        <div className="t-side-search">
          <span className="t-search-box">
            <Icon icon={MagnifyingGlassIcon} size="sm" />
            <input className="t-search" type="search" placeholder="Search sessions" aria-label="Search sessions" title={`Titles here; Enter searches what was said (${isMac ? "⌘⇧F" : "Ctrl+Shift+F"})`} value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => {
              if (e.key === "Enter" && query.trim()) {
                e.preventDefault();
                openSearch(query.trim());
              }
            }} />
          </span>
          <DropdownMenu
            alignment="end"
            renderTrigger={(p) => (
              <button type="button" className="t-side-icon" aria-label="Sort and filter" title="Sort and filter" {...p}>
                <Icon icon={BarsArrowDownIcon} size="sm" />
              </button>
            )}
          >
            <DropdownMenuItem label="Recent first" description="Folders by their newest session" endContent={sort === "recent" ? <Icon icon={CheckIcon} size="sm" /> : undefined} onClick={() => setSort("recent")} />
            <DropdownMenuItem label="By name" description="Folders A to Z" endContent={sort === "name" ? <Icon icon={CheckIcon} size="sm" /> : undefined} onClick={() => setSort("name")} />
            {online.length > 1 && (
              <>
                <DropdownMenuDivider />
                <DropdownMenuItem label="All runners" endContent={!activeRunner ? <Icon icon={CheckIcon} size="sm" /> : undefined} onClick={() => (setRunnerFilter(undefined), setShown(PAGE))} />
                {online.map((r) => (
                  <DropdownMenuItem key={r.id} label={r.name || r.id} endContent={activeRunner === r.id ? <Icon icon={CheckIcon} size="sm" /> : undefined} onClick={() => (setRunnerFilter(r.id), setShown(PAGE))} />
                ))}
              </>
            )}
          </DropdownMenu>
        </div>

        <div className="t-side-scroll">
          <button
            type="button"
            className="t-tree-row t-nav-row"
            aria-current={route.page === "home" ? "page" : undefined}
            onClick={() => {
              navigate({ page: "home" });
              close();
            }}
          >
            <Icon icon={HomeIcon} size="sm" />
            <span className="t-tree-label">Home</span>
            {needsTotal > 0 && (
              <span className="t-needs-badge" title={`${needsTotal} need you`}>
                {needsTotal}
              </span>
            )}
          </button>

          {pinned.length > 0 && (
            <>
              <div className="t-list-head">
                <span className="t-grow">Pinned</span>
              </div>
              <div className="t-rows">{pinned.map((r) => sessionRow(r))}</div>
            </>
          )}

          {recent.length > 0 && (
            <div className="t-recent-section">
              <button type="button" className="t-list-head t-list-toggle" aria-expanded={recentOpen} onClick={() => setRecentOpen(!recentOpen)}>
                <span className={`t-tree-chev${recentOpen ? " open" : ""}`} aria-hidden="true">
                  <Icon icon={ChevronRightIcon} size="sm" />
                </span>
                <span className="t-grow">Recent</span>
              </button>
              {recentOpen && <div className="t-rows">{recent.map((r) => sessionRow(r, { noChildren: inTree(r) }))}</div>}
            </div>
          )}

          {q || filter ? (
            <>
              <div className="t-list-head">
                {filter ? (
                  <>
                    <button type="button" onClick={() => useStore.setState({ projectFilter: undefined })} aria-label="Back to all sessions">
                      ← All
                    </button>
                    <span className="t-grow" title={filter}>
                      {folderName(filter)}
                    </span>
                  </>
                ) : (
                  <span className="t-grow">Matching sessions</span>
                )}
              </div>
              <div className="t-rows">
                {rest.length === 0 && <div className="t-empty-line">{q ? "No sessions match." : "No sessions here."}</div>}
                {rest.slice(0, shown).map((r) => sessionRow(r))}
                {rest.length > shown && (
                  <button type="button" className="t-more" onClick={() => setShown(shown + PAGE)}>
                    Show more
                  </button>
                )}
              </div>
            </>
          ) : (
            <>
              <div className="t-list-head">
                <span className="t-grow">{showRunners ? "Runners" : "Sessions"}</span>
                {desktopHosts && (
                  <button type="button" className="t-add-host" onClick={() => (close(), useHosts.setState({ addOpen: true }))}>
                    <Icon icon={PlusIcon} size="sm" />
                    Add host
                  </button>
                )}
              </div>
              <div className="t-tree">
                {!online.length && !rest.length && <div className="t-empty-line">No runner connected.</div>}
                {online.length > 0 && (!showRunners || !desktopHosts) && !rest.length && !tree.some((t) => t.folders.length) && <div className="t-empty-line">{pinned.length ? "No other recent sessions." : "No sessions yet."}</div>}
                {tree.map(({ runner, folders, folded }) => {
                  if (!showRunners) return <Fragment key={runner.id}>{folders.map((f) => folder(runner.id, f, !!runner.online))}</Fragment>;
                  const key = `runner:${runner.id}`;
                  const isOpen = nodeOpen(open[key]);
                  const st = runnerStatus(runner, linkOpen, now);
                  const needs = needsYou(runner.id);
                  const host = desktopHosts ? hostOfRunner(hosts, runner.id) : undefined;
                  if (host) {
                    // An SSH host's runner: the name opens the host's page, the arrow folds its sessions.
                    // Not here yet: a line says it's connecting (or why it can't), even folded, and the
                    // sessions this page still has from before are grayed until it's back.
                    const wait = hostWait(host, runner.online);
                    const waitLine = wait && (isOpen ? wait.kind !== "off" || !folders.length : wait.kind === "connecting" || wait.kind === "failed");
                    const showFolded = !isOpen && folded.length > 0;
                    return (
                      <div className="t-tree-runner" key={runner.id}>
                        <HostRow host={host} open={isOpen} onToggle={() => setOpen(key, !isOpen)} needs={needs} selected={route.page === "host" && route.hostId === host.id} onOpen={() => (setOpen(key, true), close())} onNew={runner.online ? () => newSessionDraft({ runnerId: runner.id }) : undefined} />
                        {(isOpen || waitLine || showFolded) && (
                          <div className={`t-tree-children t-runner-children${wait ? " t-host-waiting" : ""}`}>
                            {waitLine && <HostWaitLine host={host} wait={wait} stale={isOpen && folders.length > 0} onOpen={close} />}
                            {isOpen && (folders.length ? folders.map((f) => folder(runner.id, f, !!runner.online)) : !wait && <div className="t-empty-line">{runner.online ? "No sessions yet." : "Not connected."}</div>)}
                            {showFolded && folded.map((r) => sessionRow(r, { underRunner: true }))}
                          </div>
                        )}
                      </div>
                    );
                  }
                  // A runner of the web app's that this Mac never set up (desktop app, Foliation): right-click hides it here.
                  const hide = desktopHosts && runner.via === "cloud" && !!hostsBridge()?.setCloudHidden;
                  const line = (
                      <div className={`t-tree-line${runner.online ? " t-has-add" : ""}`}>
                        <button type="button" className="t-tree-row t-runner-row" aria-expanded={isOpen} title={st.label} onClick={() => setOpen(key, !isOpen)}>
                          <span className={`t-tree-chev${isOpen ? " open" : ""}`} aria-hidden="true">
                            <Icon icon={ChevronRightIcon} size="sm" />
                          </span>
                          <Icon icon={ServerIcon} size="sm" />
                          <span className="t-tree-label">{runner.name || runner.id}</span>
                          {needs > 0 && <span className="t-needs">{needs} need you</span>}
                          <span className={`t-host-dot${st.variant === "success" ? " on" : ""}`} role="img" aria-label={st.label} />
                        </button>
                        {runner.online && <AddButton label={`New session on ${runner.name || runner.id}`} onClick={() => newSessionDraft({ runnerId: runner.id })} />}
                      </div>
                  );
                  return (
                    <div className="t-tree-runner" key={runner.id}>
                      {hide ? (
                        <ContextMenu label={`${runner.name || runner.id} menu`} menuWidth={200} size="sm" items={[{ label: "Hide from this Mac", onClick: () => void hostsBridge()?.setCloudHidden?.(runner.id, true).catch(() => {}) }]}>
                          {line}
                        </ContextMenu>
                      ) : (
                        line
                      )}
                      {isOpen ? (
                        <div className="t-tree-children t-runner-children">{folders.length ? folders.map((f) => folder(runner.id, f, !!runner.online)) : <div className="t-empty-line">{runner.online ? "No sessions yet." : "Offline."}</div>}</div>
                      ) : (
                        folded.length > 0 && <div className="t-tree-children t-runner-children t-runner-folded">{folded.map((r) => sessionRow(r, { underRunner: true }))}</div>
                      )}
                    </div>
                  );
                })}
                {!activeRunner &&
                  hostOnly.map((h) => {
                    // A host set up before whose runner this page hasn't seen yet (Tether just opened):
                    // it's connecting, so its sessions are on their way. Not connected: the row's Connect says it.
                    const wait = hostWait(h, false);
                    return (
                      <div className="t-tree-runner" key={h.id}>
                        <HostRow host={h} selected={route.page === "host" && route.hostId === h.id} onOpen={close} />
                        {wait && wait.kind !== "off" && (
                          <div className="t-tree-children t-runner-children t-host-waiting">
                            <HostWaitLine host={h} wait={wait} onOpen={close} />
                          </div>
                        )}
                      </div>
                    );
                  })}
              </div>
            </>
          )}

          {/* An open session not in the lists above (a subagent, or one further down): its subagents. */}
          {selected && !selectedRow && children.length > 0 && (
            <>
              <div className="t-list-head">
                <span className="t-grow">Subagents of this session</span>
              </div>
              <div className="t-rows">{childRows()}</div>
            </>
          )}

          {archived.length > 0 && (
            <div className="t-archived-section">
              <button type="button" className="t-list-head t-list-toggle" aria-expanded={archivedOpen} onClick={() => setArchivedOpen(!archivedOpen)}>
                <span className={`t-tree-chev${archivedOpen ? " open" : ""}`} aria-hidden="true">
                  <Icon icon={ChevronRightIcon} size="sm" />
                </span>
                <span className="t-grow">Archived ({archived.length})</span>
              </button>
              {archivedOpen && (
                <div className="t-rows">
                  {archived.map((r) => sessionRow(r))}
                  <div className="t-empty-line t-hint-line">Search finds older archived sessions.</div>
                </div>
              )}
            </div>
          )}
        </div>

      </nav>
      <SidebarHandle />
    </div>
  );
}

/**
 * An SSH host in the runner tree (the desktop app): its name opens the host's page, with a dot for
 * how it is (connected, setting up, needs attention; gray: not connected, with Connect beside it);
 * the arrow, when it has sessions, folds them. Right-click: Connect or Disconnect, and its page.
 */
function HostRow({ host, open, onToggle, needs = 0, selected, onOpen, onNew }: { host: HostView; open?: boolean; onToggle?: () => void; needs?: number; selected: boolean; onOpen: () => void; onNew?: () => void }) {
  const dot = hostDot(host.state);
  const label = HOST_STATE_LABEL[host.state];
  const conn = hostConnection(host);
  const bridge = hostsBridge();
  const openPage = () => {
    navigate({ page: "host", hostId: host.id });
    onOpen();
  };
  return (
    <ContextMenu
      label={`${host.name} menu`}
      menuWidth={200}
      size="sm"
      isDisabled={!bridge}
      items={[
        conn === "disconnect"
          ? { label: "Disconnect", onClick: () => void bridge?.disconnect(host.id) }
          : { label: "Connect", isDisabled: !conn, onClick: () => void bridge?.connect(host.id) },
        ...(onNew ? [{ label: `New session on ${host.name}`, onClick: onNew }] : []),
        { type: "divider" as const },
        { label: `Open ${host.name}`, onClick: openPage },
      ]}
    >
    <div className={`t-tree-row t-runner-row t-host-row${onNew ? " t-has-add" : ""}`} aria-current={selected ? "page" : undefined}>
      {onToggle ? (
        <button type="button" className="t-host-chev" aria-expanded={!!open} aria-label={`${open ? "Fold" : "Show"} ${host.name}'s sessions`} onClick={onToggle}>
          <span className={`t-tree-chev${open ? " open" : ""}`} aria-hidden="true">
            <Icon icon={ChevronRightIcon} size="sm" />
          </span>
        </button>
      ) : (
        <span className="t-host-chev" aria-hidden="true" />
      )}
      <button
        type="button"
        className="t-host-open"
        title={`${host.name} (${host.alias}): ${label}`}
        aria-label={`Host ${host.name}: ${label}`}
        onClick={openPage}
      >
        <Icon icon={ServerIcon} size="sm" />
        <span className="t-tree-label">{host.name}</span>
        {needs > 0 && <span className="t-needs">{needs} need you</span>}
        <span className={`t-host-dot ${dot}`} role="img" aria-label={label} />
      </button>
      {conn === "connect" && host.setupDone && bridge && (
        <button type="button" className="t-host-connect" aria-label={`Connect ${host.name}`} title={`Connect to ${host.alias}`} onClick={() => void bridge.connect(host.id)}>
          Connect
        </button>
      )}
      {onNew && <AddButton label={`New session on ${host.name}`} onClick={onNew} />}
    </div>
    </ContextMenu>
  );
}

/**
 * A runner's or folder's + (a new session there, DraftSession.tsx): over the row's end, shown on
 * hover and focus with a mouse, always on touch; the row keeps room for it, so nothing moves.
 */
function AddButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="t-tree-add" aria-label={label} title={label} onClick={onClick}>
      <Icon icon={PlusIcon} size="sm" />
    </button>
  );
}

/**
 * The signed-in person's name and picture; a click opens Switch account and Sign out. Both are
 * Foliation's own pages on this host (it signs people in, so the app never builds its own sign-out):
 * it asks to confirm, signs out (switch: in again with the account chooser) and comes back here.
 */
function AccountMenu({ name, email, picture, compact }: { name: string; email: string; picture?: string; compact?: boolean }) {
  return (
    <DropdownMenu
      placement={compact ? "below" : "above"}
      alignment={compact ? "end" : undefined}
      renderTrigger={(p) => (
        <button type="button" className={compact ? "t-side-icon t-side-account-icon" : "t-side-account"} {...p} aria-label={`Account: ${name}`} title={email || name}>
          <UserAvatar picture={picture} />
          {!compact && <span className="t-side-account-name">{name}</span>}
        </button>
      )}
    >
      <DropdownMenuItem label="Switch account" href="/_foliation/switch" />
      <DropdownMenuItem label="Sign out" href="/_foliation/logout" />
    </DropdownMenu>
  );
}

/** The Foliation profile picture, round, at the icon's size; else the user icon exactly as before. */
function UserAvatar({ picture }: { picture?: string }) {
  const [failed, setFailed] = useState<string>();
  const src = avatarSrc(picture, failed);
  if (!src) return <Icon icon={UserCircleIcon} size="sm" color="secondary" />;
  return <img className="t-avatar" src={src} alt="" draggable={false} referrerPolicy="no-referrer" onError={() => setFailed(src)} />;
}
