import { accessOf } from "../runners";
import { runningStatus } from "../turns";
import { SessionMenu } from "./MoveDialog";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Spinner } from "@astryxdesign/core/Spinner";
import { Icon } from "@astryxdesign/core/Icon";
import { CommandLineIcon, DocumentTextIcon, EyeIcon, FolderIcon, PlusIcon } from "@heroicons/react/24/outline";
import { useNow } from "./useNow";
import { watchingDetail, watchingLine } from "../watching";
import { AGENT_NAMES, HARNESS_LABELS } from "../../../shared/transcript";
import { opensTerminalHint } from "../../../shared/commands";
import { effortLabel, modelLabel } from "../../../shared/labels";
import { shouldAnimateStreaming, useStreamingAnimationSetting } from "../streamingSettings";
import { rpc } from "../connection";
import { setSessionCovered } from "../presence";
import { navigate, openSession, replaceSession } from "../route";
import { copyTextOf, download, fetchExport, onNoticeAction, sentHere, sessionsTarget, setActionResult } from "../noticeActions";
import { openSearch } from "./SearchPanel";
import { copyText } from "../clipboard";
import { fetchFullPart } from "../../../shared/limits";
import { harnessLoginHref } from "../../../shared/harnessLogin";
import type { DiffScope } from "../../../shared/gitDiff";
import type { Msg } from "../../../shared/transcript";
import type { Attachment } from "../../../shared/attachments";
import { failedSend, loadModels, loadOlder, modelListKey, openView, sendPending, setArchived, useStore, viewKey } from "../store";
import { noteSent, startRow, wasSentHere } from "../pendingSends";
import { PendingSends, StartStatus, usePending } from "./PendingSends";
import { handoffPrompt, tuiHidden, tuiShown, typeRequest, type TypeRequest } from "../terminal";
import { Composer, putDraft, type ComposerHandle } from "./Composer";
import { QueueList } from "./QueueList";
import { shellOpened } from "../terminal";
import { backQuestion, SHELL_TAB, TerminalPanel, type PanelState, type TuiState } from "./TerminalPanel";
import { useShells } from "./useShells";
import { RequestDock } from "./RequestDock";
import { dropRows, SessionCtx } from "./sessionContext";
import { canFork, forkRunning, forkSession, useForking } from "../fork";
import { btwQuestion, BTW_NO_FILES, canSideChat, withBtw } from "../sideChat";
import { SideChatChips, SideChatPanel, useSideChats, type SideState } from "./SideChatPanel";
import { SessionControls, SessionHeader, type CompactRing } from "./SessionHeader";
import { canCompact, compactNow, compactWait } from "../compact";
import { PageFrame } from "./PageFrame";
import { HarnessGlyph } from "./SessionRow";
import type { PanelTabItem, PanelTabs } from "./PanelStrip";
import { Transcript } from "./Transcript";
import { useFamily } from "./useChildren";
import { useFitViewport } from "./useFitViewport";
import { useTermCover } from "./useTermCover";
import { PanelHandle } from "./WidthHandle";
import { ChangesPane } from "./ChangesPane";
import { PrChip, usePr } from "./PrChip";
import { reviewSent } from "../reviewStore";
import { connectHostOf } from "../hostConnect";
import { hostOfRunner, hostWait, useHosts } from "../desktop";
import { HostWaitPage } from "./HostWait";
import { RateLimitRetry } from "./RateLimitRetry";

/** A phone-sized page (the search panel covers it, SearchPanel.tsx): the session list is Home there. */
const phoneSized = () => typeof matchMedia === "function" && matchMedia("(pointer: coarse), (max-width: 767px)").matches;

/** A session to focus the composer of once it opens (a new session just created). */
let focusNext: string | undefined;
export const focusComposerOf = (runnerId: string, sessionId: string) => (focusNext = viewKey(runnerId, sessionId));
/** A session to open with its terminal panel showing (a new session started in the terminal). */
let terminalNext: { k: string; type?: TypeRequest } | undefined;
const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
/** `type`: a TUI-only command to type there once it's up (a draft's "/" menu, SPEC §9 Commands). */
export const openTerminalOf = (runnerId: string, sessionId: string, type?: string) => (terminalNext = { k: viewKey(runnerId, sessionId), ...(type ? { type: typeRequest(type) } : {}) });
/** The next view of this session opens with this shell in its side panel (a draft's shell, carried over). */
let shellNext: { k: string; tab: string } | undefined;
export const openShellOf = (runnerId: string, sessionId: string, tab: string) => (shellNext = { k: viewKey(runnerId, sessionId), tab });

export function SessionView({ runnerId, sessionId }: { runnerId: string; sessionId: string }) {
  const k = viewKey(runnerId, sessionId);
  useEffect(() => openView(runnerId, sessionId), [runnerId, sessionId]);
  useEffect(() => () => dropRows(runnerId, sessionId), [runnerId, sessionId]);
  const view = useStore((s) => s.views[k]);
  // The broadcast summary is fresher than the snapshot's copy.
  const summary = useStore((s) => s.summaries[runnerId]?.sessions[sessionId]) ?? view?.session;
  const harness = summary?.harness;
  const models = useStore((s) => (harness ? s.modelLists[modelListKey(runnerId, harness)] : undefined));
  const linkOpen = useStore((s) => s.link === "open");
  const runnerOnline = useStore((s) => s.runners.find((r) => r.id === runnerId)?.online);
  // Desktop app: the SSH host behind this runner. Not connected: it connects now, once per visit (a
  // Disconnect pressed while here stands), instead of the session saying its runner is offline.
  const host = useHosts((s) => hostOfRunner(s.hosts, runnerId));
  const tried = useRef(false);
  useEffect(() => {
    // (A runner this page hasn't seen yet counts too: local mode doesn't remember runners across launches.)
    if (runnerOnline || !linkOpen || !host || tried.current) return;
    tried.current = true;
    connectHostOf(runnerId);
  }, [runnerOnline, linkOpen, host?.id]);
  // ⌘J (or ⌃`) terminal, ⌘⇧G diff, ⌘⇧E files: each opens its panel, or closes it when it's showing.
  // Set below, once the session is open (the panels are defined there).
  const panelKeys = useRef<((e: KeyboardEvent) => void) | undefined>(undefined);
  useEffect(() => {
    const key = (e: KeyboardEvent) => panelKeys.current?.(e);
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, []);
  // Its host isn't here yet (connecting, unreachable, needs attention): what it waits for, not "offline".
  // (A runner this page hasn't seen yet counts: Tether just opened and its host is still connecting.)
  const wait = linkOpen && !runnerOnline ? hostWait(host, false) : undefined;
  const hostWaitText = wait && host ? (wait.kind === "connecting" ? `Waiting for ${host.name} to connect…` : wait.title) : undefined;
  /** the runner has the git module (an older one doesn't: no Changes button) */
  const runnerGit = useStore((s) => !!s.runners.find((r) => r.id === runnerId)?.git);
  /** and its git actions (Commit, Push, Open PR, the PR chip) */
  const agentScope = useStore((s) => !!s.runners.find((r) => r.id === runnerId)?.agentDiff);
  const runnerGitActions = useStore((s) => !!s.runners.find((r) => r.id === runnerId)?.gitActions);
  const runnerFiles = useStore((s) => !!s.runners.find((r) => r.id === runnerId)?.files);
  /** and checkpoint steps (an older runner: turns only, no ⋯ on tool cards) */
  const runnerSteps = useStore((s) => !!s.runners.find((r) => r.id === runnerId)?.checkpointSteps);
  /** it types a picked TUI-only command into the harness's terminal (openTerminal's `type`) */
  const runnerTypes = useStore((s) => !!s.runners.find((r) => r.id === runnerId)?.folderCommands);
  // Shared with you to view only (shared/access.ts): the transcript, with no way to change it.
  const viewOnly = useStore((s) => accessOf(s.runners.find((r) => r.id === runnerId)) === "view");
  const { children, parent: startedBy } = useFamily(runnerId, sessionId);
  const pending = usePending(runnerId, sessionId);
  const composer = useRef<ComposerHandle>(null);
  const root = useRef<HTMLDivElement>(null);
  useFitViewport(root);
  const [row, setRow] = useState<HTMLDivElement | null>(null);
  const rootRef = useCallback((el: HTMLDivElement | null) => {
    root.current = el;
    setRow(el);
  }, []);
  /** No room beside the transcript: the panel goes over the chat, as on a phone. */
  const noRoom = useTermCover(row);
  /** The side panel's project shells (SPEC §8): the shell in front. */
  const [panel, setPanel] = useState<PanelState | null>(() => {
    if (shellNext?.k !== k) return null;
    const tab = shellNext.tab;
    shellNext = undefined;
    return { tab };
  });
  /** The agent's own terminal UI, in the main column in place of the chat (SPEC §8). */
  const [tui, setTui] = useState<TuiState | null>(() => {
    if (terminalNext?.k !== k) return null;
    const type = terminalNext.type;
    terminalNext = undefined;
    return { shown: true, wantTui: true, nonce: 1, ...(type ? { type } : {}) };
  });
  /** The Changes pane (SPEC §10 Changes): in the terminal panel's place, one or the other. */
  const [changes, setChanges] = useState(false);
  /** the Changes pane's tab in front, and one the header asked for (its Files button) */
  const [changesTab, setChangesTab] = useState<"changes" | "files">("changes");
  const [changesWant, setChangesWant] = useState<{ tab: "changes" | "files"; scope?: DiffScope; n: number }>();
  /** a tool card's Show changes: the Turn scope on that step; and restores from a card, counted (the pane reads again) */
  const [stepWant, setStepWant] = useState<{ checkpointId: string; step: string; n: number }>();
  const [cardRestores, setCardRestores] = useState(0);
  /** each restore (a card's, Diff's) and each turn that starts: a card's Undo goes once another came (SessionSteps.epoch) */
  const [stepEpoch, setStepEpoch] = useState(0);
  const stepEpochRef = useRef(0);
  const bumpStepEpoch = useCallback(() => setStepEpoch(++stepEpochRef.current), []);
  const showChangesRef = useRef<(tab?: "changes" | "files") => void>(() => {});
  /** the side chat in the panel's place (SPEC §16a), for this session */
  const [sideFor, setSideFor] = useState<{ k: string; side: SideState } | null>(null);
  const side = sideFor?.k === k ? sideFor.side : null;
  /** bumped by each open, close and reopen: a fork arriving for an older one is closed */
  const sideOpening = useRef(0);
  const setSide = (next: SideState | null) => setSideFor(next ? { k, side: next } : null);
  // Shells sit beside the chat, or over it when there's no room; the agent's own interface (Claude
  // Code, Codex) is in the main column, in the chat's place.
  const cover = noRoom;
  /** the question before handing a busy session to the terminal (SPEC §8) */
  const [ask, setAsk] = useState<{ text: string; confirm: string; type?: TypeRequest; note?: string } | null>(null);
  /** Back to Tether from the banner (panel closed): asked first, as from the panel */
  const [askBack, setAskBack] = useState(false);
  // Asked while the TUI drove: moot once it doesn't (another device went back, it exited).
  const drives = view?.state?.mode === "terminal";
  useEffect(() => {
    if (!drives) setAskBack(false);
  }, [drives]);
  // The TUI moved on to another session (/clear, /resume): follow it there, panel and all.
  // Only a move seen while open: one from before (in the first snapshot) is left to the notice,
  // unless the session is empty (a new one that went on under a new id): nothing to stay for.
  const loaded = !!view?.state;
  const continuedIn = view?.state?.continuedIn;
  const continuedBy = view?.state?.continuedBy;
  const carried = !!view?.state?.carried;
  const seenContinued = useRef<string | undefined | null>(null);
  useEffect(() => {
    if (!loaded) return;
    // Replaced by the same conversation on another source: this id is only ever a way there.
    if (carried && continuedIn) return replaceSession(runnerId, continuedIn);
    if (seenContinued.current === null) {
      seenContinued.current = continuedIn;
      if (!continuedIn || view?.window?.messages.length) return;
      return replaceSession(runnerId, continuedIn);
    }
    if (!continuedIn || continuedIn === seenContinued.current) return;
    seenContinued.current = continuedIn;
    // Tether's /clear: only the page that sent it goes there, never into a terminal; other views
    // keep the notice's "Open it".
    if (continuedBy !== undefined) return void (wasSentHere(continuedBy) && openSession(runnerId, continuedIn));
    if (tui?.shown) openTerminalOf(runnerId, continuedIn);
    openSession(runnerId, continuedIn);
  }, [loaded, continuedIn]);

  // The TUI went away (Back to Tether, or it exited), whichever tab was in front: opening it again
  // is a new handoff, asked first when busy, never a reattach to what was (SPEC §8).
  // A panel over the chat covers the session: it doesn't count as looking at it (presence.ts).
  const covering = (((!!panel && !panel.hidden) || changes) && cover) || !!tui?.shown;
  useEffect(() => {
    setSessionCovered(covering);
    return () => setSessionCovered(false);
  }, [covering]);
  // Room again (rotated, resized): a panel tucked behind the chat has nowhere to hide, it's beside it.
  useEffect(() => {
    if (!cover) setPanel((p) => (p?.hidden ? { ...p, hidden: false } : p));
  }, [cover]);
  const tuiRunsNow = !!view?.state && (view.state.mode === "terminal" || !!view.state.terminal);
  const tuiRan = useRef(tuiRunsNow);
  useEffect(() => {
    // Gone (Back to Tether, or it exited): the chat again.
    if (tuiRan.current && !tuiRunsNow) setTui(null);
    tuiRan.current = tuiRunsNow;
  }, [tuiRunsNow]);

  // The project's shells, for the side panel's tabs (while it or Diff is open).
  const shellsHere = !!summary && !summary.parentSessionId && !summary.sideOf;
  const sh = useShells({
    runnerId,
    projectPath: shellsHere ? summary?.projectPath : undefined,
    enabled: linkOpen && (!!panel || changes),
    panel,
    setPanel,
    beforeOpen: () => {
      setAsk(null);
      setChanges(false);
      setSide(null);
    },
  });

  useEffect(() => {
    if (harness && !models && linkOpen) void loadModels(runnerId, harness, sessionId);
  }, [harness, runnerId, linkOpen]);

  const ready = !!view?.window;
  useEffect(() => {
    if (ready && focusNext === k) {
      focusNext = undefined;
      composer.current?.focus();
    }
  }, [ready, k]);

  // Fork from here on the replies that end a finished turn (SPEC §16): a main session whose harness forks.
  // A harness that only forks whole conversations has Fork in the menu alone.
  const forksHere = view?.capabilities?.forkAt !== "end";
  const forks = !!view?.state && !!summary && canFork(summary, view.capabilities, view.state);
  const sides = !!view?.state && !!summary && canSideChat(summary, view.capabilities, view.state);
  const sideChats = useSideChats(runnerId, sessionId, sides || !!side);
  const forkBusy = view?.state ? forkRunning(view.state, view.capabilities) : false;
  const forkingHere = useForking(sessionId);
  const [streamingSetting] = useStreamingAnimationSetting();
  const loadedCount = view?.window?.messages.length ?? 0;
  const animateStreaming = shouldAnimateStreaming(streamingSetting, loadedCount);
  // The transcript's turn heads: what runs now, and models by the names the harness gives them.
  const turnRuns = !!view?.state && view.state.mode !== "terminal" && (view.state.status !== "idle" || view.state.requests.length > 0);
  const settings = view?.state ? [modelLabel(view.state.model, models?.models, view.state.modelResolved), view.state.effort && effortLabel(view.state.effort)].filter(Boolean).join(" · ") : undefined;
  const modelList = models?.models;
  // A tool card's ⋯ (Show changes, restore to its step): a main session with Diff, on a runner with steps, yours to change.
  const stepActions = useMemo(
    () =>
      runnerSteps && runnerGit && shellsHere && !viewOnly
        ? {
            show: (checkpointId: string, step: string) => {
              setStepWant((w) => ({ checkpointId, step, n: (w?.n ?? 0) + 1 }));
              showChangesRef.current("changes");
            },
            restored: () => {
              setCardRestores((n) => n + 1);
              bumpStepEpoch();
              return stepEpochRef.current;
            },
            epoch: stepEpoch,
          }
        : undefined,
    [runnerSteps, runnerGit, shellsHere, viewOnly, stepEpoch, bumpStepEpoch],
  );
  // A turn that starts: what a card restored is the agent's to read now, so its Undo goes (Diff keeps one).
  useEffect(() => {
    if (turnRuns) bumpStepEpoch();
  }, [turnRuns, bumpStepEpoch]);
  // A notice's action (a command's answer, SPEC §9 Commands): its button, and at once for this
  // page's own sends. Set below, once the session is open (the panels are defined there).
  const doAction = useRef<((msg: Msg) => void) | undefined>(undefined);
  const act = useCallback((msg: Msg) => doAction.current?.(msg), []);
  useEffect(() => onNoticeAction(k, act), [k, act]);
  const ctx = useMemo(
    () => ({
      runnerId,
      sessionId,
      projectPath: summary?.projectPath,
      streamingAnimation: animateStreaming,
      running: turnRuns,
      settings,
      modelName: (id: string) => modelList?.find((m) => m.resolved === id || m.id === id)?.label ?? id,
      ...(forks && forksHere ? { fork: { running: forkBusy, from: (messageId: string) => void forkSession(runnerId, sessionId, messageId) } } : {}),
      ...(stepActions ? { steps: stepActions } : {}),
      act,
      viewOnly,
    }),
    [runnerId, sessionId, summary?.projectPath, animateStreaming, forks, forksHere, forkBusy, turnRuns, settings, modelList, stepActions, viewOnly],
  );
  // The session's PR (SPEC §10 Git actions): its chip in the header, and the pane's Open PR.
  const prs = usePr(runnerId, sessionId, { enabled: runnerGitActions && !!summary && !summary.parentSessionId && !summary.sideOf, paneOpen: changes, status: view?.state?.status ?? "idle" });
  // The watching line's next wake time stays current.
  const now = useNow();

  if (!view?.window || !view.state || !summary) {
    if (wait && host)
      return (
        <PageFrame title={summary?.title}>
          <HostWaitPage host={host} wait={wait} />
        </PageFrame>
      );
    if (view?.error)
      return (
        <PageFrame title={summary?.title}>
          <EmptyState
            title="Can't open this session"
            description={runnerOnline === false ? "Its runner is offline. It opens here as soon as the runner is back." : view.error}
          />
        </PageFrame>
      );
    return (
      <PageFrame title={summary?.title}>
        <Spinner size="lg" label={runnerOnline === false ? "Waiting for the runner…" : "Opening…"} />
      </PageFrame>
    );
  }

  const state = view.state;
  const retry = state.retry;
  /** A side chat beside this session (SPEC §16a), asked `question`: the panel opens at once, on the fork once it's made. */
  const openSide = async (question: string) => {
    setPanel(null);
    setChanges(false);
    setSide({ opening: true, question });
    const mine = ++sideOpening.current;
    try {
      const r = await rpc(runnerId, "openSideChat", { sessionId, ...(question ? { question } : {}) });
      // Closed (or another opened) while it was made: it goes as a closed one does.
      if (sideOpening.current !== mine) return void rpc(runnerId, "closeSideChat", { sessionId: r.sessionId }).catch(() => {});
      setSideFor((cur) => (cur?.k === k && "opening" in cur.side ? { k, side: { id: r.sessionId } } : cur));
    } catch (e) {
      setSideFor((cur) => (cur?.k === k && "opening" in cur.side ? null : cur));
      failedSend(runnerId, sessionId, `Side chat failed: ${(e as Error).message}`);
    }
  };
  doAction.current = (msg) => {
    const a = msg.action;
    if (!a) return;
    const failed = (what: string) => failedSend(runnerId, sessionId, what);
    switch (a.kind) {
      case "diff":
        if (!runnerGit) return failed("This runner has no Diff. Update it to see the changes here.");
        return showChanges("changes", a.scope);
      case "usage":
        return navigate({ page: "usage" });
      case "sessions":
        return sessionsTarget(a.query, phoneSized()) === "home" ? navigate({ page: "home" }) : openSearch(a.query);
      case "login":
        location.hash = harnessLoginHref(runnerId, summary.harness);
        return;
      case "side":
        if (!sides) return failed("This session can't have side chats.");
        return void openSide(a.question ?? "");
      case "open":
        if (msg.link) openSession(runnerId, msg.link.sessionId);
        return;
      case "copy": {
        setActionResult(msg.id, "busy");
        const reply = view.window?.messages.find((m) => m.id === a.msgId);
        void copyTextOf(reply?.parts, a.parts, (i) => fetchFullPart((offset) => rpc(runnerId, "fullPart", { sessionId, msgId: a.msgId, part: i, offset })), reply?.partsBefore)
          .then((text) => (text ? copyText(text) : false))
          .then((ok) => setActionResult(msg.id, ok ? "done" : "failed"), () => setActionResult(msg.id, "failed"));
        return;
      }
      case "export":
        setActionResult(msg.id, "busy");
        void fetchExport((x) => rpc(runnerId, "exportTranscript", { sessionId, ...x }))
          .then(({ name, text }) => {
            download(name, text);
            setActionResult(msg.id, "done");
          })
          .catch((e) => {
            setActionResult(msg.id, "failed");
            failed(`The transcript didn't download: ${(e as Error).message}`);
          });
        return;
    }
  };
  /** One of its side chats again (a closed one comes back). */
  const reopenSide = (id: string) => {
    sideOpening.current++;
    setPanel(null);
    setChanges(false);
    setSide({ id });
    if (sideChats.find((c) => c.id === id)?.archived) void setArchived(runnerId, id, false, undefined, "reopened a side chat").catch(() => {});
  };
  /** Close: a turn it runs stops, then it's archived (the Side chats chip has it). */
  const closeSide = (id: string | undefined) => {
    sideOpening.current++;
    setSide(null);
    if (id) void rpc(runnerId, "closeSideChat", { sessionId: id }).catch((e) => failedSend(runnerId, sessionId, `Closing the side chat failed: ${(e as Error).message}`));
  };
  const inTerminal = state.mode === "terminal";
  const agent = AGENT_NAMES[summary.harness];
  // "waiting" (Claude waits on a request, in the dock above the composer) is busy too: Stop, not Send.
  const waiting = state.requests.length > 0;
  // Requests open with no turn running (they came back after a runner restart) are busy too:
  // Stop (Esc) closes them and leaves the session idle. In the terminal the TUI takes what you type
  // whenever: never busy for the composer (SPEC §9).
  // A message on its way counts too: the next one queues behind it, as it will once the runner says so.
  const sendingNow = pending.some((p) => p.status === "sending");
  const running = !inTerminal && (state.status === "running" || state.status === "waiting" || state.fallbackWaiting || waiting || sendingNow);

  const shared = view.capabilities?.terminal === "shared";
  /**
   * The agent's terminal: its TUI tab, asking first when the session is busy (SPEC §8). From the
   * panel's own tab, the question shows in the panel and the panel stays open on that tab.
   */
  /**
   * `type`: a TUI-only command from the "/" menu, typed there once it's up (SPEC §9 Commands);
   * `note`: what picking it says, shown over the terminal (the chat's box is covered).
   */
  const openTerminal = (stop = false, type?: TypeRequest, note?: string) => {
    setAsk(null);
    const handsOff = !shared && !inTerminal && !state.terminal;
    const q = handsOff && !stop ? handoffPrompt(state.status !== "idle" || waiting, state.queue.length, !!state.queueHeld && state.queueHeldBy !== "terminal") : null;
    if (q) return setAsk({ ...q, ...(type ? { type } : {}), ...(note ? { note } : {}) });
    // Already running (or on its way): just show it. A command to type attaches afresh, which types it.
    // (Shown again, it neither stops nor types again: those were its first attach's.)
    if (!stop && !type && (inTerminal || !!state.terminal || tui?.wantTui)) return setTui((t) => ({ ...(t ? tuiShown(t) : { shown: true, wantTui: true, nonce: 1 }), ...(note ? { note } : {}) }));
    setTui((t) => ({ shown: true, wantTui: true, stop, nonce: (t?.nonce ?? 0) + 1, ...(type ? { type } : {}), ...(note ? { note } : {}) }));
  };
  /** A project shell beside the chat (SPEC §8): the session stays live in Tether, nothing is handed over. */
  const openShell = sh.openShell;
  const panelShown = !!panel && !panel.hidden;
  // ❯_ opens a project shell beside the chat (SPEC §8); nothing is handed over. Open, it closes the
  // panel (or, on a phone where the panel is tucked behind the chat, shows it again).
  // A side chat has no terminal (SPEC §16a).
  const hasPanel = !summary.parentSessionId && !summary.sideOf;
  const toggleTerminal = () => {
    setAsk(null);
    if (panel) setPanel(panelShown ? null : { ...panel, hidden: false });
    else openShell();
  };
  /** Changes or Files beside the chat, in the terminal panel's place (one or the other). */
  /** `tab`: the one to show; none: the pane opens on the tab used last (kept per device). */
  /** `scope`: the scope to show (/rewind: the Turn scope); none: the one used last. */
  const showChanges = (tab?: "changes" | "files", scope?: DiffScope) => {
    setAsk(null);
    setPanel(null);
    // In the side chat's place too: tucked away (Side chats opens it again), not closed.
    setSide(null);
    setChanges(true);
    // Without one, no ask: a pane opening now shows its stored tab.
    setChangesWant((w) => (tab ? { tab, ...(scope ? { scope } : {}), n: (w?.n ?? 0) + 1 } : undefined));
  };
  showChangesRef.current = showChanges;
  panelKeys.current = (e) => {
    if (!hasPanel || e.altKey) return;
    const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    const k = e.key.toLowerCase();
    const terminal = (mod && !e.shiftKey && k === "j") || (e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "Backquote");
    const tab = mod && e.shiftKey ? (k === "g" ? "changes" : k === "e" ? "files" : undefined) : undefined;
    if (!terminal && !(tab && runnerGit)) return;
    e.preventDefault();
    if (terminal) {
      if (changes && !panelShown) setChanges(false);
      return toggleTerminal();
    }
    if (changes && changesTab === tab) return setChanges(false);
    showChanges(tab);
  };
  const terminalChip = hasPanel && (
    <button
      type="button"
      className="t-chip t-chip-term"
      aria-label="Terminal"
      aria-pressed={panelShown}
      title={`${panel ? "Terminal" : `A shell in this folder, beside the chat. ${agent} stays driven from here.`} (${isMac ? "⌘J" : "Ctrl+J"})`}
      onClick={toggleTerminal}
    >
      <CommandLineIcon aria-hidden />
      <span>Terminal</span>
    </button>
  );
  // Changes: the folder's git diff beside the chat, in the terminal panel's place.
  // A side chat is read-only and has no terminal (SPEC §16a): no Changes either.
  const changesChip = hasPanel && runnerGit && (
    <button
      type="button"
      className="t-chip t-chip-term t-chip-changes"
      aria-label="Diff"
      aria-pressed={changes}
      title={`${changes ? "Diff" : "This folder's git diff, beside the chat"} (${isMac ? "⌘⇧G" : "Ctrl+Shift+G"})`}
      // Closed: the pane as it was left (Changes or Files). Open on Files: to Changes. Open on Changes: closes.
      onClick={() => (!changes ? showChanges() : (setAsk(null), setChanges(false)))}
    >
      <DocumentTextIcon aria-hidden />
      <span>Diff</span>
    </button>
  );
  /**
   * The side panel's tab strip: a tab per project shell (×), + New shell, then Diff (as this runner
   * has it). The agent's own terminal isn't here: the ⋯ menu opens it in the main column.
   */
  const shellTabs: PanelTabItem[] = hasPanel ? sh.tabs : [];
  const panelTabs: PanelTabs = {
    items: [
      ...shellTabs,
      ...(runnerGit ? [{ key: "changes", id: "t-panel-tab-changes", label: "Diff", icon: DocumentTextIcon, pinned: true, selected: changes && !panel, onPick: () => showChanges("changes") } satisfies PanelTabItem] : []),
    ],
  };
  const isChild = !!summary.parentSessionId;
  const offline = !linkOpen ? "Reconnecting…" : runnerOnline === false ? (hostWaitText ?? "The runner is offline.") : undefined;
  const starting = !inTerminal && !isChild ? startRow({ state, pending, label: HARNESS_LABELS[summary.harness], hasMessages: view.window.messages.length > 0 }) : undefined;
  const empty = !running && !starting && !pending.length && view.window.messages.length === 0 && !view.window.hasOlder && (
    <div className="t-empty-session">
      <span className="t-empty-mark" aria-hidden="true">
        <HarnessGlyph harness={summary.harness} />
      </span>
      <h2>{isChild ? "Nothing here yet." : `What should ${agent} do?`}</h2>
      {!isChild && (
        <p>
          No messages yet. {HARNESS_LABELS[summary.harness]} works in <strong title={summary.projectPath}>{summary.projectPath}</strong>.
        </p>
      )}
    </div>
  );
  /** What the box sends, as the box says to (Composer's onSend): the ring's `/compact` goes this way too. */
  const sendTyped = async (kind: "send" | "steer" | "queue" | "stopSend" | "shell", text: string, list: Attachment[]) => {
    // `/btw <question>`: Tether's, never the harness's (SPEC §16a). Whatever the session does.
    const btw = btwQuestion(text, sides);
    if (btw !== undefined) return void openSide(btw);
    const attachments = list.length ? { attachments: list } : {};
    // A `!` command: runs now, whatever the agent does (SPEC §9 Shell commands).
    if (kind === "shell") return void (await rpc(runnerId, "runShell", { sessionId, command: text }));
    // Tagged: a command's answer with an action (Diff, Copy) is done on this page.
    const clientId = noteSent(sentHere());
    if (kind === "steer") await rpc(runnerId, "steer", { sessionId, text, clientId, ...attachments });
    else if (kind === "queue") await rpc(runnerId, "queue", { sessionId, text, clientId, ...attachments });
    else await rpc(runnerId, "send", { sessionId, text, clientId, ...attachments, ...(kind === "stopSend" ? { stop: true } : {}) });
    // It went: the review comments it carries are done (Changes pane).
    reviewSent(runnerId, sessionId, text);
  };
  // In the terminal a message waits in the queue (its own row): no pending copy.
  const sendTypedNow = inTerminal ? undefined : (kind: "send" | "stopSend", text: string, list: Attachment[]) => {
    const btw = btwQuestion(text, sides);
    if (btw !== undefined) return void openSide(btw);
    void sendPending(runnerId, sessionId, text, list, { stop: kind === "stopSend", sent: () => reviewSent(runnerId, sessionId, text) });
  };
  // The context ring compacts (web/src/compact.ts): `/compact` as if typed in the box now, so it shows
  // as typed (pending in the chat, or queued behind the turn) and each harness does its own.
  const canSteer = !!view.capabilities?.canSteer;
  const compactRing: CompactRing | undefined = canCompact(summary, view.capabilities, viewOnly) ? {
    after: inTerminal ? "Back to Tether" : running ? "this turn" : undefined,
    wait: compactWait({ disabled: offline ?? (state.terminal?.returning ? "Going back to Tether…" : undefined), queue: state.queue, pending }),
    go: () => compactNow({ running, canSteer, inTerminal }, { sendNow: sendTypedNow, send: sendTyped, failed: (m) => failedSend(runnerId, sessionId, m) }),
  } : undefined;
  const beside = isChild ? 0 : (state.backgroundSubagents ?? 0);
  // What it left running to wake it (background commands, monitors, scheduled wakeups): its turn
  // ending doesn't mean it's done.
  const watchers = isChild ? [] : (state.watching ?? []);
  const watchRow = watchers.length > 0 && !waiting && (
    <div className="t-inline-status t-watching-line" title={watchingDetail(watchers)} style={{ padding: "0 0 12px" }}>
      <Icon icon={EyeIcon} size="sm" /> {watchingLine(watchers, now)}
    </div>
  );
  const working = (running || beside > 0 || (isChild && waiting)) && (
    <div className="t-inline-status" style={{ padding: "8px 0 12px" }}>
      {waiting ? (
        <>Waiting for you below.</>
      ) : (
        <>
          {animateStreaming ? <Spinner size="sm" /> : <span className="t-css-spinner" aria-hidden />} {beside ? `Waiting for ${beside} background subagent${beside === 1 ? "" : "s"}…` : (runningStatus(view?.window?.messages ?? []) ?? (isChild ? "Working…" : `${agent} is working…`))}
        </>
      )}
    </div>
  );

  const terminalBar = inTerminal && (
    <div className={`t-term-banner${state.status === "waiting" ? " waiting" : ""}`} role="status">
      <span className="t-term-banner-text">
        {state.terminal?.returning
          ? "Going back to Tether…"
          : state.status === "waiting"
            ? `Needs you in the terminal${state.terminal?.attention ? `: ${state.terminal.attention}` : "."}`
            : `${HARNESS_LABELS[summary.harness]} is open in the terminal`}
      </span>
      {/* The chat is in front (the TUI's own view has these): back to it, or end it. */}
      {!state.terminal?.returning && <Button label={`Show ${HARNESS_LABELS[summary.harness]}`} size="sm" variant="secondary" onClick={() => openTerminal()} />}
      {!state.terminal?.returning && <Button label="Back to Tether" size="sm" variant="secondary" onClick={() => setAskBack(true)} />}
      {askBack && !state.terminal?.returning && (
        <div className="t-term-ask" role="group" aria-label="Back to Tether">
          <span>{backQuestion(HARNESS_LABELS[summary.harness], state.terminal?.background)}</span>
          <Button
            label="Close and go back"
            size="sm"
            variant="primary"
            onClick={() => {
              setAskBack(false);
              void rpc(runnerId, "endTerminal", { sessionId }).catch(() => {});
            }}
          />
          <Button label="Stay" size="sm" variant="ghost" onClick={() => setAskBack(false)} />
        </div>
      )}
    </div>
  );

  return (
    <SessionCtx.Provider value={ctx}>
      <div className={`t-session-split${panel || changes ? " with-terminal" : side ? " with-side" : ""}${tui?.shown ? " with-agent-term" : ""}${cover || (side && noRoom) ? " t-term-cover" : ""}`} ref={rootRef}>
      <div className="t-session">
        <SessionHeader runnerId={runnerId} session={summary} state={state} models={models} viewOnly={viewOnly} children={children} startedBy={startedBy} extra={<><PrChip lookup={prs.pr} />{terminalChip}{changesChip}{!isChild && <SessionMenu runnerId={runnerId} session={summary} state={state} canMove={!!view.capabilities?.move && !summary.sideOf} canFork={canFork(summary, view.capabilities, state)} onSideChat={sides ? () => void openSide("") : undefined} onTerminal={hasPanel && !tui?.shown ? () => openTerminal() : undefined} />}</>} sideChats={<SideChatChips chats={sideChats} onOpen={reopenSide} />} capabilities={view.capabilities} />
        {ask && (
          <div className="t-term-ask" role="group" aria-label="Open the terminal">
            <span>{ask.text}</span>
            <Button label={ask.confirm} size="sm" variant="primary" onClick={() => openTerminal(true, ask.type, ask.note)} />
            <Button label="Keep working" size="sm" variant="secondary" onClick={() => setAsk(null)} />
          </div>
        )}
        {tui?.shown ? (
          <TerminalPanel
            variant="agent"
            runnerId={runnerId}
            session={summary}
            state={state}
            cover={noRoom}
            tui={tui}
            setTui={setTui}
            shared={shared}
            onOpenTui={() => openTerminal()}
            onClose={() => setTui(tuiHidden)}
          />
        ) : <>
        <Transcript key={k} window={view.window} onOlder={() => loadOlder(runnerId, sessionId)} footer={
            <>
              <PendingSends runnerId={runnerId} sessionId={sessionId} list={pending} />
              {forkingHere && (
                <div className="t-inline-status" role="status" style={{ padding: "8px 0" }}>
                  {animateStreaming ? <Spinner size="sm" /> : <span className="t-css-spinner" aria-hidden />} Forking…
                </div>
              )}
              {inTerminal ? empty : starting ? <StartStatus row={starting} /> : working || (!watchRow && empty)}
              {!inTerminal && !starting && watchRow}
            </>
          } />
        {terminalBar}
        {panel?.hidden && (
          // A phone, the shell tucked behind the chat: one tap back to it.
          <button type="button" className="t-term-return" onClick={() => setPanel({ ...panel, hidden: false })}>
            <span aria-hidden>❯_</span> Back to the shell
          </button>
        )}
        {viewOnly ? (
          <div className="t-composer">
            <div className="t-composer-inner t-inline-status">View only: this runner is shared with you to read, not to send.</div>
          </div>
        ) : <>
        <RequestDock runnerId={runnerId} sessionId={sessionId} requests={state.requests} root={summary.projectPath} />
        {!isChild && <QueueList runnerId={runnerId} sessionId={sessionId} state={state} messages={view.window.messages} />}
        {!isChild && retry && (
          <RateLimitRetry
            retry={retry}
            offline={offline}
            onRetryNow={() => rpc(runnerId, "retryNow", { sessionId })}
            onCancel={() => rpc(runnerId, retry.extended ? "interrupt" : "cancelRetry", { sessionId })}
            onFailed={(message) => failedSend(runnerId, sessionId, message)}
          />
        )}
        {isChild && view.capabilities?.subagents.steer && state.mode === "live" ? (
          // A running subagent you can message (SPEC §6a): directly into its turn, or passed on by the
          // main agent ("via-parent"); either way it shows here as yours.
          <Composer
            ref={composer}
            draftKey={k}
            running
            steerOnly
            agent="The subagent"
            disabled={offline}
            uploadTo={{ runnerId, sessionId }}
            onSend={async (_kind, text, attachments) => {
              await rpc(runnerId, "steer", { sessionId, text, ...(attachments.length ? { attachments } : {}) });
            }}
            onStop={async () => {
              await rpc(runnerId, "interrupt", { sessionId });
            }}
            onFailed={(message) => failedSend(runnerId, sessionId, message)}
          />
        ) : isChild ? (
          <div className="t-composer">
            <div className="t-composer-inner t-inline-status">A subagent's transcript. It takes its instructions from the main session.</div>
          </div>
        ) : view.capabilities?.transcriptOnly ? (
          <div className="t-composer">
            <div className="t-composer-inner t-inline-status">{view.capabilities.transcriptOnly}</div>
          </div>
        ) : (
          <Composer
            ref={composer}
            draftKey={k}
            controls={<SessionControls runnerId={runnerId} session={summary} state={state} models={models} capabilities={view.capabilities} compact={compactRing} />}
            running={running}
            mainFree={beside > 0}
            waiting={waiting && state.status !== "running"}
            canSteer={canSteer}
            inTerminal={inTerminal}
            disabled={
              offline ??
              (state.terminal?.returning ? "Going back to Tether…" : undefined)
            }
            // While the TUI drives, a message waits in the queue for Back to Tether (SPEC §8).
            placeholder={inTerminal ? (state.queueHeld && state.queueHeldBy !== "terminal" ? "Joins the paused queue" : "Waits for Back to Tether") : undefined}
            agent={agent}
            uploadTo={{ runnerId, sessionId }}
            loadCommands={view.capabilities?.commands ? () => rpc(runnerId, "listCommands", { sessionId }).then((r) => (sides ? withBtw(r.commands) : r.commands)) : undefined}
            harnessLabel={HARNESS_LABELS[summary.harness]}
            // The harness's TUI-only command picked from the menu: its terminal opens (asking first
            // when busy, as ⋯ does) and the runner types it there (openTerminal's `type`).
            // Only one Tether types (`typed`) is typed; another just opens it (the box says to type it there).
            // What the box says goes over the terminal too, which covers the box.
            onTerminalCommand={hasPanel && view.capabilities?.terminal && runnerTypes ? (c) => openTerminal(false, c.typed ? typeRequest(`/${c.name}`) : undefined, opensTerminalHint(c, HARNESS_LABELS[summary.harness])) : undefined}
            // `/btw` takes a question, not files: refused with a note, nothing dropped.
            refuse={(text, files) => (files && btwQuestion(text, sides) !== undefined ? BTW_NO_FILES : undefined)}
            shell={summary.sideOf ? undefined : { folder: summary.projectPath, heldBy: state.restartWait ? "restartWait" : state.setup === "running" ? "setupRunning" : state.setup === "failed" ? "setup" : state.queueHeld ? state.queueHeldBy : undefined }}
            onSend={sendTyped}
            // Send later (SPEC §9 Scheduled sends): it waits in the queue for its time.
            onSchedule={async (at, text, list) => void (await rpc(runnerId, "queue", { sessionId, text, at, ...(list.length ? { attachments: list } : {}) }))}
            // In the terminal a message waits in the queue (its own row): no pending copy.
            sendNow={sendTypedNow}
            onStop={async () => {
              await rpc(runnerId, "interrupt", { sessionId });
            }}
            onFailed={(message) => failedSend(runnerId, sessionId, message)}
          />
        )}
        </>}
        </>}
      </div>
      {side && !panel && !changes && (
        <SideChatPanel
          runnerId={runnerId}
          side={side}
          sheet={noRoom}
          onClose={closeSide}
          // A sheet's Escape: tucked away, not closed (Side chats opens it again).
          onTuck={() => {
            setSide(null);
            composer.current?.focus();
          }}
          onBringBack={(text) => {
            putDraft(k, text);
            // Over the session (a phone): tucked away, not closed, so the box with the summary shows.
            if (noRoom) setSide(null);
            composer.current?.focus();
          }}
        />
      )}
      {panel && !cover && <PanelHandle />}
      {changes && !panel && !cover && <PanelHandle label="Resize changes" />}
      {changes && !panel && (
        <ChangesPane
          runnerId={runnerId}
          sessionId={sessionId}
          status={state.status}
          cover={cover}
          git={runnerGitActions ? prs : undefined}
          agentScope={agentScope} filesTab={runnerFiles}
          tabs={panelTabs}
          want={changesWant}
          onTab={setChangesTab}
          stepsOn={runnerSteps}
          wantStep={stepWant}
          reload={cardRestores}
          onRestored={bumpStepEpoch}
          onClose={() => setChanges(false)}
          onSent={() => {
            // On a phone the composer is under the pane: back to the chat with the message in the box.
            if (cover) setChanges(false);
            composer.current?.focus();
          }}
        />
      )}
      {panel && (
        <TerminalPanel
          variant="shells"
          runnerId={runnerId}
          projectPath={summary.projectPath}
          needsYou={state.requests.length > 0 || state.status === "waiting" || !!state.terminal?.attention}
          panel={panel}
          setPanel={setPanel}
          cover={cover}
          tabs={panelTabs}
          shells={sh.shells}
          shellsLoaded={sh.loaded}
          newShell={sh.newShell}
          shellGone={sh.shellGone}
          local={sh.local}
          error={sh.error}
          onClose={() => {
            setAsk(null);
            setPanel(null);
          }}
        />
      )}
      </div>
    </SessionCtx.Provider>
  );
}
