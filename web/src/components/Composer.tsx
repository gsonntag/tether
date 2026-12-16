// The message box (SPEC §9). Desktop: Enter sends (steers into a running turn when the harness can,
// else queues), Tab queues, ⌘/Ctrl+Enter stops the turn and sends now, Shift+Enter is a newline,
// Esc on an empty box stops. Phones (coarse pointer): Enter is a newline and the buttons send; the
// menu beside the button has Queue and Stop and send now. Files attach by paste, drop, the paperclip
// or (phones) the camera; they upload to the runner first and go with the message.
//
// Send later (SPEC §9 Scheduled sends): in the send menu (and Alt+Enter), a time picker above the
// box; the message waits in the queue for its time.
//
// Text starting with ! is a shell command (SPEC §9 Shell commands): the box turns into a shell
// prompt, and Enter (or Run) runs it now on the runner, even mid-turn; its output then goes to the
// agent through the queue. The ❯ toggle adds or removes the ! (the way in on a phone).

import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { DropdownMenu, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { ArrowUpIcon, ChevronDownIcon, StopIcon } from "@heroicons/react/24/solid";
import { ClockIcon, CommandLineIcon, PaperClipIcon, PlusIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { formatSize, isImageType, type Attachment } from "../../../shared/attachments";
import { ATTACH_MAX } from "../../../shared/limits";
import { menuGroups, menuPick, menuQuery, type HarnessCommand } from "../../../shared/commands";
import { terminalPick } from "../terminalPick";
import { CommandMenu } from "./CommandMenu";
import { composerMode, isShellText, shellWhen, keyAction, primaryAction, shellCommand, toggleShell, type ComposerAction } from "../composerKeys";
import { prepare, upload } from "../upload";
import type { Staged } from "../newSession";
import { withMention } from "../files";
import { SendLater } from "./SendLater";

export interface ComposerHandle {
  focus(): void;
}

const coarse = () => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

/** A file in the box: uploading, uploaded, or failed. */
interface Pending {
  key: string;
  name: string;
  size: number;
  mimeType: string;
  preview?: string;
  progress: number;
  attachment?: Attachment;
  /** ready to upload once there's a session (a draft's: uploadTo without a session) */
  staged?: Staged;
  error?: string;
}

const drafts = new Map<string, string>();
const draftListeners = new Set<(key: string, text: string, focus: boolean) => void>();

/** Puts text in a session's message box (appended to what's there), e.g. an edit that missed its message. */
export function putDraft(key: string, text: string) {
  const had = drafts.get(key);
  const next = had?.trim() ? `${had.trimEnd()}\n\n${text}` : text;
  drafts.set(key, next);
  draftListeners.forEach((f) => f(key, next, true));
}
/** Adds `@path` to a session's message box on its last line (the Files tab's Mention); `focus`: the box takes focus. */
export function putMention(key: string, mention: string, focus: boolean) {
  const next = withMention(drafts.get(key) ?? "", mention);
  drafts.set(key, next);
  draftListeners.forEach((f) => f(key, next, focus));
}
/** What's in a session's message box now (this page). */
export const draftOf = (key: string) => drafts.get(key) ?? "";
/** Empties a message box (its text; files stay), e.g. a draft whose text went to the session it started. */
export function clearDraft(key: string) {
  drafts.delete(key);
  draftListeners.forEach((f) => f(key, "", false));
}
const draftFiles = new Map<string, Pending[]>();

export type SendKind = "send" | "steer" | "queue" | "stopSend" | "shell" | "later";

export const Composer = forwardRef<
  ComposerHandle,
  {
    draftKey: string;
    running: boolean;
    waiting?: boolean;
    disabled?: string;
    placeholder?: string;
    /** only background subagents run: the main agent takes a message as usual */
    mainFree?: boolean;
    /** who works: "Claude is working…" */
    agent?: string;
    /** a message can go into the running turn */
    canSteer?: boolean;
    /** only steering (a subagent): no queue, no stop-and-send */
    steerOnly?: boolean;
    /** the harness's TUI drives: what's typed goes there */
    inTerminal?: boolean;
    /** where attachments upload (none: no attaching); no session yet (a draft): kept here, uploaded by onSend's `staged` */
    uploadTo?: { runnerId: string; sessionId?: string };
    /** `!` commands run here (none: no shell mode): the folder they run in, for the hint */
    shell?: { folder: string; heldBy?: string };
    /** the session's commands and skills (none: no menu) */
    loadCommands?: () => Promise<HarnessCommand[]>;
    /** what the list is for beyond the box (a draft's runner, harness, folder and source): another reloads it */
    commandsFor?: string;
    /** the harness's name, the menu's header over its own commands ("Claude Code") */
    harnessLabel?: string;
    /**
     * A terminal-only command picked from the menu (class C, `terminal: "opens"`): open the harness's
     * terminal, and type it into its box where Tether types (`typed`). None: no terminal here, and
     * the menu says those need it. A string back: what to say under the box instead of the usual.
     */
    onTerminalCommand?: (c: HarnessCommand) => string | void;
    /** why this can't go as it is (said under the box, which keeps it), else undefined */
    refuse?: (text: string, files: number) => string | undefined;
    /**
     * A command the page answers itself (a draft's /plan, /model): what to say under the box, and
     * whether the box keeps the text (it didn't take); nothing is sent. Undefined: it goes on.
     */
    answer?: (text: string) => { say: string; keep?: boolean } | undefined;
    onSend: (kind: Exclude<SendKind, "later">, text: string, attachments: Attachment[], staged: Staged[]) => Promise<void>;
    /** Send later: queues the message for `at` (ms). None: no Send later. */
    onSchedule?: (at: number, text: string, attachments: Attachment[]) => Promise<void>;
    /**
     * Send and Stop and send now, optimistically: the box clears at once and the message shows in
     * the chat as pending (store.ts sendPending), which handles a failure itself. None: onSend, the
     * box keeping the text until the runner answers.
     */
    sendNow?: (kind: "send" | "stopSend", text: string, attachments: Attachment[]) => void;
    onStop: () => Promise<void>;
    /** a send or Stop failed: the chat shows it */
    onFailed: (message: string) => void;
    /** the session's settings, as chips in the bar beside Send (SessionHeader.tsx SessionControls) */
    controls?: React.ReactNode;
  }
>(function Composer({ controls, draftKey, running, waiting, disabled, placeholder, mainFree = false, agent = "Claude", canSteer = false, steerOnly = false, inTerminal = false, uploadTo, shell, loadCommands, commandsFor = "", harnessLabel, onTerminalCommand, refuse, answer, onSend, onSchedule, sendNow, onStop, onFailed }, ref) {
  const [text, setText] = useState(() => drafts.get(draftKey) ?? "");
  const [files, setFilesState] = useState<Pending[]>(() => draftFiles.get(draftKey) ?? []);
  const [busy, setBusy] = useState(false);
  /** a note about what's in the box, not a failure (those go to the chat): shown under it */
  const [hint, setHint] = useState<string>();
  const [drag, setDrag] = useState(false);
  /** the Send later picker is open */
  const [later, setLater] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const keyRef = useRef(draftKey);
  keyRef.current = draftKey;
  const textRef = useRef(text);
  textRef.current = text;
  useImperativeHandle(ref, () => ({ focus: () => box.current?.focus() }));
  useEffect(() => {
    const f = (key: string, t: string, focus: boolean) => {
      if (key !== keyRef.current) return;
      setText(t);
      if (focus) box.current?.focus();
    };
    draftListeners.add(f);
    return () => void draftListeners.delete(f);
  }, []);

  const [forKey, setForKey] = useState(draftKey);
  if (forKey !== draftKey) {
    setForKey(draftKey);
    setText(drafts.get(draftKey) ?? "");
    setFilesState(draftFiles.get(draftKey) ?? []);
    setHint(undefined);
    setLater(false);
  }

  /** Files belong to the draft they were attached in, even if the view moved on meanwhile. */
  const updateFiles = (key: string, f: (list: Pending[]) => Pending[]) => {
    const next = f(draftFiles.get(key) ?? []);
    if (next.length) draftFiles.set(key, next);
    else draftFiles.delete(key);
    if (keyRef.current === key) setFilesState(next);
  };

  // Grow with the text (up to the CSS max-height).
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    // The row holds its height while the box is collapsed to measure: otherwise the transcript above
    // grows for that moment, the browser clamps its scrollTop, and a view at the bottom falls behind
    // by the draft's height on every keystroke with no resize left to bring it back.
    const row = el.parentElement!;
    row.style.height = `${row.offsetHeight}px`;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`;
    row.style.height = "";
  }, [text]);

  const change = (v: string) => {
    setText(v);
    if (v) drafts.set(draftKey, v);
    else drafts.delete(draftKey);
  };

  const addFiles = (list: File[]) => {
    if (!uploadTo || !list.length) return;
    const key = draftKey;
    const to = uploadTo;
    const room = ATTACH_MAX - (draftFiles.get(key)?.length ?? 0);
    if (list.length > room) setHint(`At most ${ATTACH_MAX} files on one message.`);
    for (const file of list.slice(0, Math.max(0, room))) {
      const p: Pending = { key: crypto.randomUUID(), name: file.name || "file", size: file.size, mimeType: file.type, progress: 0, ...(isImageType(file.type) ? { preview: URL.createObjectURL(file) } : {}) };
      updateFiles(key, (l) => [...l, p]);
      const patch = (x: Partial<Pending>) => updateFiles(key, (l) => l.map((y) => (y.key === p.key ? { ...y, ...x } : y)));
      void (async () => {
        try {
          const prepared = await prepare(file);
          patch({ name: prepared.name, size: prepared.blob.size, mimeType: prepared.mimeType });
          if (!to.sessionId) return patch({ staged: { upload: (runnerId, sessionId) => upload(runnerId, sessionId, prepared, () => {}) }, progress: 1 });
          const attachment = await upload(to.runnerId, to.sessionId, prepared, (progress) => patch({ progress }));
          patch({ attachment, progress: 1 });
        } catch (e) {
          patch({ error: (e as Error).message });
        }
      })();
    }
  };

  const removeFile = (k: string) =>
    updateFiles(draftKey, (l) => {
      const f = l.find((x) => x.key === k);
      if (f?.preview) URL.revokeObjectURL(f.preview);
      return l.filter((x) => x.key !== k);
    });

  const shellOn = !!shell && !steerOnly && isShellText(text);
  const phone = coarse();
  // A narrow box (a side panel open, a small window): attaching and the shell prompt fold into "+",
  // as on a phone, so the settings keep one line.
  const inner = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const el = inner.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => setNarrow((e?.contentRect.width ?? Infinity) < NARROW_PX));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const folded = phone || narrow;
  const mode = steerOnly ? "steer" : composerMode({ running, canSteer, inTerminal, shell: shellOn });
  const uploading = files.some((f) => !f.attachment && !f.staged && !f.error);
  const ready = files.filter((f) => f.attachment).map((f) => f.attachment!);
  const staged = files.filter((f) => f.staged).map((f) => f.staged!);
  const hasContent = !!text.trim() || ready.length > 0 || staged.length > 0;

  // The menu of commands: open while the box holds only "/" and a name. Read from the harness each
  // time it opens, so it's what the session has now.
  const query = loadCommands && !steerOnly ? menuQuery(text) : undefined;
  const asking = query !== undefined;
  const [commands, setCommands] = useState<{ key: string; list: HarnessCommand[] }>();
  const [menuClosed, setMenuClosed] = useState(false);
  const [active, setActive] = useState(0);
  const loadRef = useRef(loadCommands);
  loadRef.current = loadCommands;
  const listKey = `${draftKey}\u0000${commandsFor}`;
  useEffect(() => {
    if (!asking) return setMenuClosed(false);
    const key = listKey;
    let gone = false;
    loadRef.current?.().then(
      (list) => void (!gone && setCommands({ key, list })),
      () => {},
    );
    return () => void (gone = true);
  }, [asking, listKey]);
  // In sections (Tether's own, the harness's, skills, custom), starting on the best match.
  const groups = asking && !menuClosed && commands?.key === listKey ? menuGroups(commands.list, query!) : undefined;
  const matches = groups?.items ?? [];
  useEffect(() => setActive(groups?.active ?? 0), [query, commands]);
  const menuOpen = matches.length > 0;
  const current = matches[Math.min(active, matches.length - 1)];

  /** A pick: the command goes in the box, or (Enter on one that takes nothing) out. */
  const pick = (c: HarnessCommand, key: "Enter" | "Tab" | "tap") => {
    const how = menuPick(c, text, key);
    // The harness's terminal does it: opened and typed there (C), or only said (D, or no terminal here).
    if (how === "terminal" || how === "needs") {
      setMenuClosed(true);
      change("");
      // What happened says so under the box: typed there for you to press Enter, for you to type, or needs it.
      return setHint(terminalPick(c, how, harnessLabel ?? agent, onTerminalCommand));
    }
    if (how === "send") {
      setMenuClosed(true);
      return act(primaryAction(mode));
    }
    if (!c.args) setMenuClosed(true);
    change(`/${c.name}${c.args ? " " : ""}`);
    box.current?.focus();
  };

  /** A `!` command: runs now; only the text is cleared (files stay for the next message). */
  const run = async () => {
    const command = shellCommand(text);
    if (busy || disabled) return;
    if (!command) return setHint("Type a command after the !.");
    setBusy(true);
    setHint(undefined);
    const key = draftKey;
    const sentText = text;
    try {
      await onSend("shell", command, [], []);
      // Typed on during the send: what was sent goes, what follows it stays.
      const rest = (cur: string | undefined) => (cur === undefined ? undefined : cur.startsWith(sentText) ? cur.slice(sentText.length).replace(/^\s+/, "") : cur);
      const left = rest(drafts.get(key));
      if (left) drafts.set(key, left);
      else drafts.delete(key);
      if (keyRef.current === key) {
        const now = rest(textRef.current) ?? "";
        if (now !== textRef.current) setText(now);
      }
    } catch (e) {
      onFailed((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const toggle = () => {
    change(toggleShell(text));
    box.current?.focus();
  };

  const go = async (kind: SendKind, at?: number) => {
    if (kind === "shell") return run();
    const t = text.trim();
    if ((!t && !ready.length && !staged.length) || busy || disabled) return;
    if (uploading) return setHint("Wait for the files to finish uploading.");
    if (kind === "later" && (at === undefined || !onSchedule)) return setLater(true);
    const refused = refuse?.(t, ready.length);
    if (refused) return setHint(refused);
    const answered = kind !== "steer" ? answer?.(t) : undefined;
    if (answered) {
      if (!answered.keep) change("");
      return setHint(answered.say);
    }
    if (steerOnly && kind !== "steer") kind = "steer";
    setBusy(true);
    setHint(undefined);
    // What goes, and from which draft: only that is cleared afterwards. Text typed meanwhile, or
    // another session's draft (the view moved on during a slow stop-and-send), stays.
    const key = draftKey;
    const sentText = text;
    const sentFiles = new Set(files.filter((f) => f.attachment || f.staged).map((f) => f.key));
    const clear = () => {
      // Typed on during the send: what was sent goes, what follows it stays.
      const rest = (cur: string | undefined) => (cur === undefined ? undefined : cur.startsWith(sentText) ? cur.slice(sentText.length).replace(/^\s+/, "") : cur);
      const left = rest(drafts.get(key));
      if (left) drafts.set(key, left);
      else drafts.delete(key);
      if (keyRef.current === key) {
        const now = rest(textRef.current) ?? "";
        if (now !== textRef.current) setText(now);
      }
      updateFiles(key, (l) => {
        for (const f of l) if (sentFiles.has(f.key) && f.preview) URL.revokeObjectURL(f.preview);
        return l.filter((f) => !sentFiles.has(f.key));
      });
    };
    if (sendNow && (kind === "send" || kind === "stopSend")) {
      // Shown in the chat at once (pending); the box is free for the next message.
      setBusy(false);
      clear();
      return sendNow(kind, t, ready);
    }
    try {
      if (kind === "later") await onSchedule!(at!, t, ready);
      else await onSend(kind, t, ready, staged);
      clear();
      if (kind === "later") setLater(false);
    } catch (e) {
      onFailed((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setHint(undefined);
    try {
      await onStop();
    } catch (e) {
      onFailed((e as Error).message);
    }
  };

  const act = (a: ComposerAction) => {
    if (a === "stop") return void stop();
    if (a === "later") return void (canLater && setLater(true));
    if (a) void go(a);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (menuOpen && current && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
      if (step) {
        e.preventDefault();
        return setActive((Math.min(active, matches.length - 1) + step + matches.length) % matches.length);
      }
      if (e.key === "Escape") {
        e.preventDefault();
        return setMenuClosed(true);
      }
      if ((e.key === "Tab" || (e.key === "Enter" && !coarse())) && !e.shiftKey) {
        e.preventDefault();
        return pick(current, e.key);
      }
    }
    const a = keyAction(e, mode, { hasText: hasContent, phone: coarse() });
    if (!a) return;
    e.preventDefault();
    act(a);
  };

  const onPaste = (e: React.ClipboardEvent) => {
    const list = [...(e.clipboardData?.files ?? [])];
    if (!list.length || !uploadTo) return;
    e.preventDefault();
    addFiles(list);
  };

  const primary = primaryAction(mode);
  const busyTurn0 = mode === "steer" || mode === "queue";
  /** while a turn runs and the box has something: Queue, Stop and send now, Stop */
  const sendMenu = busyTurn0 && hasContent && !steerOnly && !shellOn;
  /** Send later is offered: the box has something to send, and it isn't a `!` command */
  const canLater = !!onSchedule && hasContent && !steerOnly && !shellOn;
  const busyTurn = mode === "steer" || mode === "queue";
  const label = primary === "shell" ? "Run" : primary === "steer" ? "Steer" : primary === "queue" ? "Queue" : "Send";
  const tip = primary === "shell" ? "Run it now (Enter)" : primary === "steer" ? "Send into the running turn (Enter)" : primary === "queue" ? (inTerminal ? "Send when you're back from the terminal (Enter)" : "Send after this turn (Enter)") : "Send (Enter)";
  const placeholderText =
    disabled ??
    (busyTurn && !mainFree
      ? waiting
        ? "Waiting for your answer above"
        : coarse()
          ? `${agent} is working…`
          : steerOnly
            ? `${agent} is working… (Enter to send it a message)`
            : mode === "steer"
            ? `${agent} is working… (Enter to steer, Tab to queue)`
            : `${agent} is working… (Enter to queue)`
      : (placeholder ?? "Message"));

  // Send (or Steer, Queue, Run, Stop) and its menu: at the end of the bar; on a phone beside the box,
  // so the settings have the bar to themselves.
  const sendGroup = (
      <div className="t-send-group">
        {busyTurn && !hasContent && !shellOn ? (
          <button type="button" className="t-send t-send-stop" aria-label="Stop" title="Stop (Esc)" onClick={() => void stop()}>
            <StopIcon aria-hidden />
            <span>Stop</span>
          </button>
        ) : (
          <button type="button" className="t-send" aria-label={label} title={tip} disabled={shellOn ? busy || !!disabled : !hasContent || busy || !!disabled || uploading} onClick={() => void go(primary)}>
            <span>{label}</span>
            {primary === "shell" ? <CommandLineIcon aria-hidden /> : primary === "queue" ? <ClockIcon aria-hidden /> : <ArrowUpIcon aria-hidden />}
          </button>
        )}
        {(sendMenu || canLater) && !phone && (
          <DropdownMenu
            alignment="end"
            renderTrigger={(p) => (
              <button type="button" className="t-more-send" aria-label="More ways to send" title="More ways to send" {...p}>
                <ChevronDownIcon aria-hidden />
              </button>
            )}
          >
            {sendMenu && primary !== "queue" && <DropdownMenuItem label="Queue for after this turn" description="Tab" onClick={() => void go("queue")} />}
            {sendMenu && <DropdownMenuItem label="Stop and send now" description="⌘/Ctrl+Enter" onClick={() => void go("stopSend")} />}
            {sendMenu && <DropdownMenuItem label="Stop" description="Esc on an empty box" onClick={() => void stop()} />}
            {canLater && <DropdownMenuItem label="Send later…" description="Alt+Enter" onClick={() => setLater(true)} />}
          </DropdownMenu>
        )}
      </div>
  );

  return (
    <div
      className={`t-composer${drag ? " dragging" : ""}${shellOn ? " shell" : ""}`}
      onDragOver={(e) => {
        if (!uploadTo || !e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDrag(true);
      }}
      onDragLeave={() => setDrag(false)}
      onDrop={(e) => {
        setDrag(false);
        if (!uploadTo || !e.dataTransfer.files.length) return;
        e.preventDefault();
        addFiles([...e.dataTransfer.files]);
      }}
    >
      <div className="t-composer-inner" ref={inner}>
        {menuOpen && <CommandMenu items={matches} starts={groups?.starts} harness={harnessLabel} canOpen={!!onTerminalCommand} active={Math.min(active, matches.length - 1)} onPick={(c) => pick(c, "tap")} />}
        {shellOn && (
          <div className="t-shell-hint" role="status">
            <span className="t-shell-badge">Shell</span>
            <span>
              Runs now in <span className="t-path">{folderName(shell!.folder)}</span> · {shellWhen(agent, { running: running && !inTerminal, inTerminal, heldBy: shell!.heldBy })}
            </span>
          </div>
        )}
        {later && canLater && <SendLater busy={busy || uploading || !!disabled} onPick={(at) => void go("later", at)} onClose={() => (setLater(false), box.current?.focus())} />}
        {hint && <div className="t-inline-status t-composer-note">{hint}</div>}
        {files.length > 0 && (
          <div className="t-files" aria-label="Attachments">
            {files.map((f) => (
              <span key={f.key} className={`t-file${f.error ? " error" : ""}`} title={f.error ?? `${f.name} · ${formatSize(f.size)}`}>
                {f.preview ? <img src={f.preview} alt="" className="t-file-thumb" /> : <PaperClipIcon className="t-file-icon" aria-hidden />}
                <span className="t-file-name">{f.name}</span>
                <span className="t-file-meta">{f.error ? "Failed" : f.attachment || f.staged ? formatSize(f.size) : `${Math.round(f.progress * 100)}%`}</span>
                <button type="button" className="t-file-x" aria-label={`Remove ${f.name}`} onClick={() => removeFile(f.key)}>
                  <XMarkIcon aria-hidden />
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="t-composer-field">
          <textarea ref={box} className="t-input" rows={1} value={text} placeholder={placeholderText} spellCheck={!shellOn} autoCapitalize={shellOn ? "off" : undefined} autoCorrect={shellOn ? "off" : undefined} aria-label="Message" aria-controls={menuOpen ? "t-command-menu" : undefined} aria-activedescendant={menuOpen && current ? `t-command-${current.name}` : undefined} onChange={(e) => change(e.target.value)} onKeyDown={onKeyDown} onPaste={onPaste} />
          {phone && sendGroup}
        </div>
        <div className="t-composer-row t-composer-bar">
          {uploadTo && (
            <>
              <input ref={picker} type="file" multiple hidden aria-label="Attach files" onChange={(e) => (addFiles([...(e.target.files ?? [])]), (e.target.value = ""))} />
              <input ref={camera} type="file" accept="image/*" capture="environment" hidden aria-label="Take a photo" onChange={(e) => (addFiles([...(e.target.files ?? [])]), (e.target.value = ""))} />
            </>
          )}
          {folded && !shellOn && (uploadTo || (shell && !steerOnly) || (phone && (sendMenu || canLater))) ? (
            // A phone keeps its width for the words: attaching, the shell prompt and the other ways to
            // send (while a turn runs) are one menu at the start of the bar.
            <DropdownMenu
              renderTrigger={(p) => (
                <button type="button" className="t-plus" aria-label={phone && (sendMenu || canLater) ? "More ways to send" : "Attach or run a command"} disabled={!!disabled} {...p}>
                  <PlusIcon aria-hidden />
                </button>
              )}
            >
              {/* Off a phone, Send keeps its own menu for these. */}
              {phone && sendMenu && primary !== "queue" && <DropdownMenuItem label="Queue for after this turn" onClick={() => void go("queue")} />}
              {phone && sendMenu && <DropdownMenuItem label="Stop and send now" onClick={() => void go("stopSend")} />}
              {phone && sendMenu && <DropdownMenuItem label="Stop" onClick={() => void stop()} />}
              {phone && canLater && <DropdownMenuItem label="Send later…" onClick={() => setLater(true)} />}
              {uploadTo && <DropdownMenuItem label="Attach files" onClick={() => picker.current?.click()} />}
              {uploadTo && phone && <DropdownMenuItem label="Take a photo" onClick={() => camera.current?.click()} />}
              {shell && !steerOnly && <DropdownMenuItem label="Run a shell command" description="Starts the message with !" onClick={toggle} />}
            </DropdownMenu>
          ) : (
            <>
              {uploadTo && !phone && (
                <button
                  type="button"
                  className="t-shell-toggle"
                  aria-label="Attach files"
                  title="Attach files (or paste, or drop)"
                  disabled={!!disabled || shellOn}
                  onClick={() => picker.current?.click()}
                >
                  <PaperClipIcon aria-hidden />
                </button>
              )}
              {shell && !steerOnly && (
                <button
                  type="button"
                  className="t-shell-toggle"
                  aria-label="Shell command"
                  aria-pressed={shellOn}
                  title={shellOn ? "Back to a message (removes the !)" : "Run a shell command (or start with !)"}
                  // Keeps focus in the box with a mouse; a tap (iOS Safari) must not be cancelled, or the
                  // click never comes: the box is focused again in the click instead.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={toggle}
                >
                  <CommandLineIcon aria-hidden />
                </button>
              )}
            </>
          )}
          <div className="t-composer-controls">{controls}</div>
          {!phone && sendGroup}
        </div>
      </div>
    </div>
  );
});


/** Narrower than this, the box folds attaching and the shell prompt into "+" (px of the box's width). */
const NARROW_PX = 460;

/** A folder as the hint names it: its last part ("~/code/app" -> "app"). */
const folderName = (path: string) => path.replace(/\/+$/, "").split("/").pop() || path;
