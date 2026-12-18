import { useEffect, useState } from "react";
import { create } from "zustand";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import type { PeerStartRequest } from "../../../shared/peerLink";
import { HARNESS_LABELS, type HarnessId } from "../../../shared/transcript";
import { rpc } from "../connection";
import type { KnownRunner } from "../runners";
import { useStore } from "../store";
import { LOCAL_RUNNER_ID } from "../localMode";
import { useNow } from "./useNow";

/** How much of the first message shows before "Show all". */
export const PROMPT_PREVIEW = 400;

/** A request waiting, with the runner it would start on. */
export interface WaitingStart {
  runner: { id: string; name: string };
  req: PeerStartRequest;
  /** its key in this window: runner and request */
  key: string;
}

/** How many requests one runner may have shown, and how long one is shown (its 10 minutes, and a little). */
export const SHOWN_PER_RUNNER = 3;
export const SHOWN_MS = 12 * 60_000;

/**
 * What this window does with requests: when it first saw each (the order, and how long it's shown:
 * a runner's own times aren't trusted), the ones put off with Later, and the runners whose requests
 * the person chose to ignore until Tether restarts.
 */
export const usePeerStartUi = create<{ seen: Map<string, number>; later: Set<string>; muted: Set<string> }>(() => ({ seen: new Map(), later: new Set(), muted: new Set() }));

/** The Mac passing on a chain from another computer: only the Mac's requests can be (the server's parse keeps it only then too). */
export const relayedByMac = (req: PeerStartRequest) => req.relayed === true && req.fromRunner.id === LOCAL_RUNNER_ID;

const keyOf = (runnerId: string, id: string) => `${runnerId}\u0000${id}`;

/**
 * Every start waiting for the person, oldest first by when this window first saw it (`seen`; unseen:
 * `now`). Left out: a runner that's offline (its list is stale) or muted; a request no runner could
 * really have (from itself, or from the Mac shown by any runner but the Mac's own: the Mac starts on
 * its hosts without asking, except a `relayed` chain that came from another computer, which is
 * shown); past SHOWN_MS; more than SHOWN_PER_RUNNER from one runner. A rogue host's hello can say
 * anything: this keeps what it can put in front of the person small and easy to dismiss.
 */
export function waitingStarts(runners: KnownRunner[], seen: ReadonlyMap<string, number> = new Map(), now = Date.now(), muted: ReadonlySet<string> = new Set()): WaitingStart[] {
  return runners
    .filter((r) => r.online && !muted.has(r.id))
    .flatMap((r) =>
      (r.peerStarts ?? [])
        .filter((req) => req.fromRunner.id !== r.id && (req.fromRunner.id !== LOCAL_RUNNER_ID || r.id === LOCAL_RUNNER_ID || relayedByMac(req)))
        .map((req) => ({ runner: { id: r.id, name: r.name || r.id }, req, key: keyOf(r.id, req.id), at: seen.get(keyOf(r.id, req.id)) ?? now }))
        .filter((w) => now - w.at < SHOWN_MS)
        .sort((a, b) => a.at - b.at)
        .slice(0, SHOWN_PER_RUNNER),
    )
    .sort((a, b) => a.at - b.at)
    .map(({ at: _, ...w }) => w);
}

/** A computer as the prompt names it: its name, and its id (which the server ties to its token) when that says more. */
export const computerName = (r: { id: string; name: string }) => (r.name && r.name !== r.id ? `${r.name} (${r.id})` : r.id);

const minutes = (ms: number) => Math.max(1, Math.ceil(ms / 60_000));

/** What the person is asked to approve: who asks, where it would run, on what, with what permissions and billing, and the first message. */
export function PeerStartRequestView({ start, expanded = false, onExpand }: { start: Pick<WaitingStart, "runner" | "req">; expanded?: boolean; onExpand?: () => void }) {
  const { req, runner } = start;
  const relayed = relayedByMac(req);
  const long = req.prompt.length > PROMPT_PREVIEW;
  const shown = long && !expanded ? `${req.prompt.slice(0, PROMPT_PREVIEW).trimEnd()}…` : req.prompt;
  const agent = [HARNESS_LABELS[req.harness as HarnessId] ?? req.harness, req.model, req.effort && `${req.effort} effort`].filter(Boolean).join(" · ");
  return (
    <div className="t-peer-start">
      <p className="t-dialog-text">
        {relayed ? (
          <>
            An agent on <strong>your Mac</strong>, passing on a request that started {req.origin ? <>on <strong>{computerName(req.origin)}</strong></> : "on another computer"}, asks to start a new session on{" "}
            <strong>{computerName(runner)}</strong>. Not you: nothing runs unless you approve.
          </>
        ) : (
          <>
            An agent on <strong>{computerName(req.fromRunner)}</strong>, not you, asks to start a new session on <strong>{computerName(runner)}</strong>. Nothing runs unless you approve.
          </>
        )}
      </p>
      <dl className="t-peer-start-facts">
        <dt>Asked by</dt>
        <dd>
          “{req.fromSession.title || "Untitled"}” <code>{req.fromSession.id}</code>
          <div className="t-form-note">As {req.fromRunner.name || req.fromRunner.id} says: Tether can check which computer asks, not which of its sessions.</div>
        </dd>
        {relayed && (
          <>
            <dt>Started on</dt>
            <dd>
              {req.origin ? computerName(req.origin) : "Another computer"}
              {/* All of it comes in this runner's hello: a rogue host could make it up, but approving only starts a session on that host. */}
              <div className="t-form-note">
                Your Mac asks for a chain of agents that began on another computer, as for any other computer's. As {runner.name || runner.id} reports it: Tether can't check where a chain began.
              </div>
            </dd>
          </>
        )}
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
      {long && !expanded && <p className="t-form-note">Show all to read the whole message before approving.</p>}
      {/* Its times are the other runner's clock: how long, not until when. */}
      <p className="t-form-note">If you don't answer, it's declined by itself {minutes(req.expiresAt - req.at)} minutes after it was asked. Later keeps it for now; Ignore hides requests for this computer until Tether restarts.</p>
    </div>
  );
}

/** The requests waiting now, for this window: noting when each was first seen. */
function useWaiting(): { all: WaitingStart[]; shown: WaitingStart[]; later: WaitingStart[] } {
  const local = useStore((s) => s.local);
  const runners = useStore((s) => s.runners);
  const ui = usePeerStartUi();
  const now = useNow(30_000);
  const all = local ? waitingStarts(runners, ui.seen, now, ui.muted) : [];
  const fresh = all.filter((w) => !ui.seen.has(w.key));
  useEffect(() => {
    if (!fresh.length) return;
    const seen = new Map(usePeerStartUi.getState().seen);
    for (const w of fresh) if (!seen.has(w.key)) seen.set(w.key, Date.now());
    usePeerStartUi.setState({ seen });
  }, [fresh.map((w) => w.key).join(",")]);
  return { all, shown: all.filter((w) => !ui.later.has(w.key)), later: all.filter((w) => ui.later.has(w.key)) };
}

/** Requests put off with Later: a line in the app's banner, with Review. */
export function PeerStartBanner() {
  const { later, shown } = useWaiting();
  if (!later.length || shown.length) return null;
  return (
    <Banner
      status="info"
      container="section"
      collapsible={false}
      title={`${later.length === 1 ? "An agent on another computer asks" : `${later.length} requests from agents on other computers ask`} to start a session. Nothing runs unless you approve.`}
      endContent={<Button label="Review" size="sm" onClick={() => usePeerStartUi.setState({ later: new Set() })} />}
    />
  );
}

/** Whether a banner is due (App's banner slot). */
export function usePeerStartBannerDue(): boolean {
  const { later, shown } = useWaiting();
  return later.length > 0 && !shown.length;
}

/**
 * The person's yes or no to a start an agent on another of their computers asked for (SPEC §9a,
 * RunnerInfo.peerStarts): wherever the person owns the runner (the Mac app, the web app; the first
 * answer anywhere wins, and the request leaves every list). One at a time, oldest first; the runner declines it by
 * itself when its time is up, and the list follows the runner's hello. Always easy to leave: Later
 * (or Escape) puts it in the banner; "Ignore requests for" hides that runner's until Tether restarts.
 */
export function PeerStartDialog() {
  const { shown } = useWaiting();
  const first = shown[0];
  const [busy, setBusy] = useState<"approve" | "decline">();
  const [error, setError] = useState<string>();
  const [expanded, setExpanded] = useState(false);
  // Read before approved: a long first message must be opened in full first (once is enough).
  const [readAll, setReadAll] = useState(false);
  // A new request in the same place: its buttons wait a moment, so a click meant for the last one doesn't answer it.
  const [ready, setReady] = useState(false);
  const key = first?.key;
  useEffect(() => {
    setBusy(undefined);
    setError(undefined);
    setExpanded(false);
    setReadAll(false);
    setReady(false);
    const t = setTimeout(() => setReady(true), 800);
    return () => clearTimeout(t);
  }, [key]);
  if (!first) return null;
  const later = () => usePeerStartUi.setState((s) => ({ later: new Set([...s.later, ...shown.map((w) => w.key)]) }));
  const mute = () => usePeerStartUi.setState((s) => ({ muted: new Set([...s.muted, first.runner.id]) }));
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
  return (
    <Dialog isOpen onOpenChange={(o) => !o && later()} width={560} purpose="form">
      <DialogHeader title={`Start a session on ${computerName(first.runner)}?${shown.length > 1 ? ` (1 of ${shown.length})` : ""}`} onOpenChange={(o) => !o && later()} />
      <div className="t-form" style={{ padding: 16 }}>
        <PeerStartRequestView start={first} expanded={expanded} onExpand={() => (setExpanded((x) => !x), setReadAll(true))} />
        {error && <div className="t-form-error">{error}</div>}
        <div className="t-dialog-actions">
          <Button label={`Ignore requests for ${first.runner.name}`} variant="secondary" size="sm" isDisabled={!!busy} onClick={mute} />
          <Button label="Later" variant="secondary" isDisabled={!!busy} onClick={later} />
          <Button label={busy === "decline" ? "Declining…" : "Decline"} variant="secondary" isDisabled={!!busy || !ready} onClick={() => void answer(false)} />
          <Button label={busy === "approve" ? "Starting…" : "Approve and start"} variant="primary" isDisabled={!!busy || !ready || (first.req.prompt.length > PROMPT_PREVIEW && !readAll)} onClick={() => void answer(true)} />
        </div>
      </div>
    </Dialog>
  );
}
