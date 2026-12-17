// App state the shell renders: the link to the server, who is signed in, the runners, their
// session lists and projects, and the sessions this page has open.

import { noticeArrived } from "./noticeActions";
import { create } from "zustand";
import { checkBuild } from "./build";
import { PROTOCOL_VERSION, type ArchiveWorktree, type CloudLinkState, type RunnerBuild, type RunnerInfo, type User, type WorktreeCleanup } from "../../shared/protocol";
import { applySummary, emptySummary, type SummaryState } from "../../shared/summary";
import type { HarnessId, ModelList, ProjectInfo, SessionSummary } from "../../shared/transcript";
import { connect, on, onAuth, onLinkState, rpc, type AuthState, type LinkState } from "./connection";
import { linkCache } from "./linkCache";
import { startPresence, tellPresence } from "./presence";
import { openDraft, openSession, parseRoute, resolveRoute, shortenHash, startShortUrls } from "./route";
import { draftTarget, runnerFolder, type DraftWorld } from "./newSession";
import { registerWorker, syncPush, unregisterWorker } from "./push";
import { loadKnown, mergeRunners, reconnected, saveKnown, sortRunners, type KnownRunner } from "./runners";
import { setHomeFolders } from "./sessionList";
import { SessionModel, type SessionView, type Verdict } from "./sessionModel";
import { resubscriber, Subscriptions } from "./subscriptions";
import { pendingSender, reconcile, type PendingSend } from "./pendingSends";
import { loadRunnerFilter, saveRunnerFilter } from "./runnerFilter";
import { desktopBridge, hostsBridge, startHosts } from "./desktop";
import { fetchLocal } from "./localMode";

/** Messages per `history` page closing a gap (the runner's most). */
const GAP_PAGE = 200;

const key = (runnerId: string, sessionId: string) => `${runnerId}\u0000${sessionId}`;

/** Open sessions' sync models, by runner and session. */
const models = new Map<string, { model: SessionModel; watchers: number }>();

/** The sessions this page has open; kept subscribed across every reconnect. */
export const subscriptions = new Subscriptions(
  (runnerId, sessionId) => {
    models.get(key(runnerId, sessionId))?.model.subscribing();
    return rpc(runnerId, "subscribe", { sessionId });
  },
  (runnerId, sessionId) => rpc(runnerId, "unsubscribe", { sessionId }),
);

interface State {
  link: LinkState;
  /** the link has been open at least once since the page loaded */
  everOpen: boolean;
  auth: AuthState;
  user?: User;
  /**
   * Local mode (/api/me `local`): the desktop app's own server, no Foliation. Hides what only the
   * cloud has (sign out, sharing, Web Push). Until /api/me answers: whether this is the desktop app.
   */
  local: boolean;
  /** the server speaks a newer protocol than this page: reload */
  stale: boolean;
  runners: KnownRunner[];
  /** the phone drawer */
  sidebarOpen: boolean;
  /** the transcript search panel on the right (SearchPanel.tsx), with what it searches for */
  search?: { query: string };
  /** desktop: the sidebar is put away (kept per device) */
  sidebarHidden: boolean;
  /** each runner's session list (the sidebar), kept in order by its summary epoch and seq */
  summaries: Record<string, SummaryState>;
  projects: Record<string, ProjectInfo[]>;
  /** listModels answers, by runner and harness */
  modelLists: Record<string, ModelList>;
  /** open sessions, by runner and session */
  views: Record<string, SessionView>;
  /** messages sent from this page whose own message hasn't come yet (pendingSends.ts), by runner and session */
  pending: Record<string, PendingSend[]>;
  /** the sidebar shows only this folder's sessions */
  projectFilter?: string;
  /** the sidebar shows only this runner's sessions */
  runnerFilter?: string;
  /** the app's VAPID public key (hello); absent: the server has no push keys */
  pushKey?: string;
  /** the server's git build stamp (hello); absent when outside git or on older servers */
  serverBuild?: RunnerBuild;
  /** the desktop app signed in to Foliation: what its link to the web app needs said (a version mismatch, a revoked sign-in) */
  cloudNotice?: string;
  /** the desktop app: runners on the web app the person hid on this Mac (desktop/electron/hosts.cjs) */
  hiddenCloud: string[];
  /** the last archive change made here: the sidebar patches its listSessions copies with it */
  archiveEdit?: { runnerId: string; sessionId: string; archived: boolean };
  /** an archive waiting on "Delete its worktree too?" (SPEC §4): ArchiveWorktreeDialog asks */
  archiveAsk?: { runnerId: string; session: SessionSummary };
}

// Nothing is shown from this browser's memory until the server says who's signed in (hello).

const SIDEBAR_HIDDEN_KEY = "tether.sidebar.hidden";

function loadSidebarHidden() {
  try {
    return localStorage.getItem(SIDEBAR_HIDDEN_KEY) === "1";
  } catch {
    return false;
  }
}

export const useStore = create<State>(() => ({
  link: "connecting",
  everOpen: false,
  auth: "ok",
  local: !!desktopBridge(),
  stale: false,
  runners: [],
  sidebarOpen: false,
  sidebarHidden: loadSidebarHidden(),
  summaries: {},
  projects: {},
  modelLists: {},
  views: {},
  pending: {},
  runnerFilter: loadRunnerFilter(),
  hiddenCloud: [],
}));

useStore.subscribe((state, prev) => {
  if (state.runnerFilter !== prev.runnerFilter) {
    saveRunnerFilter(state.runnerFilter);
  }
});

/** Hides or shows the desktop sidebar, remembered on this device. */
export function setSidebarHidden(sidebarHidden: boolean) {
  try {
    if (sidebarHidden) localStorage.setItem(SIDEBAR_HIDDEN_KEY, "1");
    else localStorage.removeItem(SIDEBAR_HIDDEN_KEY);
  } catch {}
  useStore.setState({ sidebarHidden });
}

export function setRunnerFilter(runnerFilter?: string) {
  saveRunnerFilter(runnerFilter);
  useStore.setState({ runnerFilter });
}

const set = useStore.setState;
const get = useStore.getState;

/** The server's last runner list as it came (hidden ones included): a runner shown again comes back from it. */
let lastListed: RunnerInfo[] = [];
/** Keeps the server's list as it came (the `runners` frame). */
export const rememberListed = (list: RunnerInfo[]) => void (lastListed = list);
/** A runner on the web app the person hid on this Mac (never one connected here). */
const hiddenFromWeb = (r: Pick<RunnerInfo, "id" | "via">, hidden = get().hiddenCloud) => r.via === "cloud" && hidden.includes(r.id);
/** Runners and their session lists gone from this window: `drop` says which. */
function dropRunners(drop: (r: KnownRunner) => boolean) {
  const gone = get().runners.filter(drop);
  if (!gone.length) return;
  const summaries = { ...get().summaries };
  for (const r of gone) delete summaries[r.id];
  const runners = get().runners.filter((r) => !drop(r));
  saveKnown(runners, get().user?.email);
  set({ runners, summaries });
}

/**
 * The web app's runners the person hid on this Mac (Hide, from Home or Settings → Foliation): they go
 * from the lists now, with their sessions; one shown again comes back from the server's last list.
 */
export function setHiddenCloud(ids: string[]) {
  const was = get().hiddenCloud;
  set({ hiddenCloud: ids });
  dropRunners((r) => hiddenFromWeb(r, ids));
  const shown = new Set(was.filter((id) => !ids.includes(id)));
  const back = lastListed.filter((r) => r.via === "cloud" && shown.has(r.id) && !get().runners.some((k) => k.id === r.id));
  if (!back.length) return;
  set({ runners: mergeRunners(get().runners, [...get().runners.filter((r) => r.online), ...back], Date.now()) });
  for (const r of back) refreshRunner(r.id);
}

/** The desktop app's link to the web app changed: its notice shows; signed out ("off"), the web app's runners go. */
export function cloudLink(state: CloudLinkState, notice?: string) {
  set({ cloudNotice: notice });
  if (state !== "off") return;
  dropRunners((r) => r.via === "cloud" && !r.online);
  // Nothing of the web app's is shown again from before the sign-out (Show on a hidden one).
  lastListed = lastListed.filter((r) => r.via !== "cloud");
}

/** Follows the desktop app's hidden list (nothing in a browser or an older app). */
function followHiddenCloud() {
  const b = hostsBridge();
  if (!b?.cloudHidden || !b.onCloudHiddenChanged) return;
  b.onCloudHiddenChanged((ids) => setHiddenCloud(Array.isArray(ids) ? ids : []));
  void b.cloudHidden().then((ids) => setHiddenCloud(ids), () => {});
}

export function start() {
  const markStale = () => set({ stale: true });
  onLinkState((link) => {
    set((s) => ({ link, everOpen: s.everOpen || link === "open" }));
    if (link === "open") void checkBuild(markStale);
  });
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && void checkBuild(markStale));
  onAuth((auth) => set({ auth }));
  const resub = resubscriber(subscriptions);
  /** the next runners frame follows our own (re)connect: every runner's lists may be stale */
  let afterHello = false;
  startPresence();
  // The bar shows a session by its short link: codes come from its runner.
  linkCache.setAsk((runnerId, sessionId) => rpc(runnerId, "linkFor", { sessionId }, 8_000).then((r) => r?.code ?? null));
  startShortUrls();
  // A notification clicked while a Tether window is open: that window opens the session (by its short link, when known).
  // Local mode (the desktop app) has no Web Push: no service worker there.
  const worker = () =>
    registerWorker((url) => {
      const at = url.indexOf("#");
      if (at < 0) return;
      const r = parseRoute(url.slice(at));
      if (r.page === "session") openSession(r.runnerId, r.sessionId);
      else location.hash = url.slice(at);
    });
  // The cloud registers it at once, as before; if /api/me then says local mode, it goes again.
  if (!get().local) worker();
  void fetchLocal().then((local) => {
    if (local === undefined) return;
    if (local !== get().local) set({ local });
    if (local) void unregisterWorker();
  });
  // The desktop app's SSH hosts (desktop.ts), and the web app's runners hidden there; nothing in a browser.
  startHosts();
  followHiddenCloud();
  on("hello", (m) => {
    // The runners this person owns that this browser remembers (another person's never show).
    const before = get().user?.email === m.user.email ? get().runners : [];
    const remembered = loadKnown(m.user.email).filter((k) => !before.some((r) => r.id === k.id));
    const runners = sortRunners([...before, ...remembered]);
    setHomeFolders(runners);
    set((s) => ({ user: m.user, runners, stale: s.stale || m.protocol !== PROTOCOL_VERSION, pushKey: m.push?.publicKey, serverBuild: m.build, cloudNotice: undefined }));
    // The server forgot what this device looked at with its old socket.
    tellPresence(true);
    resub.hello();
    afterHello = true;
  });
  // The desktop app's link to the web app on Foliation (server/src/cloudBridge.ts): a notice shows as a banner.
  // Signed out (no sign-in file: "off"), the web app's runners go rather than linger offline.
  on("cloud", (m) => cloudLink(m.state, m.notice));
  on("runners", (m) => {
    const before = get().runners;
    rememberListed(m.runners);
    const runners = mergeRunners(before, m.runners.filter((r) => !hiddenFromWeb(r)), Date.now());
    // A runner that reconnected lost its routes on the server: its sessions need fresh snapshots.
    const back = reconnected(before, runners);
    resub.runners(back);
    for (const r of runners) if (r.online && (afterHello || back.includes(r.id))) refreshRunner(r.id);
    afterHello = false;
    saveKnown(runners, get().user?.email);
    setHomeFolders(runners);
    set({ runners });
    // A runner that came online may give the open session its short link now.
    if (runners.some((r) => r.online && !before.find((b) => b.id === r.id)?.online)) {
      linkCache.retrySoon();
      shortenHash();
    }
    // A runner that connected (or came back) hears of this device's subscription.
    if (!get().local) void syncPush(get().pushKey, runners.filter((r) => r.online && (back.includes(r.id) || !before.find((b) => b.id === r.id)?.online)).map((r) => r.id));
  });
  on("summary", (m) => {
    // A runner hidden on this Mac: its list isn't kept.
    if (get().hiddenCloud.includes(m.runnerId) && !get().runners.some((r) => r.id === m.runnerId)) return;
    const cur = get().summaries[m.runnerId] ?? emptySummary();
    const { state, relist } = applySummary(cur, m.summary);
    set((s) => ({ summaries: { ...s.summaries, [m.runnerId]: state } }));
    if (relist) void listSummaries(m.runnerId);
    // An open session's header follows its summary (title, status).
    if (m.summary.kind !== "remove")
      for (const sum of m.summary.sessions) {
        const entry = models.get(key(m.runnerId, sum.id));
        if (entry?.model.view.window) {
          entry.model.setSummary(sum);
          publish(m.runnerId, sum.id);
        }
      }
  });
  on("event", (m) => {
    const entry = models.get(key(m.runnerId, m.sessionId));
    if (!entry) return;
    act(m.runnerId, m.sessionId, entry.model.onEvent(m.seq, m.event));
    // A command's answer this page asked for (SPEC §9 Commands): its action, done here.
    if (m.event.type === "msg" && m.event.msg.action) noticeArrived(viewKey(m.runnerId, m.sessionId), m.event.msg);
  });
  connect();
}

function act(runnerId: string, sessionId: string, v: Verdict) {
  publish(runnerId, sessionId);
  if (v === "refresh") subscriptions.refresh(runnerId, sessionId);
}

function publish(runnerId: string, sessionId: string) {
  const entry = models.get(key(runnerId, sessionId));
  if (entry) set((s) => ({ views: { ...s.views, [key(runnerId, sessionId)]: entry.model.view } }));
  settlePending(key(runnerId, sessionId));
}

/** Drops the pending copies whose own message has come. */
function settlePending(k: string) {
  const list = get().pending[k];
  const view = get().views[k];
  if (!list?.length || !view?.window) return;
  const next = reconcile(list, view.window.messages, view.state?.queue);
  if (next !== list) setPending(k, () => next);
}

function setPending(k: string, f: (list: PendingSend[]) => PendingSend[]) {
  set((s) => {
    const next = f(s.pending[k] ?? []);
    const pending = { ...s.pending };
    if (next.length) pending[k] = next;
    else delete pending[k];
    return { pending };
  });
}

/**
 * Sends a message optimistically: it shows in the chat at once as a pending copy, and the runner's
 * message for it (tagged with the copy's clientId) replaces it. A failure leaves the copy marked
 * failed, with Retry (retrySend) and Edit (dropPending, then the text back in the box).
 */
export const sendPending = pendingSender({
  list: (k) => get().pending[k],
  update: setPending,
  newest: (k) => get().views[k]?.window?.messages.at(-1)?.id,
  settle: settlePending,
  send: (runnerId, args) => rpc(runnerId, "send", args),
  failed: failedSend,
  key,
});

/** Sends a failed copy again, in its place. */
export function retrySend(runnerId: string, sessionId: string, clientId: string, send = sendPending) {
  const p = get().pending[key(runnerId, sessionId)]?.find((x) => x.clientId === clientId);
  if (p) send(runnerId, sessionId, p.text, p.attachments, { stop: p.stop, clientId });
}

/** Takes a pending copy out of the chat (Edit: its text goes back in the box). */
export function dropPending(runnerId: string, sessionId: string, clientId: string) {
  setPending(key(runnerId, sessionId), (l) => l.filter((p) => p.clientId !== clientId));
}

/** A runner's session list and projects, fetched again (it connected, or the list fell behind). */
export function refreshRunner(runnerId: string) {
  void listSummaries(runnerId);
  void loadProjects(runnerId);
}

async function listSummaries(runnerId: string) {
  try {
    const r = await rpc(runnerId, "listSessions", {});
    if (r.epoch === undefined || r.seq === undefined) return;
    const cur = get().summaries[runnerId] ?? emptySummary();
    const { state } = applySummary(cur, { kind: "all", epoch: r.epoch, seq: r.seq, sessions: r.sessions });
    set((s) => ({ summaries: { ...s.summaries, [runnerId]: state } }));
  } catch {
    // offline or an older runner: the next connect tries again
  }
}

export async function loadProjects(runnerId: string) {
  try {
    const { projects } = await rpc(runnerId, "listProjects", {});
    set((s) => ({ projects: { ...s.projects, [runnerId]: projects } }));
  } catch {}
}

export const modelListKey = (runnerId: string, harness: HarnessId) => `${runnerId}\u0000${harness}`;
export const viewKey = key;

/** Models, efforts and permission modes for a harness (as a session runs now, when given). */
export async function loadModels(runnerId: string, harness: HarnessId, sessionId?: string): Promise<ModelList | undefined> {
  try {
    const list = await rpc(runnerId, "listModels", { harness, sessionId });
    set((s) => ({ modelLists: { ...s.modelLists, [modelListKey(runnerId, harness)]: list } }));
    return list;
  } catch {
    return undefined;
  }
}

/** Opens a session on this page: subscribes, and keeps it current until the returned close. */
export function openView(runnerId: string, sessionId: string): () => void {
  const k = key(runnerId, sessionId);
  let entry = models.get(k);
  if (!entry) models.set(k, (entry = { model: new SessionModel(), watchers: 0 }));
  entry.watchers++;
  const mine = entry;
  const close = subscriptions.watch({
    runnerId,
    sessionId,
    onSnapshot: (snap) => {
      act(runnerId, sessionId, mine.model.onSnapshot(snap));
      void closeGap(runnerId, sessionId);
    },
    onError: (e) => {
      mine.model.onError(e);
      publish(runnerId, sessionId);
    },
  });
  return () => {
    close();
    if (--mine.watchers > 0) return;
    models.delete(k);
    set((s) => {
      const views = { ...s.views };
      delete views[k];
      return { views };
    });
  };
}

const closing = new Set<string>();

/** A reconnect's snapshot didn't reach what was loaded: pages the gap in, so the reader keeps their place. */
async function closeGap(runnerId: string, sessionId: string) {
  const k = key(runnerId, sessionId);
  const entry = models.get(k);
  if (!entry || closing.has(k)) return;
  closing.add(k);
  try {
    for (let before = entry.model.gapBefore; before; before = entry.model.gapBefore) {
      const page = await rpc(runnerId, "history", { sessionId, before, limit: GAP_PAGE }).catch(() => undefined);
      if (models.get(k) !== entry) return;
      entry.model.fillGap(before, page);
      publish(runnerId, sessionId);
    }
  } finally {
    closing.delete(k);
  }
}

const paging = new Set<string>();

/** Fetches the page before the oldest loaded message. False when there was nothing to fetch. */
export async function loadOlder(runnerId: string, sessionId: string): Promise<boolean> {
  const k = key(runnerId, sessionId);
  const entry = models.get(k);
  const w = entry?.model.view.window;
  const first = w?.messages[0];
  if (!entry || !first || !w!.hasOlder || paging.has(k)) return false;
  paging.add(k);
  try {
    const page = await rpc(runnerId, "history", { sessionId, before: first.id });
    if (models.get(k) !== entry) return false;
    entry.model.prepend(page);
    publish(runnerId, sessionId);
    return true;
  } catch {
    return false;
  } finally {
    paging.delete(k);
  }
}

/** A send (or an archive) that failed: shown in the chat of the session it was for, if that's still open. */
export function failedSend(runnerId: string, sessionId: string, text: string) {
  models.get(key(runnerId, sessionId))?.model.addNotice(text);
  publish(runnerId, sessionId);
}

/**
 * Archives or unarchives a session (SPEC §10); throws the runner's error. `worktree`: the answer to
 * "Delete its worktree too?" (runners.ts asksWorktree); with "remove", what the cleanup decided.
 */
export async function setArchived(runnerId: string, sessionId: string, archived: boolean, worktree?: ArchiveWorktree, via?: string): Promise<WorktreeCleanup | undefined> {
  const r = await rpc(runnerId, "setSessionArchived", { sessionId, archived, ...(worktree ? { worktree } : {}), ...(via ? { via } : {}) });
  set({ archiveEdit: { runnerId, sessionId, archived } });
  return r?.worktree;
}

/**
 * Pins or unpins a session (SPEC §10 Pinning); throws the runner's error. The row's change comes as a
 * summary. Pinning unarchives an archived session, so a cached row (a search's) takes that at once.
 */
export async function setPinned(runnerId: string, sessionId: string, pinned: boolean, archived?: boolean) {
  await rpc(runnerId, "pinSession", { sessionId, pinned });
  if (pinned && archived) set({ archiveEdit: { runnerId, sessionId, archived: false } });
}

/** What New session decides from: the runners, their projects, and the sessions this page knows. */
export function draftWorld(): DraftWorld {
  const s = get();
  return {
    runners: s.runners,
    projects: s.projects,
    sessionFolder: (runnerId, sessionId) => {
      const sum = s.summaries[runnerId]?.sessions[sessionId] ?? s.views[key(runnerId, sessionId)]?.session;
      return sum ? (sum.worktreeOf ?? sum.projectPath) : undefined;
    },
  };
}

/**
 * New session (the sidebar's button, ⌘N, a host page, a runner's or folder's +): a draft at once
 * (DraftSession.tsx). `at`: on that runner (in that folder; else its last or most recent one); none:
 * where the page is (newSession.ts draftTarget). False when there's no runner to start on.
 */
export function newSessionDraft(at?: { runnerId: string; path?: string }): boolean {
  const w = draftWorld();
  const t = at ? { runnerId: at.runnerId, path: at.path ?? runnerFolder(at.runnerId, w) } : draftTarget(resolveRoute(parseRoute(location.hash)), w);
  if (!t) return false;
  set({ sidebarOpen: false });
  openDraft(t.runnerId, t.path);
  return true;
}

/** Drops a disconnected runner from this browser's list. */
export function forgetRunner(id: string) {
  const runners = sortRunners(get().runners.filter((r) => r.id !== id || r.online));
  saveKnown(runners, get().user?.email);
  set({ runners });
}

// Dev builds only: the store on window, for the end-to-end scripts (one instance across vite reloads).
if (import.meta.env?.DEV) (globalThis as any).__tetherStore = useStore;
