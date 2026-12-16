import { useEffect, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import type { PeerStartRequest } from "../../../shared/peerLink";
import { HARNESS_LABELS, type HarnessId } from "../../../shared/transcript";
import { rpc } from "../connection";
import type { KnownRunner } from "../runners";
import { useStore } from "../store";

/** How much of the first message shows before "Show all". */
export const PROMPT_PREVIEW = 400;

/** A request waiting, with the runner it would start on. */
export interface WaitingStart {
  runner: { id: string; name: string };
  req: PeerStartRequest;
}

/** Every start waiting for the person, oldest first: only connected runners' (an offline one's list is stale). */
export function waitingStarts(runners: KnownRunner[]): WaitingStart[] {
  return runners
    .filter((r) => r.online)
    .flatMap((r) => (r.peerStarts ?? []).map((req) => ({ runner: { id: r.id, name: r.name || r.id }, req })))
    .sort((a, b) => a.req.at - b.req.at);
}

/** A computer as the prompt names it: its name, and its id (which the server ties to its token) when that says more. */
export const computerName = (r: { id: string; name: string }) => (r.name && r.name !== r.id ? `${r.name} (${r.id})` : r.id);

const minutes = (ms: number) => Math.max(1, Math.ceil(ms / 60_000));

/** What the person is asked to approve: who asks, where it would run, on what, with what permissions and billing, and the first message. */
export function PeerStartRequestView({ start, expanded = false, onExpand }: { start: WaitingStart; expanded?: boolean; onExpand?: () => void }) {
  const { req, runner } = start;
  const long = req.prompt.length > PROMPT_PREVIEW;
  const shown = long && !expanded ? `${req.prompt.slice(0, PROMPT_PREVIEW).trimEnd()}…` : req.prompt;
  const agent = [HARNESS_LABELS[req.harness as HarnessId] ?? req.harness, req.model, req.effort && `${req.effort} effort`].filter(Boolean).join(" · ");
  return (
    <div className="t-peer-start">
      <p className="t-dialog-text">
        An agent on <strong>{computerName(req.fromRunner)}</strong>, not you, asks to start a new session on <strong>{computerName(runner)}</strong>. Nothing runs unless you approve.
      </p>
      <dl className="t-peer-start-facts">
        <dt>Asked by</dt>
        <dd>
          “{req.fromSession.title || "Untitled"}” <code>{req.fromSession.id}</code>
        </dd>
        <dt>Folder</dt>
        <dd>
          <code>{req.folder}</code>
          {req.worktree === "new" ? " · in a new worktree" : req.worktree ? <> · in the worktree <code>{req.worktree}</code></> : null}
        </dd>
        <dt>Agent</dt>
        <dd>{agent}</dd>
        <dt>Permissions</dt>
        <dd>
          {req.mode} mode: {req.modeWords}
          {/* Capped by the asker's level as its computer reports it (unverifiable) and this runner's own default. */}
          <div className="t-form-note">No looser than this computer's default{req.askerSays ? `, nor the asking session (it says: ${req.askerSays})` : ""}.</div>
        </dd>
        <dt>Billing</dt>
        <dd className={req.apiKey ? "t-peer-start-warn" : undefined}>{req.apiKey ? `${req.source}: an API key, billed per use` : req.source}</dd>
        {req.title && (
          <>
            <dt>Title</dt>
            <dd>{req.title}</dd>
          </>
        )}
      </dl>
      <div className="t-peer-start-prompt-label">First message</div>
      <pre className="t-peer-start-prompt" aria-label="First message">
        {shown}
      </pre>
      {long && onExpand && <Button label={expanded ? "Show less" : `Show all (${req.prompt.length.toLocaleString()} characters)`} variant="secondary" size="sm" onClick={onExpand} />}
      {/* Its times are the other runner's clock: how long, not until when. */}
      <p className="t-form-note">If you don't answer, it's declined by itself {minutes(req.expiresAt - req.at)} minutes after it was asked.</p>
    </div>
  );
}

/**
 * The person's yes or no to a start an agent on another of their computers asked for (SPEC §9a,
 * RunnerInfo.peerStarts): the Mac app only. One at a time, oldest first; the runner declines it by
 * itself when its time is up, and the list follows the runner's hello.
 */
export function PeerStartDialog() {
  const local = useStore((s) => s.local);
  const runners = useStore((s) => s.runners);
  const all = local ? waitingStarts(runners) : [];
  const first = all[0];
  const [busy, setBusy] = useState<"approve" | "decline">();
  const [error, setError] = useState<string>();
  const [expanded, setExpanded] = useState(false);
  const key = first?.req.id;
  useEffect(() => {
    setBusy(undefined);
    setError(undefined);
    setExpanded(false);
  }, [key]);
  if (!first) return null;
  const answer = async (approve: boolean) => {
    setBusy(approve ? "approve" : "decline");
    setError(undefined);
    try {
      await rpc(first.runner.id, "answerPeerStart", { id: first.req.id, approve });
    } catch (e) {
      setError((e as Error).message || "Couldn't answer.");
      setBusy(undefined);
    }
  };
  // Closing it isn't an answer: it comes back until answered or timed out. Decline is the way out.
  return (
    <Dialog isOpen onOpenChange={() => {}} width={560} purpose="form">
      <DialogHeader title={`Start a session on ${computerName(first.runner)}?${all.length > 1 ? ` (1 of ${all.length})` : ""}`} />
      <div className="t-form" style={{ padding: 16 }}>
        <PeerStartRequestView start={first} expanded={expanded} onExpand={() => setExpanded((x) => !x)} />
        {error && <div className="t-form-error">{error}</div>}
        <div className="t-dialog-actions">
          <Button label={busy === "decline" ? "Declining…" : "Decline"} variant="secondary" isDisabled={!!busy} onClick={() => void answer(false)} />
          <Button label={busy === "approve" ? "Starting…" : "Approve and start"} variant="primary" isDisabled={!!busy} onClick={() => void answer(true)} />
        </div>
      </div>
    </Dialog>
  );
}
