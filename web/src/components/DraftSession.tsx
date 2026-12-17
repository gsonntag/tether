// A new session before its first message (#/new/<runner>?path=…, SPEC §4): it looks like an empty
// session, with the runner and folder in its header (the folder's menu has the runner's projects, a
// typed path, Add project and the Workspace: this folder or a new worktree), and the agent, source,
// model, effort and mode as chips in the composer's bar. The first message creates the session
// (newSession.ts startSession) and goes with the normal send; the draft is then replaced by the
// session in the history, so Back doesn't come back here.

import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { DropdownMenu, DropdownMenuDivider, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem } from "@astryxdesign/core/DropdownMenu";
import { Icon } from "@astryxdesign/core/Icon";
import { Popover } from "@astryxdesign/core/Popover";
import { ArrowDownTrayIcon, CheckIcon, CommandLineIcon, EllipsisHorizontalIcon, FolderIcon, FolderOpenIcon, HomeIcon, PlusIcon, ServerIcon } from "@heroicons/react/24/outline";
import { ChevronDownIcon } from "@heroicons/react/16/solid";
import { isApiBilling, permissionModeLabel } from "../../../shared/labels";
import type { BillingSource, SourceChoices } from "../../../shared/credentials";
import type { ActiveClone, FolderCheck } from "../../../shared/protocol";
import type { WorkspaceInfo } from "../../../shared/worktree";
import { AGENT_NAMES, HARNESS_LABELS, type HarnessId, type ProjectInfo } from "../../../shared/transcript";
import { useAccountLabel } from "../accountLabel";
import { rpc } from "../connection";
import { draftCommand, draftHasMenu, draftMenu, draftSend } from "../draftCommands";
import { CHECK_DELAY_MS, folderBlocked } from "../folderCheck";
import { agentChoices, draftSettings, HARNESS_KEY, isNoFolder, NO_FOLDER, pickHarness, remembered, rememberStart, runnerFolder, runnerFolderKnown, startableHarnesses, startSession, tildePath, type Picks, type StartChoice, type StartDeps, type Staged } from "../newSession";
import { navigate, openDraft, openSession, replaceSession } from "../route";
import { SHELL_TAB } from "../terminal";
import { ago } from "../runners";
import { folderName } from "../sessionList";
import { failedSend, loadModels, loadProjects, modelListKey, sendPending, useStore, viewKey } from "../store";
import { CloneForm, FolderBrowser } from "./AddProject";
import { shortAccount, useSources } from "./BillingChip";
import { ChoiceMenu } from "./ChoiceMenu";
import { clearDraft, Composer, draftOf, putDraft } from "./Composer";
import { focusComposerOf, openShellOf, openTerminalOf } from "./SessionView";
import { TerminalPanel, type PanelState } from "./TerminalPanel";
import { useShells } from "./useShells";
import { useTermCover } from "./useTermCover";
import { PanelHandle } from "./WidthHandle";
import { HarnessGlyph } from "./SessionRow";
import { ShowSidebarButton } from "./SidebarToggle";
import { sourceModels } from "./SourcePicker";

/** The draft's message box: one for every draft, so what's typed stays while the runner or folder changes. */
export const DRAFT_KEY = "draft:new";
const NO_PROJECTS: ProjectInfo[] = [];
type Workspace = "folder" | "worktree";
/** What the runner says about a folder, for the folder it was asked about. */
function useFolderCheck(runnerId: string, path: string, enabled: boolean, delay = 0) {
  const [check, setCheck] = useState<{ for: string; c?: FolderCheck }>();
  const key = `${runnerId}\u0000${path}`;
  useEffect(() => {
    if (!enabled || !path.trim()) return;
    let gone = false;
    const t = setTimeout(() => {
      void rpc(runnerId, "checkFolder", { projectPath: path.trim() })
        .catch(() => undefined)
        .then((c) => !gone && setCheck({ for: key, c }));
    }, delay);
    return () => {
      gone = true;
      clearTimeout(t);
    };
  }, [key, enabled]);
  return check?.for === key ? { done: true, c: check.c } : { done: false, c: undefined };
}

/**
 * `embedded` (Home's quick start): only the runner and folder chips over the message box, the
 * runner and folder kept by `onPlace` instead of the address, and the session opens on top of Home.
 */
export function DraftSession({ runnerId, path: routePath, embedded = false, onPlace }: { runnerId: string; path?: string; embedded?: boolean; onPlace?: (runnerId: string, path: string) => void }) {
  const runners = useStore((s) => s.runners);
  const runner = runners.find((r) => r.id === runnerId);
  const online = runners.filter((r) => r.online);
  const linkOpen = useStore((s) => s.link === "open");
  const up = linkOpen && !!runner?.online;
  const projects = useStore((s) => s.projects[runnerId] ?? NO_PROJECTS);
  const listed = useStore((s) => s.projects[runnerId] !== undefined);
  // The runners whose projects were asked for (a failure counts: the folder then stays what it is).
  const [asked, setAsked] = useState<Record<string, true>>({});
  useEffect(() => {
    if (up) void loadProjects(runnerId).then(() => setAsked((a) => (a[runnerId] ? a : { ...a, [runnerId]: true })));
  }, [runnerId, up]);
  // The folder: the address's, else this runner's last or most recent (as its projects come in).
  const fallback = useMemo(() => runnerFolder(runnerId, { runners, projects: { [runnerId]: projects } }), [runnerId, runners, projects]);
  // No folder: the runner's home folder ("~"), with no folder check and no worktree.
  const noFolder = isNoFolder(routePath ?? fallback, runner?.userHome);
  const path = noFolder ? NO_FOLDER : (routePath ?? fallback);
  // Not the address's and not yet the runner's last word: its projects are still to come, and one may become it.
  const folderKnown = routePath !== undefined || !!asked[runnerId] || runnerFolderKnown(runnerId, { projects: { [runnerId]: listed ? projects : undefined } });
  const pathKey = `${runnerId}\u0000${path}`;

  // ---------- the agent and its settings ----------
  const harnesses = startableHarnesses(runner);
  const [picked, setPicked] = useState<HarnessId>(() => pickHarness([...harnesses, "claude", "codex", "antigravity", "opencode"]));
  const harness = pickHarness(harnesses, picked);
  const [picks, setPicks] = useState<Partial<Record<HarnessId, Picks>>>({});
  const cur: Picks = picks[harness] ?? remembered(harness);
  const setPick = (p: Partial<Picks>) => setPicks((x) => ({ ...x, [harness]: { ...cur, ...p } }));
  const models = useStore((s) => s.modelLists[modelListKey(runnerId, harness)]);
  useEffect(() => {
    if (up && !models) void loadModels(runnerId, harness);
  }, [runnerId, harness, up]);
  const { choices: sources, refresh: refreshSources } = useSources(runnerId, harness, true);
  const account = useAccountLabel(runnerId, harness, true);
  const sourceKey = `${runnerId}\u0000${harness}`;
  const [sourcePick, setSourcePick] = useState<{ for: string; source: BillingSource }>();
  // Antigravity has only its implicit subscription and no source switching.
  const pickerSources: SourceChoices | undefined = harness === "antigravity" && account.labels?.subscription && !sources?.options.length ? { options: [{ source: "subscription", billing: { kind: "plan", label: account.labels.subscription } }] } : sources;
  const source = (sourcePick?.for === sourceKey ? sourcePick.source : undefined) ?? pickerSources?.default ?? pickerSources?.options[0]?.source;
  const sourceOption = pickerSources?.options.find((o) => o.source === source);
  const s = draftSettings(harness, models, cur, sourceOption ? sourceModels(sourceOption) : undefined, source);

  // ---------- the folder ----------
  const check = useFolderCheck(runnerId, path, up && !noFolder);
  const [createFor, setCreateFor] = useState<string>();
  const createFolder = createFor === pathKey && check.c?.state === "missing";
  const existing = check.c?.state === "exists" ? check.c.path : undefined;
  const [ws, setWs] = useState<{ for: string; info?: WorkspaceInfo }>();
  useEffect(() => {
    if (!up || !existing) return;
    let gone = false;
    void rpc(runnerId, "workspaceInfo", { projectPath: existing })
      .then((info) => !gone && setWs({ for: pathKey, info }))
      .catch(() => !gone && setWs({ for: pathKey }));
    return () => void (gone = true);
  }, [pathKey, existing, up]);
  const wsInfo = ws?.for === pathKey ? ws.info : undefined;
  const [workspace, setWorkspace] = useState<Workspace>("folder");
  const [branch, setBranch] = useState("");
  useEffect(() => setBranch(""), [pathKey]);
  const inWorktree = workspace === "worktree" && !!wsInfo?.git;
  /** a worktree asked for on a folder not looked at yet: starting now would start in the folder itself */
  const wsPending = !noFolder && workspace === "worktree" && (!check.done || (!!existing && ws?.for !== pathKey));
  // A repo's setup runs before the first message, which its own TUI wouldn't wait for (SPEC §4).
  const noTerminal = inWorktree && !!wsInfo.setup;

  // ---------- shells, before the first message (SPEC §8) ----------
  // A folder's shells belong to the folder, so they're the session's once it starts there. They open
  // in the folder chosen, once it's known: not in the home folder a draft stands on until then.
  const [panel, setPanel] = useState<PanelState | null>(null);
  const panelNow = useRef(panel);
  panelNow.current = panel;
  const [row, setRow] = useState<HTMLDivElement | null>(null);
  const noRoom = useTermCover(row);
  const shellPath = !folderKnown ? undefined : noFolder ? runner?.userHome : existing;
  const sh = useShells({ runnerId, projectPath: embedded ? undefined : shellPath, enabled: up && !!panel, panel, setPanel });
  const canShell = !embedded && up && !!shellPath;
  // Another folder or runner: its shells aren't these. A panel in view follows the folder chosen (its
  // first shell, or a new one, once it's checked); the last folder's shells keep running there.
  const [follow, setFollow] = useState(false);
  useEffect(() => {
    if (panelNow.current && !panelNow.current.hidden) setFollow(true);
    setPanel(null);
  }, [runnerId, shellPath]);
  useEffect(() => {
    if (!follow || !canShell) return;
    setFollow(false);
    sh.openShell();
  }, [follow, canShell]);
  const toggleShell = () => {
    setFollow(false);
    if (panel) setPanel(panel.hidden ? { ...panel, hidden: false } : null);
    else sh.openShell();
  };
  useEffect(() => {
    if (!canShell) return;
    const key = (e: KeyboardEvent) => {
      const mac = /Mac|iPhone|iPad/.test(navigator.platform);
      const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      const terminal = (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "j") || (e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "Backquote");
      if (!terminal) return;
      e.preventDefault();
      toggleShell();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  });

  const [error, setError] = useState<string>();
  const creating = useRef(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => setError(undefined), [pathKey, harness]);

  const choose = (p: string, create = false) => {
    setError(undefined);
    if (create) setCreateFor(`${runnerId}\u0000${p}`);
    if (onPlace) onPlace(runnerId, p);
    else openDraft(runnerId, p, true);
  };
  const switchRunner = (id: string) => {
    if (id === runnerId) return;
    const p = runnerFolder(id, { runners, projects: useStore.getState().projects });
    if (onPlace) onPlace(id, p);
    else openDraft(id, p, true);
  };

  /**
   * Creates the session and sends `text` (`terminal`: starts in its TUI instead, the text left in
   * its box; `type`: a TUI-only command typed there once it's up). `over`: chips set just now (a
   * typed /plan), before the next render has them.
   */
  const start = async (text: string, staged: Staged[], terminal = false, o: { type?: string; over?: Partial<Picks> } = {}) => {
    if (creating.current) return;
    if (!up) throw new Error(linkOpen ? "This runner is offline. Pick another one above." : "Reconnecting… Try again in a moment.");
    if (Array.isArray(runner?.harnesses) && !runner.harnesses.some((h) => h.id === harness)) throw new Error(`${HARNESS_LABELS[harness]} isn't installed on ${runner.name || runnerId}. Install it there, or pick another agent or runner.`);
    creating.current = true;
    setBusy(true);
    setError(undefined);
    try {
      // Sent before the check came back: wait for it, so a missing folder still asks first.
      const checked = noFolder ? undefined : check.done ? check.c : await rpc(runnerId, "checkFolder", { projectPath: path }).catch(() => undefined);
      if (folderBlocked(checked, createFolder)) throw new Error(checked!.state === "missing" ? `${path} doesn't exist yet. Choose “Create this folder” in the folder menu above, or pick another folder.` : (checked!.error ?? "This folder can't be used."));
      if (wsPending) throw new Error("Still looking at this folder. Try again in a moment.");
      const choice: StartChoice = {
        runnerId,
        harness,
        projectPath: path,
        ...(s.model ? { model: s.model } : {}),
        ...(s.effort ? { effort: s.effort } : {}),
        permissionMode: o.over?.mode ?? s.mode,
        ...(source && sources ? { source } : {}),
        ...(createFolder ? { createFolder: true } : {}),
        // The branch shown is the branch made: the placeholder when nothing is typed.
        ...(inWorktree ? { worktree: { branch: branch.trim() || wsInfo.branch, ...(wsInfo.setupId !== undefined ? { expectSetup: wsInfo.setupId } : {}) } } : {}),
        ...(terminal && !noTerminal ? { terminal: true } : {}),
      };
      // The shell in front comes along (not into a new worktree: another folder). No folder's is the
      // home folder's, where that session runs.
      const keep = panel && !panel.hidden && !inWorktree && panel.tab !== SHELL_TAB ? panel.tab : undefined;
      await startSession(draftDeps(embedded, keep, o.type), choice, text, staged);
    } catch (e) {
      // The setup (or the branch) changed meanwhile: show what's there now.
      if (inWorktree && existing) void rpc(runnerId, "workspaceInfo", { projectPath: existing }).then((info) => setWs({ for: pathKey, info })).catch(() => {});
      throw e;
    } finally {
      creating.current = false;
      setBusy(false);
    }
  };
  const startInTerminal = () => {
    const text = draftOf(DRAFT_KEY).trim();
    void start(text, [], true).then(
      () => clearDraft(DRAFT_KEY),
      (e) => setError((e as Error).message),
    );
  };

  // The runner lists a folder's commands (and types a picked TUI-only one): the draft has a menu.
  const commandsUp = draftHasMenu({ up, folderCommands: runner?.folderCommands, noFolder, folderState: check.c?.state });
  const agent = AGENT_NAMES[harness];
  const runnerLabel = runner ? runner.name || runner.id : runnerId;
  const folderLabel = noFolder ? "No folder" : folderName(path) + (inWorktree ? " · new worktree" : "");
  // A runner that found no agent at all (it reports an empty list; an older one reports none): nothing to start.
  const noAgents = !!runner?.online && Array.isArray(runner.harnesses) && runner.harnesses.length === 0;
  const disabled = !linkOpen ? "Reconnecting…" : !runner?.online ? `${runnerLabel} is offline.` : noAgents ? `No coding agent is installed on ${runnerLabel}. Install Claude Code, Codex, Antigravity or OpenCode there, or pick another runner.` : undefined;
  const paid = !!sourceOption && isApiBilling(sourceOption.billing);
  // The owner (who sees account names) can sign in another Claude plan from the source menu.
  const addPlan = harness === "claude" && !!account.labels;
  const sourceLabel = (o: { source: BillingSource; billing: { label: string } }) => account.labels?.[o.source] || o.billing.label;

  const controls = (
    <div className={`t-chips t-controls${paid ? " t-paid-chips" : ""}`} data-testid="draft-settings">
      <ChoiceMenu
        name="Agent"
        value={harness}
        label={HARNESS_LABELS[harness]}
        choices={agentChoices(runner)}
        onPick={(h) => {
          setPicked(h as HarnessId);
          // Its own remembered settings, not what was picked for it earlier in this draft.
          setPicks((x) => {
            const next = { ...x };
            delete next[h as HarnessId];
            return next;
          });
          try {
            localStorage.setItem(HARNESS_KEY, h);
          } catch {}
        }}
      />
      {pickerSources && pickerSources.options.length > 0 && (
        pickerSources.options.length > 1 || addPlan ? (
          <DropdownMenu
            menuMaxHeight={420}
            onOpenChange={(o) => o && (refreshSources(), account.refresh())}
            renderTrigger={(p) => (
              <button type="button" className={`t-chip ${paid ? "t-paid-badge" : "t-chip-info t-usage-chip"} t-source-chip`} {...p} aria-label={`Source: ${sourceOption ? sourceLabel(sourceOption) : ""}`} title={sourceOption ? sourceLabel(sourceOption) : undefined}>
                <span className="t-chip-account">{sourceOption ? (account.entries?.[sourceOption.source]?.short || shortAccount(sourceLabel(sourceOption))) : "Source"}</span>
                <ChevronDownIcon aria-hidden />
              </button>
            )}
          >
            <DropdownMenuRadioGroup label="Source" value={source} onChange={(v) => setSourcePick({ for: sourceKey, source: v as BillingSource })}>
              {pickerSources.options.map((o) => (
                <DropdownMenuRadioItem key={o.source} value={o.source} label={sourceLabel(o)} description={isApiBilling(o.billing) ? "Billed per token" : undefined} />
              ))}
            </DropdownMenuRadioGroup>
            {addPlan && <DropdownMenuDivider />}
            {addPlan && <DropdownMenuItem label="Add Claude plan…" description="Sign in another Claude subscription" onClick={() => navigate({ page: "accounts" })} />}
          </DropdownMenu>
        ) : (
          sourceOption && (
            <span className={`t-chip ${paid ? "t-paid-badge" : "t-chip-info t-usage-chip"}`} title={sourceLabel(sourceOption)}>
              <span className="t-chip-account">{account.entries?.[sourceOption.source]?.short || shortAccount(sourceLabel(sourceOption))}</span>
            </span>
          )
        )
      )}
      <div className="t-chip-options">
        <ChoiceMenu
          name="Model"
          value={s.modelValue}
          label={s.modelText}
          customLabel={harness === "codex" && !s.deployments ? "Other model or deployment…" : undefined}
          choices={s.modelChoices}
          onOpen={() => (s.deployments ? refreshSources() : !models && up && void loadModels(runnerId, harness))}
          onPick={(model) => setPick({ model, custom: !s.deployments && !!models && !models.models.some((m) => m.id === model) })}
        />
        {s.efforts.length > 0 && <ChoiceMenu name="Effort" value={s.effort} label={s.effortText} choices={s.efforts} onPick={(effort) => setPick({ effort })} />}
        {s.modes.length > 0 && <ChoiceMenu name="Mode" value={s.mode} label={permissionModeLabel(s.mode)} choices={s.modes} onPick={(mode) => setPick({ mode })} />}
      </div>
    </div>
  );

  const where = (
    <>
      <RunnerChip runners={online} current={runnerId} label={runnerLabel} online={!!runner?.online} onPick={switchRunner} />
      <FolderPopover
        runnerId={runnerId}
        noFolder={noFolder}
        userHome={runner?.userHome}
        runnerLabel={runnerLabel}
        up={up}
        path={path}
        label={folderLabel}
        projects={projects}
        check={check.c}
        createFolder={createFolder}
        onCreateFolder={(on) => setCreateFor(on ? pathKey : undefined)}
        onChoose={choose}
        ws={wsInfo}
        workspace={workspace}
        onWorkspace={setWorkspace}
        branch={branch}
        onBranch={setBranch}
      />
    </>
  );
  const composer = (
    <Composer
      draftKey={DRAFT_KEY}
      running={false}
      agent={agent}
      disabled={disabled}
      placeholder={`Message ${agent} to start`}
      uploadTo={{ runnerId }}
      controls={controls}
      // The "/" menu (SPEC §9 Commands): the folder's, with no session (listFolderCommands; an
      // older runner: none). Tether's /model /effort /mode /plan set the chips here instead.
      loadCommands={commandsUp ? () => rpc(runnerId, "listFolderCommands", { harness, projectPath: path, ...(source && sources ? { source } : {}) }).then((r) => draftMenu(r.commands)) : undefined}
      commandsFor={`${runnerId}\u0000${harness}\u0000${path}\u0000${source ?? ""}`}
      harnessLabel={HARNESS_LABELS[harness]}
      // A TUI-only command Tether types: the session starts in the harness's terminal, which gets it
      // typed into its box. One it doesn't (Codex, OpenCode): nothing starts; the box says how.
      onTerminalCommand={
        commandsUp && !noTerminal && !busy && !disabled
          ? (c) => {
              if (!c.typed) return `Type /${c.name} in ${HARNESS_LABELS[harness]}'s terminal: start the session there (Start in ${HARNESS_LABELS[harness]}'s terminal), then type it.`;
              void start("", [], true, { type: `/${c.name}` }).catch((e) => setError((e as Error).message));
            }
          : undefined
      }
      answer={(t) => {
        const r = draftCommand(harness, t, s);
        // `/plan <text>` starts the session with its text (onSend).
        if (!r || r.then) return undefined;
        if (r.pick) setPick(r.pick);
        return { say: r.say, keep: r.warn };
      }}
      onSend={async (_kind, text, _attachments, staged) => {
        // `/plan <text>`: its text, in Plan mode (the chip set now, and the session started so).
        const go = draftSend(harness, text, s);
        if (go.over) setPick(go.over);
        await start(go.text, staged, false, go.over ? { over: go.over } : {});
      }}
      onStop={async () => {}}
      onFailed={setError}
    />
  );
  const missingNote = check.c?.state === "missing" && (
    <p className="t-draft-note">
      This folder doesn't exist yet.{" "}
      <button type="button" className="t-link" aria-pressed={createFolder} onClick={() => setCreateFor(createFolder ? undefined : pathKey)}>
        {createFolder ? "It will be created (undo)" : "Create this folder"}
      </button>
    </p>
  );

  if (embedded)
    return (
      <div className="t-home-start t-draft" data-testid="home-start">
        <div className="t-home-start-where t-header-context t-draft-where">{where}</div>
        {missingNote}
        {check.c?.error && check.c.state !== "missing" && <p className="t-draft-note error">{check.c.error}</p>}
        {error && (
          <div className="t-draft-error" role="alert">
            {error}
          </div>
        )}
        {composer}
      </div>
    );

  return (
    <div className={`t-session-split${panel ? " with-terminal" : ""}${panel && noRoom ? " t-term-cover" : ""}`} ref={setRow}>
      <div className="t-session t-draft">
        <div className="t-header">
          <div className="t-header-top">
            <ShowSidebarButton />
            <div className="t-header-heading">
              <span className="t-header-title">New session</span>
            </div>
            <div className="t-header-context t-draft-where">
              {where}
            </div>
            <div className="t-header-pin">
              {canShell && (
                <button
                  type="button"
                  className="t-chip t-chip-term"
                  aria-label="Terminal"
                  aria-pressed={!!panel && !panel.hidden}
                  title={`A shell in this folder, before you start (${/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘J" : "Ctrl+J"})`}
                  onClick={toggleShell}
                >
                  <CommandLineIcon aria-hidden />
                  <span>Terminal</span>
                </button>
              )}
              <DropdownMenu
                alignment="end"
                renderTrigger={(p) => (
                  <button type="button" className="t-chip t-chip-more" {...p} aria-label="New session options" title="More">
                    <EllipsisHorizontalIcon aria-hidden />
                  </button>
                )}
              >
                <DropdownMenuItem
                  label={`Start in ${HARNESS_LABELS[harness]}'s terminal`}
                  description={noTerminal ? "Not with this worktree: its setup runs first, and the terminal wouldn't wait for it." : "Its own interface, in the terminal panel. What you typed waits in the box."}
                  icon={<Icon icon={CommandLineIcon} size="sm" />}
                  isDisabled={noTerminal || busy || !!disabled}
                  onClick={startInTerminal}
                />
              </DropdownMenu>
            </div>
          </div>
        </div>
        <div className="t-scroll-wrap">
          <div className="t-scroll">
            <div className="t-track">
              <div className="t-empty-session">
                <span className="t-empty-mark" aria-hidden="true">
                  <HarnessGlyph harness={harness} />
                </span>
                <h2>What should {agent} do?</h2>
                <p>
                  {busy ? "Starting… " : ""}
                  {noFolder ? (
                    <>
                      {HARNESS_LABELS[harness]} will work in the home folder
                      {runner?.userHome ? (
                        <>
                          {" "}
                          (<strong title={runner.userHome}>{runner.userHome}</strong>)
                        </>
                      ) : null}
                    </>
                  ) : (
                    <>
                      {HARNESS_LABELS[harness]} will work in <strong title={path}>{path}</strong>
                    </>
                  )}
                  {inWorktree ? (
                    <>
                      , in a new worktree on <strong>{branch.trim() || wsInfo.branch}</strong>
                    </>
                  ) : null}
                  {online.length > 1 || runners.length > 1 ? ` on ${runnerLabel}` : ""}
                  {noFolder ? ", with no project folder." : "."}
                </p>
                {missingNote}
                {check.c?.error && check.c.state !== "missing" && <p className="t-draft-note error">{check.c.error}</p>}
              </div>
            </div>
          </div>
        </div>
        {error && (
          <div className="t-draft-error" role="alert">
            {error}
          </div>
        )}
        {composer}
      </div>
      {panel && !noRoom && <PanelHandle />}
      {panel && shellPath && (
        <TerminalPanel
          key={`${runnerId}\u0000${shellPath}`}
          variant="shells"
          runnerId={runnerId}
          projectPath={shellPath}
          panel={panel}
          setPanel={setPanel}
          cover={noRoom}
          tabs={{ items: sh.tabs }}
          shells={sh.shells}
          shellsLoaded={sh.loaded}
          newShell={sh.newShell}
          shellGone={sh.shellGone}
          local={sh.local}
          error={sh.error}
          onClose={() => setPanel(null)}
        />
      )}
    </div>
  );
}

/** How the draft starts a session for real (newSession.ts StartDeps). */
function draftDeps(embedded = false, shellTab?: string, type?: string): StartDeps {
  return {
    create: (runnerId, op, args) => rpc(runnerId, op, args as never),
    send: (runnerId, sessionId, text, attachments) => void sendPending(runnerId, sessionId, text, attachments),
    open: (runnerId, sessionId, { terminal }) => {
      if (terminal) openTerminalOf(runnerId, sessionId, type);
      else focusComposerOf(runnerId, sessionId);
      if (shellTab) openShellOf(runnerId, sessionId, shellTab);
      // From Home: on top of it, so Back comes back to Home. A draft page: in its place.
      if (embedded) openSession(runnerId, sessionId);
      else replaceSession(runnerId, sessionId);
    },
    keep: (runnerId, sessionId, text, why) => {
      const k = viewKey(runnerId, sessionId);
      if (text) putDraft(k, text);
      if (!why) return;
      // Said in its chat once it's open there.
      const say = () => {
        if (!useStore.getState().views[k]?.window) return false;
        off();
        failedSend(runnerId, sessionId, why);
        return true;
      };
      const off = useStore.subscribe(() => void say());
      setTimeout(off, 60_000);
    },
    remember: (c) => rememberStart({ runnerId: c.runnerId, folder: c.projectPath, harness: c.harness, mode: c.permissionMode, model: c.model, effort: c.effort }),
  };
}

/** The header's runner: a menu of the online runners when there are several. */
function RunnerChip({ runners, current, label, online, onPick }: { runners: { id: string; name?: string }[]; current: string; label: string; online: boolean; onPick: (id: string) => void }) {
  const text = (
    <>
      <Icon icon={ServerIcon} size="sm" />
      <span>{label}</span>
      {!online && <span className="t-draft-off">offline</span>}
    </>
  );
  if (runners.length < 2 && online) return runners.length ? <span className="t-header-where t-header-runner t-draft-runner-one" title={`Runner ${label}`}>{text}</span> : null;
  return (
    <DropdownMenu
      renderTrigger={(p) => (
        <button type="button" className="t-header-where t-header-runner t-where-chip" {...p} aria-label={`Runner: ${label}`} title={`Runner ${label}`}>
          {text}
          <ChevronDownIcon className="t-where-caret" aria-hidden />
        </button>
      )}
    >
      <DropdownMenuRadioGroup label="Runner" value={current} onChange={onPick}>
        {runners.map((r) => (
          <DropdownMenuRadioItem key={r.id} value={r.id} label={r.name || r.id} />
        ))}
      </DropdownMenuRadioGroup>
    </DropdownMenu>
  );
}

const looksLikePath = (q: string) => /^(~|\/|\.{1,2}\/)/.test(q);

/**
 * The header's folder, and its menu: the runner's projects (searchable), a typed path (checked by
 * the runner as it's typed; one that doesn't exist yet can be made), Add project (a folder on the
 * runner, or a clone), and the Workspace: this folder, or a new worktree on a branch (SPEC §4).
 */
function FolderPopover(props: {
  runnerId: string;
  runnerLabel: string;
  noFolder: boolean;
  userHome?: string;
  up: boolean;
  path: string;
  label: string;
  projects: ProjectInfo[];
  check?: FolderCheck;
  createFolder: boolean;
  onCreateFolder: (on: boolean) => void;
  onChoose: (path: string, create?: boolean) => void;
  ws?: WorkspaceInfo;
  workspace: Workspace;
  onWorkspace: (w: Workspace) => void;
  branch: string;
  onBranch: (b: string) => void;
}) {
  const { runnerId, path, projects, check, ws, workspace } = props;
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"list" | "browse" | "clone">("list");
  const [query, setQuery] = useState("");
  const q = query.trim();
  /** a clone still running from before (Add project opens on it) */
  const [resume, setResume] = useState<ActiveClone>();
  useEffect(() => {
    if (!open || !props.up) return;
    setView("list");
    setQuery("");
    let gone = false;
    // A runner too old to say: nothing to pick up.
    void rpc(runnerId, "activeClones", {})
      .then(({ clones }) => !gone && setResume(clones[0]))
      .catch(() => {});
    return () => void (gone = true);
  }, [open, runnerId]);
  const typed = useFolderCheck(runnerId, q, open && props.up && looksLikePath(q), CHECK_DELAY_MS);
  const shown = useMemo(() => {
    const lq = q.toLowerCase();
    const real = projects.filter((p) => !isNoFolder(p.path, props.userHome));
    return (lq ? real.filter((p) => p.path.toLowerCase().includes(lq) || p.name.toLowerCase().includes(lq)) : real).slice(0, 50);
  }, [projects, q, props.userHome]);
  const pick = (p: string, create = false, close = false) => {
    props.onChoose(p, create);
    setQuery("");
    setView("list");
    if (close) setOpen(false);
  };
  const useTyped = () => {
    if (!q) return;
    if (looksLikePath(q)) {
      if (!typed.done || folderBlocked(typed.c, true)) return;
      return pick(typed.c?.path ?? q, typed.c?.state === "missing", true);
    }
    if (shown[0]) pick(shown[0].path, false, true);
  };

  const list = (
    <>
      <div className="t-where-head">Folder on {props.runnerLabel}</div>
      <input
        className="t-search t-where-search"
        type="search"
        placeholder="Search projects, or type a path (~/code/app)"
        aria-label="Search projects or type a path"
        value={query}
        autoComplete="off"
        spellCheck={false}
        autoFocus
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          useTyped();
        }}
      />
      {q && looksLikePath(q) && (
        <button
          type="button"
          className="t-where-item t-where-typed"
          disabled={!typed.done || folderBlocked(typed.c, true)}
          onClick={useTyped}
        >
          <Icon icon={typed.c?.state === "missing" ? PlusIcon : FolderIcon} size="sm" />
          <span className="t-where-text">
            <span className="t-where-name">{typed.c?.state === "missing" ? `Create this folder: ${q}` : `Use ${q}`}</span>
            <span className={`t-where-sub${typed.c?.error && typed.c.state !== "missing" ? " error" : ""}`}>
              {!typed.done ? "Looking…" : typed.c?.state === "missing" ? "Doesn't exist yet: made when the session starts" : typed.c?.error ? typed.c.error : (typed.c?.path ?? q)}
            </span>
          </span>
        </button>
      )}
      <div className="t-where-list" role="listbox" aria-label="Projects">
        {!q && (
          <button type="button" role="option" aria-selected={props.noFolder} className="t-where-item" onClick={() => pick(NO_FOLDER, false, true)}>
            <Icon icon={HomeIcon} size="sm" />
            <span className="t-where-text">
              <span className="t-where-name">No folder</span>
              <span className="t-where-sub">Runs in your home folder (~)</span>
            </span>
            {props.noFolder && <Icon icon={CheckIcon} size="sm" />}
          </button>
        )}
        {shown.map((p) => (
          <button type="button" role="option" aria-selected={p.path === path} key={p.path} className="t-where-item" onClick={() => pick(p.path)} onDoubleClick={() => pick(p.path, false, true)}>
            <Icon icon={FolderIcon} size="sm" />
            <span className="t-where-text">
              <span className="t-where-name">{p.name || folderName(p.path)}</span>
              <span className="t-where-sub" title={p.path}>{tildePath(p.path, props.userHome)}</span>
            </span>
            {p.path === path && <Icon icon={CheckIcon} size="sm" />}
          </button>
        ))}
        {!shown.length && !looksLikePath(q) && <div className="t-where-empty">{q ? "No project matches. Type a path to use any folder." : "No projects yet. Type a path, or add one below."}</div>}
      </div>
      <div className="t-where-sep" />
      <button type="button" className="t-where-item" onClick={() => setView("browse")}>
        <Icon icon={FolderOpenIcon} size="sm" />
        <span className="t-where-name">Choose a folder on {props.runnerLabel}…</span>
      </button>
      <button type="button" className="t-where-item" onClick={() => setView("clone")}>
        <Icon icon={ArrowDownTrayIcon} size="sm" />
        <span className="t-where-name">{resume ? `Cloning ${resume.repo}…` : "Clone from GitHub…"}</span>
      </button>
      {!q && check && (check.state === "missing" || check.error) && (
        <>
          <div className="t-where-sep" />
          {check.state === "missing" ? (
            <button type="button" className="t-where-item" aria-pressed={props.createFolder} onClick={() => props.onCreateFolder(!props.createFolder)}>
              <Icon icon={props.createFolder ? CheckIcon : PlusIcon} size="sm" />
              <span className="t-where-text">
                <span className="t-where-name">Create this folder</span>
                <span className="t-where-sub">{path} doesn't exist yet</span>
              </span>
            </button>
          ) : (
            <div className="t-where-note error">{check.error}</div>
          )}
        </>
      )}
      {!q && ws?.git && (
        <>
          <div className="t-where-sep" />
          <div className="t-where-head" id="t-where-ws">
            Workspace
          </div>
          <div role="radiogroup" aria-labelledby="t-where-ws">
            {(
              [
                ["folder", "This folder", `In ${folderName(path)} itself`],
                ["worktree", "New worktree", `A new folder beside the repo, on a branch from ${ws.base}`],
              ] as const
            ).map(([id, name, sub]) => (
              <button type="button" role="radio" aria-checked={workspace === id} key={id} className="t-where-item" onClick={() => props.onWorkspace(id)}>
                <span className="t-where-radio" aria-hidden="true" data-on={workspace === id || undefined} />
                <span className="t-where-text">
                  <span className="t-where-name">{name}</span>
                  <span className="t-where-sub">{sub}</span>
                </span>
              </button>
            ))}
          </div>
          {workspace === "worktree" && (
            <div className="t-where-fields">
              <label className="t-where-field">
                <span className="t-where-label">Branch</span>
                <input className="t-search" placeholder={ws.branch} value={props.branch} autoComplete="off" spellCheck={false} onChange={(e) => props.onBranch(e.target.value)} onKeyDown={(e) => e.key === "Enter" && setOpen(false)} />
              </label>
              <span className="t-where-note">
                From {ws.base}
                {ws.remote ? `, fetched just before it's made (last fetched ${ws.fetchedAt ? ago(ws.fetchedAt) : "never"}; if the fetch fails, as last fetched)` : ""}.
                {ws.setup && !ws.setupText && (
                  <>
                    {" "}
                    Runs <code>{ws.setup}</code> there first; your first message waits for it.
                  </>
                )}
              </span>
              {ws.setupText && (
                <details className="t-where-setup">
                  <summary>Runs .tether/setup there first; your first message waits for it</summary>
                  <pre>
                    {ws.setupText}
                    {ws.setupTextCut ? "\n… (cut here: only the start is shown)" : ""}
                  </pre>
                </details>
              )}
            </div>
          )}
        </>
      )}
      <div className="t-where-actions">
        <Button label="Done" variant="secondary" size="sm" onClick={() => setOpen(false)} />
      </div>
    </>
  );
  const content = (
    <div className="t-where-pop">
      {view === "list" ? (
        list
      ) : (
        <>
          <div className="t-where-head">{view === "clone" ? "Clone from GitHub" : `A folder on ${props.runnerLabel}`}</div>
          {view === "clone" ? (
            <CloneForm key={resume?.cloneId ?? "new"} runnerId={runnerId} resume={resume} onCancel={() => setView("list")} onPick={(p) => (setResume(undefined), pick(p, false, true))} />
          ) : (
            <FolderBrowser runnerId={runnerId} onCancel={() => setView("list")} onPick={(p) => pick(p, false, true)} />
          )}
        </>
      )}
    </div>
  );
  return (
    <Popover content={content} isOpen={open} onOpenChange={setOpen} width={400} padding={0} label="Folder" placement="below" alignment="end">
      <button type="button" className="t-header-where t-header-folder t-where-chip" aria-label={props.noFolder ? "Folder: No folder" : `Folder: ${path}`} title={props.noFolder ? (props.userHome ?? "~") : path}>
        <Icon icon={props.noFolder ? HomeIcon : FolderIcon} size="sm" />
        <span>{props.label}</span>
        <ChevronDownIcon className="t-where-caret" aria-hidden />
      </button>
    </Popover>
  );
}
