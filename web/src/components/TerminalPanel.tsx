// Terminals (SPEC §8, §10). Two places, one component:
// - "shells": the project's shells in the side panel. The strip's tabs (SessionView's) are the
//   shells, + New shell and Diff; ❯_ opens it on a project shell, which keeps driving the agent.
//   In the Mac app, on an SSH host, this Mac's shells too (`local`): attached through the Local runner.
//   Beside the transcript when there's room (useTermCover); else full screen over it, as on a phone,
//   where Chat tucks the panel away (still attached).
// - "agent": the agent's own terminal UI (the ⋯ menu's "Open Claude Code in terminal") in the
//   session's main column, in place of the chat (Claude: a handoff, asked first when busy; Codex:
//   its TUI joins). Its Close shows the chat again while it keeps running.
// On touch a key bar and an input line stand in for the keys a phone keyboard lacks. Copy shows a
// terminal's text, scrollback included, where it can be selected natively.

import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { Button } from "@astryxdesign/core/Button";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Icon } from "@astryxdesign/core/Icon";
import { ArrowUpIcon, ChatBubbleLeftRightIcon, CommandLineIcon, DocumentDuplicateIcon } from "@heroicons/react/24/outline";
import type { ShellInfo } from "../../../shared/protocol";
import { AGENT_NAMES, HARNESS_LABELS, type LiveState, type SessionSummary } from "../../../shared/transcript";
import { rpc } from "../connection";
import { isApiBilling } from "../../../shared/labels";
import { costChip } from "../../../shared/costs";
import { KEYS, SHELL_TAB, tuiAttached, type TermStatus, type TypeRequest } from "../terminal";
import { raisesKeyboard, TermView, type TermViewHandle } from "./TermView";
import { useFitViewport } from "./useFitViewport";
import { PanelStrip, type PanelTabs } from "./PanelStrip";
import { panelShell, type LocalShells } from "./shellTabs";

export interface PanelState {
  /** the shell in front, or SHELL_TAB: the project's first shell, else a new one */
  tab: string;
  /** a phone showed the chat instead (Chat): the panel stays mounted, its terminals attached */
  hidden?: boolean;
}

/** The agent's own terminal UI, in the session's main column in place of the chat (SPEC §8). */
export interface TuiState {
  /** in the main column now (else the chat, with the TUI still running) */
  shown: boolean;
  /** mount the TUI's view: it hands the session over on its first attach */
  wantTui: boolean;
  /** stop a running turn on that first attach */
  stop?: boolean;
  /** a TUI-only command picked from the "/" menu: typed there once it's up (that first attach only; cleared once it attached) */
  type?: TypeRequest;
  /** what picking it says ("Type /doctor in Claude Code's terminal."), over the terminal until it's hidden: the chat's box is covered */
  note?: string;
  /** bumped to mount a fresh TUI view */
  nonce: number;
}

export { SHELL_TAB };

const touch = () => typeof matchMedia === "function" && (matchMedia("(pointer: coarse)").matches || matchMedia("(max-width: 767px)").matches);

/**
 * Back to Tether, asked every time (SPEC §8): Tether doesn't follow the TUI's turns, so it can't
 * tell whether one is still running.
 */
export const backQuestion = (harness: string, background?: boolean) => `Close ${harness} in the terminal? If it's still working, that turn stops and anything in its own input queue is lost.${background ? " Background shells stop too." : ""}`;

type Common = {
  runnerId: string;
  /** no room beside the transcript: a phone's keyboard rules (TermView) */
  cover: boolean;
  /** shells: close the panel; the agent's terminal: back to the chat (it keeps running) */
  onClose: () => void;
  /** an error from SessionView (listing, making or closing a shell) */
  error?: string;
};

/**
 * The project's shells, in the side panel: the strip's tabs (SessionView's) pick one; ❯_ opens it on
 * SHELL_TAB, which becomes the first shell, or a new one (once; a failure says why and stays).
 */
export type ShellsProps = Common & {
  variant: "shells";
  /** the folder the shells are in */
  projectPath: string;
  /** the session behind the panel waits on you (a phone's Chat shows a dot) */
  needsYou?: boolean;
  panel: PanelState;
  setPanel: Dispatch<SetStateAction<PanelState | null>>;
  shells: ShellInfo[];
  shellsLoaded: boolean;
  newShell: (auto?: boolean) => void;
  /** a shell ended (`exit` in it) */
  shellGone: (id: string) => void;
  tabs?: PanelTabs;
  /** this Mac's shells beside an SSH host's (the Mac app): their tabs attach through the Local runner */
  local?: LocalShells;
};

/** The agent's own terminal UI, in the main column (the ⋯ menu's "Open Claude Code in terminal"). */
export type AgentProps = Common & {
  variant: "agent";
  session: SessionSummary;
  state: LiveState;
  tui: TuiState;
  setTui: Dispatch<SetStateAction<TuiState | null>>;
  /** the harness's TUI joins the session beside Tether (capabilities.terminal "shared") rather than taking it over */
  shared: boolean;
  /** opens it again (asking first while a turn runs) */
  onOpenTui: () => void;
};

export function TerminalPanel(props: ShellsProps | AgentProps) {
  const { runnerId, cover, onClose } = props;
  // The agent's terminal has a session; the shells only a folder (a new session's draft has no session yet).
  const session = props.variant === "agent" ? props.session : undefined;
  const state = props.variant === "agent" ? props.state : undefined;
  const agentView = props.variant === "agent";
  const tab = agentView ? "tui" : props.panel.tab;
  const tabNow = useRef(tab);
  tabNow.current = tab;
  const [ownError, setError] = useState<string>();
  const error = ownError ?? props.error;
  const [askBack, setAskBack] = useState(false);
  const [line, setLine] = useState("");
  /** Copy: the terminal's text, scrollback included, shown where it can be selected */
  const [copy, setCopy] = useState<{ title: string; text: string; cut: boolean; /** Copy all: it worked, or it didn't (the text is left selected) */ copied?: boolean } | null>(null);
  const view = useRef<TermViewHandle>(null);
  const root = useRef<HTMLDivElement>(null);
  // On a phone the panel covers the screen: its key bar and line stay above the keyboard.
  useFitViewport(root);
  const tuiRuns = state?.mode === "terminal" || !!state?.terminal;
  const handoff = state?.mode === "terminal";
  const harness = session ? HARNESS_LABELS[session.harness] : "";
  const agent = session ? AGENT_NAMES[session.harness] : "";
  const showKeys = touch();
  const metered = !!state && isApiBilling(state.billing);
  const cost = costChip(state?.cost);

  // Asked while the TUI drove: moot once it doesn't (another device went back, it exited).
  useEffect(() => {
    if (!handoff) setAskBack(false);
  }, [handoff]);

  const shells = agentView ? [] : props.shells;
  /** Copy closes: the keys go back to the terminal (on a phone that would raise the keyboard). */
  const closeCopy = () => {
    setCopy(null);
    if (!raisesKeyboard(cover)) view.current?.focus();
  };
  // The shell in front, and the runner it attaches through: the session's, or for one of this Mac's the Local runner.
  const front = agentView ? undefined : panelShell(tab, runnerId, shells, props.local);
  const shell = front?.shell;
  const termRunner = front?.runnerId ?? runnerId;
  const call = async (p: Promise<unknown>) => {
    setError(undefined);
    try {
      await p;
    } catch (e) {
      setError((e as Error).message);
    }
  };

  // "Shell": the project's first shell, or a new one (once; a failure says why and stays).
  const autoTried = useRef(false);
  const shellsLoaded = !agentView && props.shellsLoaded;
  useEffect(() => {
    if (props.variant !== "shells" || tab !== SHELL_TAB || !shellsLoaded) return;
    if (shells[0]) return props.setPanel((p) => p && { ...p, tab: shells[0]!.id });
    if (autoTried.current) return;
    autoTried.current = true;
    props.newShell(true);
  }, [tab, shellsLoaded, shells]);

  // The Copy sheet belongs to the terminal it was made from: another tab closes it.
  useEffect(() => {
    setCopy(null);
    setError(undefined);
  }, [tab]);
  // Esc closes it.
  useEffect(() => {
    if (!copy) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && closeCopy();
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [!!copy]);

  const back = () => {
    setAskBack(false);
    // Back in Tether: the chat comes back in the main column once the TUI has gone (SessionView).
    if (session) void call(rpc(runnerId, "endTerminal", { sessionId: session.id }));
  };
  const onTuiStatus = (s: TermStatus) => {
    if (props.variant !== "agent") return;
    if (s === "ended") props.setTui((t) => t && { ...t, wantTui: false, stop: false, type: undefined });
    // Attached: Stop and the command were that first attach's. A view mounted again (the chat shown,
    // then the terminal) neither stops nor types again.
    else if (s === "open") props.setTui(tuiAttached);
  };
  const sendLine = () => {
    const text = line.trim() ? line : "";
    // An empty line is just Enter (confirming a choice in the TUI).
    if (!text) return view.current?.input("\r", true);
    setLine("");
    view.current?.line(text);
  };

  const returning = !!state?.terminal?.returning;
  // The line goes where the tab is: the TUI (when it runs and isn't asking) or the shell.
  const lineOff = agentView
    ? !tuiRuns
      ? `Open ${harness} first`
      : returning
        ? "Going back to Tether…"
        : undefined
    : !shell
      ? "That shell has closed"
      : undefined;
  const agentState = handoff ? "driving" : state?.terminal?.kind === "shared" ? "joined" : undefined;
  // The dock is behind the panel on a phone: Chat shows that something waits there.
  const needsYou = props.variant === "shells" ? !!props.needsYou : !!state && (state.requests.length > 0 || state.status === "waiting" || !!state.terminal?.attention);
  const title = agentView ? harness : front!.title;

  /** Copy: the text of the terminal in front (scrollback too), in a sheet where it can be selected. */
  const openCopy = () =>
    call(
      (async () => {
        const attachId = view.current?.attachId();
        if (!attachId) throw new Error("Nothing to copy: the terminal isn't attached yet.");
        const from = tab;
        const r = await rpc(termRunner, "terminalText", { attachId });
        // Another tab came forward meanwhile: this text is no longer what's in front.
        if (tabNow.current === from) setCopy({ title, text: r.text, cut: r.cut });
      })(),
    );
  const copyAll = async () => {
    if (!copy) return;
    let copied = true;
    try {
      await navigator.clipboard.writeText(copy.text);
    } catch {
      // No clipboard access (not a secure page): select it all, and the browser's copy takes it.
      const el = document.querySelector(".t-term-copytext");
      const range = document.createRange();
      if (el) range.selectNodeContents(el);
      const sel = getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      try {
        copied = document.execCommand("copy");
      } catch {
        copied = false;
      }
    }
    setCopy({ ...copy, copied });
  };

  const agentTab: PanelTabs = {
    items: [
      {
        key: "agent",
        label: harness,
        icon: CommandLineIcon,
        selected: true,
        onPick: () => {},
        className: `t-term-tab t-term-agent${agentState ? ` ${agentState}` : ""}`,
        extra: (
          <>
            {state?.terminal?.attention && <span className="t-dot waiting" aria-label="Needs you" />}
          </>
        ),
      },
    ],
  };

  return (
    <div
      className={agentView ? "t-term-panel t-agent-term" : `t-term-panel${props.panel.hidden ? " hidden" : ""}`}
      role="region"
      aria-label={agentView ? `${harness} in the terminal` : "Terminal"}
      ref={root}
    >
      <PanelStrip
        tabs={agentView ? agentTab : props.tabs}
        closeLabel={agentView ? "Show the chat" : "Close terminal panel"}
        closeTip={agentView ? `The chat (${harness} keeps running in the terminal)` : "Close (the terminal keeps running)"}
        onClose={onClose}
        actions={
          <>
          {agentView && handoff && (
            <Button
              label={returning ? "Going back…" : "Back to Tether"}
              size="sm"
              variant="secondary"
              isDisabled={returning}
              onClick={() => setAskBack(true)}
            />
          )}
          {agentView && !handoff && state?.terminal?.kind === "shared" && (
            // A shared TUI (SPEC §8): quitting it leaves Tether driving, as it was all along.
            <Button label={returning ? "Quitting…" : `Quit ${harness}`} size="sm" variant="secondary" isDisabled={returning} onClick={() => back()} />
          )}
          <IconButton
            label="Copy text"
            tooltip="Copy: this terminal's text, scrollback included (or drag to select and copy)"
            size="sm"
            variant="ghost"
            icon={<Icon icon={DocumentDuplicateIcon} />}
            onClick={() => void openCopy()}
          />
          {!agentView && cover && (
            // Over the chat: the chat, with the terminal kept as it is behind it.
            <span className="t-term-chat">
              <Button label="Chat" size="sm" variant="secondary" icon={<Icon icon={ChatBubbleLeftRightIcon} size="sm" />} onClick={() => props.setPanel((p) => p && { ...p, hidden: true })} />
              {needsYou && <span className="t-dot waiting" role="img" aria-label="Needs you" />}
            </span>
          )}
          </>
        }
      />
      {metered && <div className="t-term-api-badge"><strong>{state!.billing!.label}</strong><span title={cost.detail}>{cost.text}</span></div>}
      {agentView && (!state?.billing || state?.billing.kind === "unknown") && <div className="t-inline-status">Billing unknown</div>}
      {props.variant === "agent" && props.tui.note && <div className="t-inline-status t-term-note" role="status">{props.tui.note}</div>}
      {askBack && (
        <div className="t-term-ask" role="group" aria-label="Back to Tether">
          <span>{backQuestion(harness, state?.terminal?.background)}</span>
          <Button label="Close and go back" size="sm" variant="primary" onClick={() => back()} />
          <Button label="Stay" size="sm" variant="ghost" onClick={() => setAskBack(false)} />
        </div>
      )}
      {error && <div className="t-inline-status error t-term-error">{error}</div>}
      <div className="t-term-main">
        <div className="t-term-body">
          {props.variant === "agent" ? (
            tuiRuns || props.tui.wantTui ? (
              <TermView
                key={`tui-${props.tui.nonce}`}
                cover={cover}
                ref={view}
                runnerId={runnerId}
                target={{ sessionId: props.session.id }}
                stop={props.tui.stop}
                type={props.tui.type}
                onStatus={onTuiStatus}
                onError={(m) => {
                  setError(m);
                  props.setTui((t) => t && { ...t, wantTui: false, stop: false, type: undefined });
                }}
              />
            ) : (
              <div className="t-term-empty">
                <span>{agent} isn't open in the terminal.</span>
                <span className="t-term-empty-more">
                  {props.shared
                    ? `${harness}'s own terminal UI joins this session beside Tether. Both can drive ${agent}.`
                    : `${agent} moves to ${harness}'s own terminal UI until you go Back to Tether; the chat follows along.`}
                </span>
                <Button label={`Open ${harness}`} variant="primary" onClick={props.onOpenTui} />
              </div>
            )
          ) : tab === SHELL_TAB ? (
            <div className="t-term-empty">
              <span>Opening a shell…</span>
            </div>
          ) : shell ? (
            <TermView
              key={tab}
              ref={view}
              runnerId={termRunner}
              cover={cover}
              target={{ shellId: shell.id }}
              onStatus={(st) => st === "ended" && (front!.local ? props.local?.shellGone(shell.id) : props.shellGone(shell.id))}
            />
          ) : (
            <div className="t-term-empty">
              <span>That shell has closed.</span>
            </div>
          )}
          {copy && (
            <div className="t-term-copy" role="dialog" aria-label={`Copy from ${copy.title}`}>
              <div className="t-term-copy-head">
                <span className="t-term-copy-title">Copy text · {copy.title}</span>
                <span className="t-term-copy-note">{copy.cut ? "The newest text (older lines left out). Select some, or" : "Select some, or"}</span>
                <Button label={copy.copied === undefined ? "Copy all" : copy.copied ? "Copied" : "Couldn't copy: selected"} size="sm" variant="primary" onClick={() => void copyAll()} />
                <Button label="Done" size="sm" variant="secondary" onClick={closeCopy} />
              </div>
              <pre
                className="t-term-copytext"
                tabIndex={0}
                ref={(el) => {
                  // Opens at the end, where the newest lines are.
                  if (el && !el.dataset.placed) {
                    el.dataset.placed = "1";
                    el.scrollTop = el.scrollHeight;
                  }
                }}
              >
                {copy.text}
              </pre>
            </div>
          )}
        </div>
      </div>
      {showKeys && (
        <div className="t-term-phone">
          <div className="t-keybar" role="toolbar" aria-label="Keys">
            {KEYS.map((k) => (
              <button
                key={k.aria}
                type="button"
                className="t-key"
                aria-label={k.aria}
                // Keeps the keyboard up (the terminal keeps focus) with a mouse; a tap is never
                // cancelled (iOS Safari would drop the click).
                onMouseDown={(e) => e.preventDefault()}
                disabled={!!copy}
                // Scrolled back, a key is still for the program, Esc included (it stops a turn).
                onClick={() => view.current?.input(k.data, true)}
              >
                {k.label}
              </button>
            ))}
          </div>
          <div className="t-term-line">
            <input
              className="t-input"
              aria-label="Type a line"
              placeholder={lineOff ?? (agentView ? `Message ${agent} in the terminal` : "A command for this shell")}
              disabled={!!lineOff || !!copy}
              value={line}
              enterKeyHint="send"
              autoCapitalize="off"
              autoCorrect="off"
              onChange={(e) => setLine(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  sendLine();
                }
              }}
            />
            <IconButton label="Send line" variant="primary" isDisabled={!!lineOff || !!copy} icon={<Icon icon={ArrowUpIcon} />} onClick={() => sendLine()} />
          </div>
        </div>
      )}
    </div>
  );
}
