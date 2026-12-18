import { needsHarnessLogin } from "../../../shared/harnessLogin";
import { parseSessionId } from "../../../shared/ids";
import { HarnessLoginLink } from "./HarnessLogin";
// One transcript message: a user prompt, an assistant reply (markdown, thinking, tool cards), or a
// quiet notice. Parts cut short to travel get "Show all", which loads them whole (fullPart).

import { clock, whenLabel } from "../schedule";
import { memo, useEffect, useMemo, useState } from "react";
import { imageSize } from "../imageSize";
import { Icon } from "@astryxdesign/core/Icon";
import { Markdown } from "./Markdown";
import { hardBreaks } from "../breaks";
import { checked } from "../parts";
import { ErrorBoundary } from "./ErrorBoundary";
import { ArrowUturnLeftIcon, CheckCircleIcon, CheckIcon, DocumentDuplicateIcon, ExclamationTriangleIcon, InformationCircleIcon, PaperClipIcon, StopCircleIcon, XCircleIcon } from "@heroicons/react/24/outline";
import { Spinner } from "@astryxdesign/core/Spinner";
import { HARNESS_LABELS } from "../../../shared/transcript";
import type { TurnState } from "../turns";
import { HarnessGlyph } from "./SessionRow";
import { formatSize, isImageType, splitAttachments, type Attachment } from "../../../shared/attachments";
import type { Msg, Part } from "../../../shared/transcript";
import { fromTexted, TEXTED_VIA, undefang, type TextedKind } from "../../../shared/fromTether";
import { splitRestoreNote } from "../../../shared/restoreNote";
import { useFullParts, useRowState, useSessionCtx } from "./sessionContext";
import { ShellCard, ShellSent } from "./ShellCard";
import { ToolCard } from "./ToolCard";
import { openPeer, openSession } from "../route";
import { useForking } from "../fork";
import { copyText } from "../clipboard";
import { replyText, replyTextParts } from "../copyReply";
import { fetchFullPart } from "../../../shared/limits";
import { rpc } from "../connection";
import { failedSend } from "../store";
import { doneLabel, useActionResult } from "../noticeActions";
import type { NoticeAction } from "../../../shared/commands";
import { resetTime } from "../../../shared/labels";
import { localizeUsageLimitRetry } from "../usageLimitTime";

const isCut = (p: Part) => (p.type === "tool" ? !!p.truncated || !!p.inputTruncated : !!p.truncated);

function CutNote({ loading, onLoad, error }: { loading: boolean; onLoad: () => void; error?: string }) {
  return (
    <span className="t-cut">
      {loading ? "Loading…" : error ? error : "Cut short to load faster."}
      {!loading && (
        <button type="button" className="t-link" onClick={onLoad}>
          Show all
        </button>
      )}
    </span>
  );
}


/**
 * Thinking, shown open as plain gray text: a model sometimes answers there, and folded the person
 * never saw it. Before any text arrives it reads "Thinking".
 */
function Thinking({ text, streaming, cut }: { text: string; streaming: boolean; cut?: React.ReactNode; rowKey: string }) {
  // Not folded: it's part of the chat like the rest (and a model sometimes answers there).
  return (
    <div className="t-think">
      {text ? <div className="t-think-body">{text}</div> : streaming ? <div className="t-think-body t-think-wait">Thinking</div> : null}
      {cut}
    </div>
  );
}

const emptyInput = (input: unknown) => input == null || (typeof input === "object" && Object.keys(input as object).length === 0);

/** One part, inside its own error boundary: a part that can't render shows a note, not a blank app. */
function PartView(props: { part: Part; streaming: boolean; cut?: React.ReactNode; root?: string; rowKey: string }) {
  const part = checked(props.part);
  if (!part) return null;
  return (
    <ErrorBoundary resetKey={part}>
      <PartBody {...props} part={part} />
    </ErrorBoundary>
  );
}

function PartBody({ part, streaming, cut, root, rowKey }: { part: Part; streaming: boolean; cut?: React.ReactNode; root?: string; rowKey: string }) {
  switch (part.type) {
    case "text":
      if (!part.text && !streaming) return null;
      return (
        <div className="t-text">
          <Markdown density="compact" isStreaming={streaming} contentWidth="100%">
            {hardBreaks(part.text)}
          </Markdown>
          {cut}
        </div>
      );
    case "thinking":
      // Stored thinking is empty (Claude doesn't keep it): nothing to show then.
      if (!part.text && !streaming) return null;
      return <Thinking text={part.text} streaming={streaming} cut={cut} rowKey={rowKey} />;
    case "image":
      return part.data ? <Attached mimeType={part.mimeType} data={part.data} /> : <span className="t-cut">An image too large to show here. {cut}</span>;
    case "tool":
      // A call still being written (its input streams in): nothing until it has one, so no empty "Bash" card.
      if (streaming && part.status === "running" && emptyInput(part.input)) return null;
      return <ToolCard part={part} root={root} extra={cut} />;
  }
}

/** An attached image, its box reserved from its header before it decodes (imageSize.ts). */
function Attached({ mimeType, data }: { mimeType: string; data: string }) {
  const size = useMemo(() => imageSize(mimeType, data), [mimeType, data]);
  // as wide as it is, the column allows, and its height cap allows (--t-img-max), at its ratio
  const style = size ? { aspectRatio: `${size.w} / ${size.h}`, width: `min(100%, ${size.w}px, calc(var(--t-img-max) * ${size.w / size.h}))`, height: "auto" } : undefined;
  return <img className="t-img" alt="Attached image" src={`data:${mimeType};base64,${data}`} style={style} />;
}

const STATE_ICON: Record<TurnState, typeof CheckCircleIcon> = { done: CheckCircleIcon, working: CheckCircleIcon, failed: XCircleIcon, stopped: StopCircleIcon };

/** Over the first reply of a turn: only the turn's status ("Using Bash", "Completed"), no name or model (the composer has those). */
function TurnHeadRow({ status, state, model }: { status: string; state: TurnState; model?: string }) {
  const { streamingAnimation } = useSessionCtx();
  return (
    <div className="t-agent-head t-agent-head-bare" title={model}>
      <span className={`t-agent-status ${state}`} role={state === "working" ? "status" : undefined}>
        {state === "working" ? streamingAnimation === false ? <span className="t-css-spinner" aria-hidden /> : <Spinner size="sm" aria-hidden /> : <Icon icon={STATE_ICON[state]} size="sm" />}
        {status}
      </span>
    </div>
  );
}

/** Fork from here (SPEC §16), "Forking…" while the session is being forked. */
function ForkHere({ onFork }: { onFork: () => void }) {
  const { sessionId } = useSessionCtx();
  const busy = useForking(sessionId);
  return (
    <button type="button" className="t-reply-icon t-fork-here" aria-label={busy ? "Forking…" : "Fork from here"} title={busy ? "Forking…" : "Fork from here: a new session with the conversation up to here"} disabled={busy} onClick={onFork}>
      <ForkIcon />
    </button>
  );
}

/**
 * Copy on the reply that ends a turn: its answer's text (copyReply.ts), parts cut for size fetched
 * whole first. "Copied" for a moment after; "Couldn't copy" when the browser refused.
 */
function CopyReply({ msgId, parts, full }: { msgId: string; parts: Part[]; full: Record<number, Part> }) {
  const { runnerId, sessionId } = useSessionCtx();
  const [state, setState] = useState<"idle" | "busy" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state !== "copied" && state !== "failed") return;
    const t = setTimeout(() => setState("idle"), 1500);
    return () => clearTimeout(t);
  }, [state]);
  const copy = async () => {
    setState("busy");
    try {
      const indexes = replyTextParts(parts);
      const whole = [...parts];
      for (const i of indexes) {
        if (full[i] || !isCut(parts[i]!)) continue;
        whole[i] = await fetchFullPart((offset) => rpc(runnerId, "fullPart", { sessionId, msgId, part: i, offset }));
      }
      setState((await copyText(replyText(whole, indexes))) ? "copied" : "failed");
    } catch {
      setState("failed");
    }
  };
  return (
    <button
      type="button"
      className={`t-reply-icon t-copy-reply${state === "copied" ? " done" : state === "failed" ? " failed" : ""}`}
      aria-label={state === "copied" ? "Copied" : state === "failed" ? "Couldn't copy" : "Copy"}
      title={state === "copied" ? "Copied" : state === "failed" ? "Couldn't copy" : "Copy this reply"}
      disabled={state === "busy"}
      onClick={() => void copy()}
    >
      {state === "copied" ? <CheckIcon aria-hidden /> : state === "failed" ? <ExclamationTriangleIcon aria-hidden /> : <DocumentDuplicateIcon aria-hidden />}
    </button>
  );
}

/**
 * A command's answer the page carries out (SPEC §9 Commands): its button, which says how it went
 * (Copied); a question first (decision 4): Run and Cancel, then which it was.
 */
export function NoticeActionButtons({ msg, action }: { msg: Msg; action: NoticeAction }) {
  const { runnerId, sessionId, act, viewOnly } = useSessionCtx();
  const result = useActionResult(msg.id);
  const [answering, setAnswering] = useState(false);
  if (action.kind === "confirm") {
    if (action.answer) return <span className="t-notice-answer"> {action.answer === "run" ? "Ran." : "Cancelled."}</span>;
    // Only someone who may send to the session answers it (the runner refuses the rest anyway).
    if (viewOnly) return null;
    const answer = async (run: boolean) => {
      setAnswering(true);
      try {
        await rpc(runnerId, "answerCommand", { sessionId, msgId: msg.id, run });
      } catch (e) {
        failedSend(runnerId, sessionId, (e as Error).message);
      } finally {
        setAnswering(false);
      }
    };
    return (
      <span className="t-notice-actions">
        {" "}
        <button type="button" className="t-link" disabled={answering} onClick={() => void answer(true)}>
          Run
        </button>
        {" · "}
        <button type="button" className="t-link" disabled={answering} onClick={() => void answer(false)}>
          Cancel
        </button>
      </span>
    );
  }
  if (!act) return null;
  return (
    <>
      {" "}
      <button type="button" className={`t-link${result === "failed" ? " failed" : ""}`} disabled={result === "busy"} onClick={() => act(msg)}>
        {doneLabel(action, result)}
      </button>
    </>
  );
}

/** A branch forking off (Heroicons has none), in its outline style. */
function ForkIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="6" cy="5" r="2" />
      <circle cx="18" cy="5" r="2" />
      <circle cx="12" cy="19" r="2" />
      <path d="M6 7v2a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V7M12 12v5" />
    </svg>
  );
}

const flat = (t: string) => t.replace(/\s+/g, " ").trim();

/**
 * A failed reply says its error once (SPEC §10 Session view): when its last text is the error itself (Claude Code's
 * "You've hit your 5-hour limit" is both its reply and the turn's error), that text is hidden and the
 * error box stays, as a harness that reports only the error shows it; when the error is inside a
 * longer last text, the text stays and the box goes. Different text shows both.
 */
export function errorEcho(parts: readonly Part[], error: string): { hide?: number; box: boolean } {
  const e = flat(error);
  let i = parts.length - 1;
  while (i >= 0 && parts[i]!.type !== "text") i--;
  const last = i >= 0 ? parts[i]! : undefined;
  if (!e || last?.type !== "text") return { box: true };
  const t = flat(last.text);
  if (t === e) return { hide: i, box: true };
  return { box: !t.includes(e) };
}

export const Message = memo(function Message({ msg, failed, forkable, endsTurn, turn, turnState, turnModel, meta }: {
  msg: Msg;
  failed?: boolean;
  forkable?: boolean;
  /** a reply that ends a finished turn: it gets Copy */
  endsTurn?: boolean;
  /** a reply that starts a turn: its one-line status ("Completed", "Using Bash"), state and model */
  turn?: string;
  turnState?: TurnState;
  turnModel?: string;
  /** yours: the model (and effort) it ran with, beside "You" */
  meta?: string;
}) {
  const { projectPath, runnerId, sessionId, fork } = useSessionCtx();
  const harness = parseSessionId(sessionId)?.harness;
  const loginLink = harness && <HarnessLoginLink runnerId={runnerId} harness={harness} />;
  const { full, loading, error, load } = useFullParts(msg.id, msg.parts);
  if (msg.role === "notice") {
    // A limit's reset in this computer's time zone (an error's harness text, or a move notice's).
    const text = msg.parts.map((p) => (p.type === "text" ? localizeUsageLimitRetry(p.text, undefined, msg.ts, { resetsAt: msg.resetsAt }) : "")).join("\n");
    return (
      <div className={`t-msg notice ${msg.level ?? "info"}`} role={msg.level === "error" ? "alert" : undefined}>
        <Icon icon={msg.level && msg.level !== "info" ? ExclamationTriangleIcon : InformationCircleIcon} size="sm" />
        <span className="t-notice-text">
          {/* A command's output (/context): often more than a line, in Markdown. */}
          {text.includes("\n") ? (
            <Markdown density="compact" contentWidth="100%">
              {text}
            </Markdown>
          ) : (
            text
          )}
          {msg.level === "error" && needsHarnessLogin(text) && <>{" "}{loginLink}</>}
          {msg.resetsAt && ` Plan resets ${resetTime(msg.resetsAt)}.`}
          {msg.scheduledFor && ` It was for ${whenLabel(msg.scheduledFor, msg.ts).replace(/^at /, "")}; sent at ${clock(msg.ts)}.`}
          {msg.link && (
            <>
              {" "}
              <button type="button" className="t-link" onClick={() => openSession(runnerId, msg.link!.sessionId)}>
                {msg.link.label}
              </button>
            </>
          )}
          {msg.action && msg.action.kind !== "open" && <NoticeActionButtons msg={msg} action={msg.action} />}
        </span>
      </div>
    );
  }
  const omitted = msg.partsOmitted ?? 0;
  // As the harness wrote them (Copy takes these); `parts` shows a failed reply's limit reset in this
  // computer's time zone, in the text that carries its error (never a reply that only mentions one).
  const original = msg.parts.map((p, i) => full[i] ?? p);
  for (let i = 0; i < omitted; i++) {
    const p = full[msg.parts.length + i];
    if (p) original.push(p);
  }
  const failure = msg.role === "assistant" && msg.error ? flat(msg.error) : "";
  const parts = original.map((part) =>
    failure && part.type === "text" && flat(part.text).includes(failure) ? { ...part, text: localizeUsageLimitRetry(part.text, undefined, msg.ts) } : part,
  );
  const missing = Array.from({ length: omitted }, (_, i) => msg.parts.length + i).filter((i) => !full[i]);
  const echo = msg.role === "assistant" && msg.error ? errorEcho(msg.parts, msg.error) : undefined;
  const cutFor = (i: number) => (isCut(parts[i]!) && !full[i] ? <CutNote loading={loading.includes(i)} error={error} onLoad={() => load([i])} /> : undefined);

  // A `!` command you ran, and the message that carried its output to the agent.
  if (msg.shell) return <ShellCard msg={msg} />;
  if (msg.role === "user" && msg.origin?.kind === "shell") return <ShellSent msg={msg} />;
  if (msg.role === "user" && msg.origin && !(Object.hasOwn(TEXTED_VIA, msg.origin.kind))) {
    // Not something you typed: another session's message, a channel, a report.
    // Another Tether session (SPEC §9a): by its title, with a way there.
    const from = msg.origin.kind === "session" ? msg.origin : undefined;
    if (from)
      return (
        <div className="t-msg from">
          <div className="t-from-head">
            From {from.name ? `“${from.name}”` : "another session"}
            {from.all ? " · to all" : ""}
            {from.sessionId && (
              <>
                {" · "}
                <button type="button" className="t-link" onClick={() => openPeer(runnerId, from.sessionId!)}>
                  Open it
                </button>
              </>
            )}
          </div>
          <div className="t-parts">
            {parts.map((p, i) => (
              <PartView key={i} rowKey={`${msg.id}:${i}`} part={p} streaming={false} cut={cutFor(i)} root={projectPath} />
            ))}
          </div>
        </div>
      );
    const who =
      msg.origin.kind === "peer" ? "From another session" : msg.origin.kind === "channel" ? "From a channel" : msg.origin.kind === "tether" ? (/^Tether: /.test(msg.parts[0]?.type === "text" ? msg.parts[0].text : "") ? "Tether" : "From Tether, on your behalf") : "From the system";
    return (
      <div className="t-msg from">
        <div className="t-from-head">
          {who}
          {msg.origin.name ? ` · ${msg.origin.name}` : ""}
        </div>
        <div className="t-parts">
          {parts.map((p, i) => (
            <PartView key={i} rowKey={`${msg.id}:${i}`} part={p} streaming={false} cut={cutFor(i)} root={projectPath} />
          ))}
        </div>
      </div>
    );
  }
  if (msg.role === "user") {
    // Attachments are listed at the end of the text (shared/attachments.ts): shown as chips. Images
    // the harness took as images show as images; the chips are for the other files.
    const files: Attachment[] = [];
    const hasImages = parts.some((p) => p.type === "image");
    // Texted in (shared/fromTether.ts FROM_IMESSAGE, FROM_DISCORD): the person's own words, marked.
    const via = msg.origin && Object.hasOwn(TEXTED_VIA, msg.origin.kind) ? (msg.origin.kind as TextedKind) : parts.flatMap((p) => (p.type === "text" ? [fromTexted(p.text)?.kind] : [])).find(Boolean);
    const texted = !!via;
    // After a restore, the message went with a line for the agent in front (shared/restoreNote.ts):
    // shown over the message, quietly, as the agent got it. Also the fallback chain's line about
    // background subagents the plan limit stopped (SPEC §10).
    let restoreNote: string | undefined;
    let subagentsNote: string | undefined;
    const shownParts = parts.map((p, i) => {
      if (p.type !== "text") return p;
      let text = p.text;
      if (i === parts.findIndex((x) => x.type === "text")) {
        const n = splitRestoreNote(text);
        restoreNote = n.note;
        subagentsNote = n.subagents;
        text = n.text;
      }
      // What a person typed that began like one of Tether's own messages carries an invisible mark
      // (shared/fromTether.ts defang): never shown, never copied.
      const split = splitAttachments(texted ? (fromTexted(text)?.text ?? text) : undefang(text));
      files.push(...split.files);
      return { ...p, text: split.text };
    });
    const chips = files.filter((f) => !(hasImages && isImageType(f.mimeType)));
    return (
      <div className="t-msg user">
        {/* No "You" over your own messages: only how it came, when it wasn't typed here. */}
        {via && (
          <div className="t-msg-meta">
            <span className="t-via">via {TEXTED_VIA[via]}</span>
          </div>
        )}
        {restoreNote && (
          <div className="t-restore-note" title="Tether told the agent this with your message">
            <ArrowUturnLeftIcon aria-hidden />
            <span>{restoreNote}</span>
          </div>
        )}
        {subagentsNote && (
          <div className="t-restore-note" title="Tether told the agent this with your message">
            <StopCircleIcon aria-hidden />
            <span>{subagentsNote}</span>
          </div>
        )}
        {shownParts.map((p, i) =>
          p.type === "text" ? (
            p.text ? (
              <div key={i} className="t-bubble">
                {p.text}
                {cutFor(i)}
              </div>
            ) : null
          ) : (
            <PartView key={i} rowKey={`${msg.id}:${i}`} part={p} streaming={false} cut={cutFor(i)} />
          ),
        )}
        {chips.length > 0 && (
          <div className="t-msg-files">
            {chips.map((f) => (
              <span key={f.path} className="t-file" title={f.path}>
                <PaperClipIcon className="t-file-icon" aria-hidden />
                <span className="t-file-name">{f.name}</span>
                <span className="t-file-meta">{formatSize(f.size)}</span>
              </span>
            ))}
          </div>
        )}
        {failed && <div className="t-relay failed">Failed with the same error.</div>}
        {msg.relay && (
          <div className={`t-relay ${msg.relay}`}>
            {msg.relay === "sending" ? "Sending via the main agent…" : msg.relay === "delivered" ? "Sent via the main agent" : "Not delivered: the main agent didn't pass it on."}
          </div>
        )}
      </div>
    );
  }
  return (
    <div className={`t-msg assistant${turn ? " t-turn-start" : ""}`}>
      {turn && <TurnHeadRow status={turn} state={turnState ?? "done"} model={turnModel} />}
      {/* The reply itself, without its turn head (the e2e scripts read it). */}
      <div className="t-parts" data-testid="reply">
        {parts.map((p, i) =>
          i === echo?.hide ? null : <PartView key={i} rowKey={`${msg.id}:${i}`} part={p} streaming={!!msg.streaming && i === parts.length - 1} cut={cutFor(i)} root={projectPath} />,
        )}
        {missing.length > 0 && <CutNote loading={missing.some((i) => loading.includes(i))} error={error} onLoad={() => load(missing)} />}
        {msg.error && (echo?.box === false
          ? needsHarnessLogin(msg.error) && <div className="t-msg-error">{loginLink}</div>
          : <div className="t-msg-error">{localizeUsageLimitRetry(msg.error, undefined, msg.ts)}{needsHarnessLogin(msg.error) && <>{" "}{loginLink}</>}</div>)}
        {((forkable && fork) || endsTurn) && (
          <div className="t-reply-actions">
            {endsTurn && <CopyReply msgId={msg.id} parts={original} full={full} />}
            {forkable && fork && (
              // A new session whose conversation ends here (SPEC §16); this one stays as it is.
              <ForkHere onFork={() => fork.from(msg.id)} />
            )}
          </div>
        )}
      </div>
    </div>
  );
});
