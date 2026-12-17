import { LOCAL_RUNNER_ID } from "../localMode";
import { HOST_STATE_LABEL, hostConnection, hostOfRunner, hostsBridge, hostWait, useHosts } from "../desktop";
import { HostWaitLine } from "./HostWait";
import { runnerReady } from "../hostConnect";
import { needsHarnessLogin } from "../../../shared/harnessLogin";
import { HarnessLoginLink } from "./HarnessLogin";
import { DraftSession } from "./DraftSession";
import { HomeUsage } from "./HomeUsage";
import { draftTarget } from "../newSession";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { ShowSidebarButton } from "./SidebarToggle";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { CheckIcon, ComputerDesktopIcon, EllipsisHorizontalIcon, HomeIcon } from "@heroicons/react/24/outline";
import { DropdownMenu, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { isApiBilling } from "../../../shared/labels";
import { HARNESS_LABELS } from "../../../shared/transcript";
import { rpc } from "../connection";
import { accessOf, type KnownRunner } from "../runners";
import { openSession } from "../route";
import { folderName, inbox, waitingOn, type InboxKind, type InboxRow } from "../sessionList";
import { HarnessGlyph, shortAgo, UnknownBillingMarker } from "./SessionRow";
import { forgetRunner, useStore } from "../store";
import { RunnerDot, runnerStatus } from "./RunnerStatus";
import { useNow } from "./useNow";
import { whenLabel } from "../schedule";
import { watchingChip, watchingTitle } from "../watching";

export function Home() {
  const runners = useStore((s) => s.runners);
  const linkOpen = useStore((s) => s.link === "open");
  const role = useStore((s) => s.user?.role);
  const local = useStore((s) => s.local);
  const shared = !local && !!role && role !== "owner";

  return (
    <div className="t-page">
      <div className="t-page-head">
        <ShowSidebarButton />
        <Icon icon={HomeIcon} size="sm" />
        <h1>Home</h1>
      </div>
      <div className="t-page-body">
        <div className="t-page-column">
          <QuickStart />
          <HomeUsage />
          <Inbox />
          <section className="t-section" aria-labelledby="t-home-runners">
            <div className="t-section-head">
              <h2 id="t-home-runners">Runners</h2>
            </div>
            {runners.length === 0 ? (
              <EmptyState
                icon={<Icon icon={ComputerDesktopIcon} size="lg" />}
                title={!linkOpen ? "Connecting…" : shared ? "No runners shared with you yet" : "No runner has connected yet"}
                description={!linkOpen ? undefined : shared ? "Ask the owner to share a runner with you in Settings → Runners." : local ? "This computer's runner starts with Tether and shows up here in a moment. Add an SSH host from the sidebar to run sessions there too." : "Start the runner on a machine with TETHER_URL and TETHER_TOKEN set, and it shows up here."}
              />
            ) : (
              <div className="t-runner-grid" role="list">
                {runners.map((r) => (
                  <RunnerCard key={r.id} runner={r} linkOpen={linkOpen} />
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

/**
 * Home's message box: the new-session draft (DraftSession.tsx) in place, on the runner and folder
 * New session would pick (newSession.ts draftTarget) until others are chosen here. Sending starts
 * the session and opens it.
 */
function QuickStart() {
  const runners = useStore((s) => s.runners);
  const [place, setPlace] = useState<{ runnerId: string; path: string }>();
  const target = place && runners.some((r) => r.online && r.id === place.runnerId) ? place : draftTarget({ page: "home" }, { runners, projects: {} });
  if (!target) return null;
  return (
    <section className="t-section" aria-label="New session">
      {/* The folder: the one chosen here, else the draft's own pick for the runner (its last, or its newest project). */}
      <DraftSession embedded runnerId={target.runnerId} path={place?.runnerId === target.runnerId ? place.path : undefined} onPlace={(runnerId, path) => setPlace({ runnerId, path })} />
    </section>
  );
}

const KIND_LABEL: Record<InboxKind, string> = { needs: "Needs you", failed: "Failed", finished: "Finished", working: "Working", watching: "Watching", scheduled: "Scheduled" };

/** One ranked list of what needs you, across runners (SPEC §10). */
function Inbox() {
  const summaries = useStore((s) => s.summaries);
  const runners = useStore((s) => s.runners);
  const now = useNow();
  const rows = useMemo(() => inbox(summaries), [summaries]);
  const many = runners.filter((r) => r.online).length > 1;
  // Desktop app: SSH hosts still connecting (or failing to): their sessions show here once they're in.
  const linkOpen = useStore((s) => s.link === "open");
  const hosts = useHosts((s) => s.hosts);
  const waits = linkOpen ? hosts.flatMap((h) => {
    const w = hostWait(h, runners.find((r) => r.id === h.runnerId)?.online);
    return w && w.kind !== "off" ? [{ host: h, wait: w }] : [];
  }) : [];
  const unread = rows.filter((r) => r.inbox === "failed" || r.inbox === "finished" || (r.failure && needsHarnessLogin(r.failure)));
  // A session on a host that isn't connected: the host connects first (hostConnect.ts).
  const markRead = (r: InboxRow) => void runnerReady(r.runnerId).then(() => rpc(r.runnerId, "setRead", { sessionId: r.id, read: true })).catch(() => {});
  // One group per kind, in the inbox's order (what needs you first).
  const groups: { kind: InboxKind; rows: InboxRow[] }[] = [];
  for (const r of rows) {
    const g = groups.at(-1);
    if (g?.kind === r.inbox) g.rows.push(r);
    else groups.push({ kind: r.inbox, rows: [r] });
  }
  return (
    <section className="t-section" aria-labelledby="t-home-inbox">
      <div className="t-section-head t-inbox-head">
        <h2 id="t-home-inbox">Sessions</h2>
        <span className="t-inbox-actions">
          {unread.length > 1 && <Button label="Mark all read" size="sm" variant="ghost" onClick={() => unread.forEach(markRead)} />}
        </span>
      </div>
      {waits.length > 0 && (
        <div className="t-home-host-waits">
          {waits.map(({ host, wait }) => (
            <HostWaitLine key={host.id} host={host} wait={wait} />
          ))}
        </div>
      )}
      {rows.length === 0 ? (
        <div className="t-empty-card">Finished and failed turns show here until you look at them.</div>
      ) : (
        groups.map((g) => (
          <div key={g.kind} className={`t-inbox-group ${g.kind}`}>
            <div className="t-inbox-kind">
              <span className={`t-inbox-mark ${g.kind}`} aria-hidden="true" />
              {KIND_LABEL[g.kind]}
              <span className="t-inbox-count">{g.rows.length}</span>
            </div>
            <div className="t-inbox t-list" role="list" aria-label={KIND_LABEL[g.kind]}>
              {g.rows.map((r) => {
                const login = r.failure && !isApiBilling(r.billing) && needsHarnessLogin(r.failure);
                return (
                  <div key={`${r.runnerId}:${r.id}`} className={`t-inbox-row ${r.inbox}`} role="listitem" data-session={r.id}>
                    <button type="button" className="t-inbox-main" onClick={() => openSession(r.runnerId, r.id)}>
                      <span className="t-inbox-line">
                        <HarnessGlyph harness={r.harness} />
                        <span className={`t-inbox-title${isApiBilling(r.billing) ? " t-api-title" : ""}`} title={isApiBilling(r.billing) ? r.billing?.label : r.title}>
                          <UnknownBillingMarker billing={r.billing} />
                          {r.title || "Untitled"}
                        </span>
                        <span className="t-inbox-meta">
                          <span className="t-proj">{folderName(r.projectPath)}</span>
                          {many && <span className="t-proj">· {runners.find((x) => x.id === r.runnerId)?.name ?? r.runnerId}</span>}
                          <span>· {shortAgo(r.updatedAt, now)}</span>
                        </span>
                      </span>
                      {((r.inbox === "needs" && (r.requests ?? 0) > 1) || (r.queued ?? 0) > 0 || r.scheduledAt !== undefined || (r.watching && r.status !== "running")) && (
                        <span className="t-inbox-sub">
                          {r.inbox === "needs" && (r.requests ?? 0) > 1 && <span>{r.requests} requests</span>}
                          {(r.queued ?? 0) > 0 && <span>{r.queued} queued{r.queuePaused ? ", paused" : ""}</span>}
                          {r.scheduledAt !== undefined && <span>Scheduled {whenLabel(r.scheduledAt, now).replace(/^at /, "")}</span>}
                          {r.watching && r.status !== "running" && <span className="t-watching" title={watchingTitle(r.watching)}>{watchingChip(r.watching, now)}</span>}
                        </span>
                      )}
                      {r.failure && (r.inbox === "failed" || login) && <span className="t-inbox-why">{r.failure}</span>}
                    </button>
                    {login && <HarnessLoginLink runnerId={r.runnerId} harness={r.harness} />}
                    {(r.inbox === "failed" || r.inbox === "finished" || login) && (
                      <IconButton label={`Mark ${r.title || "this session"} read`} tooltip="Mark read" size="sm" variant="ghost" icon={<Icon icon={CheckIcon} />} onClick={() => markRead(r)} />
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))
      )}
    </section>
  );
}

/**
 * A runner on Home: one compact card. Its name and kind, how it is (connected, what works there,
 * what needs you), its agents as glyphs (versions on hover), and the rest (Ping, Rename, Forget)
 * in its menu.
 */
function RunnerCard({ runner, linkOpen }: { runner: KnownRunner; linkOpen: boolean }) {
  const now = useNow();
  const [check, setCheck] = useState<string>();
  // A ping result describes one connection; it means nothing after a reconnect or a drop.
  const conn = `${runner.online && linkOpen}:${runner.connectedAt}`;
  const [checkedConn, setCheckedConn] = useState(conn);
  if (checkedConn !== conn) {
    setCheckedConn(conn);
    setCheck(undefined);
  }
  const status = runnerStatus(runner, linkOpen, now);
  const summaries = useStore((s) => s.summaries);
  const waiting = useMemo(() => waitingOn(summaries, runner.id), [summaries, runner.id]);
  const working = useMemo(() => Object.values(summaries[runner.id]?.sessions ?? {}).filter((x) => x.status === "running" && !x.parentSessionId && !x.archived).length, [summaries, runner.id]);
  // In the desktop app: the runner on this computer, or one of its SSH hosts.
  const local = useStore((s) => s.local);
  const isLocal = local && runner.id === LOCAL_RUNNER_ID;
  // An SSH host's own state: "Not connected" (Connect in the menu), not a runner gone offline.
  const host = useHosts((s) => (local && !isLocal ? hostOfRunner(s.hosts, runner.id) : undefined));
  // A host reached through Foliation, or a runner of the web app's this Mac never set up (it can be hidden).
  const kind = isLocal ? "This computer" : !local ? undefined : host ? (host.path === "foliation" ? "Host · Foliation" : "SSH host") : runner.via === "cloud" ? "Web app" : "SSH host";
  const hide = local && !host && runner.via === "cloud" && hostsBridge()?.setCloudHidden;
  const hostConn = host ? hostConnection(host) : undefined;
  const wait = hostWait(host, runner.online);
  const [renaming, setRenaming] = useState(false);
  const [renameBusy, setRenameBusy] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const editingName = useRef(false);
  useEffect(() => { if (renaming) { nameInput.current?.focus(); nameInput.current?.select(); } }, [renaming]);
  const finishName = (save: boolean) => {
    if (!editingName.current) return;
    editingName.current = false;
    const name = nameInput.current?.value.trim() ?? "";
    setRenaming(false);
    // Blank goes back to the default name.
    if (save && name !== runner.name) {
      setRenameBusy(true);
      rpc(runner.id, "setRunnerName", { name })
        .catch((e) => setCheck(`Couldn't rename: ${(e as Error).message}`))
        .finally(() => setRenameBusy(false));
    }
  };
  const canRename = linkOpen && runner.online && accessOf(runner) === "manage";
  const ping = async () => {
    const t0 = performance.now();
    try {
      await rpc(runner.id, "ping", {});
      setCheck(`answered in ${Math.round(performance.now() - t0)} ms`);
    } catch (e) {
      setCheck((e as Error).message);
    }
  };
  const live = linkOpen && runner.online;
  const line = live
    ? [status.label, working ? `${working} working` : "", waiting.length ? `${waiting.length} need${waiting.length === 1 ? "s" : ""} you` : "", check ?? ""].filter(Boolean).join(" · ")
    : [host && linkOpen ? (wait?.kind === "failed" ? "Couldn't connect" : HOST_STATE_LABEL[host.state]) : status.label, check ?? ""].filter(Boolean).join(" · ");
  const menu = [
    ...(host && hostConn === "connect" ? [<DropdownMenuItem key="connect" label="Connect" onClick={() => void hostsBridge()?.connect(host.id)} />] : []),
    ...(host && wait?.kind === "failed" && !wait.trying ? [<DropdownMenuItem key="retry" label="Retry now" onClick={() => void hostsBridge()?.connect(host.id).catch(() => {})} />] : []),
    ...(host && hostConn === "disconnect" ? [<DropdownMenuItem key="disconnect" label="Disconnect" onClick={() => void hostsBridge()?.disconnect(host.id)} />] : []),
    ...(live && !isLocal ? [<DropdownMenuItem key="ping" label="Ping" onClick={() => void ping()} />] : []),
    ...(canRename ? [<DropdownMenuItem key="rename" label="Rename" isDisabled={renameBusy} onClick={() => { editingName.current = true; setRenaming(true); }} />] : []),
    ...(linkOpen && !runner.online && !host && runner.via !== "cloud" ? [<DropdownMenuItem key="forget" label="Forget" onClick={() => forgetRunner(runner.id)} />] : []),
    ...(hide ? [<DropdownMenuItem key="hide" label="Hide from this Mac" description="Settings → Foliation shows it again" onClick={() => void hostsBridge()?.setCloudHidden?.(runner.id, true).catch(() => {})} />] : []),
  ];

  return (
    <div className={`t-runner-card${live ? "" : " offline"}`} role="listitem">
      <div className="t-runner-card-head">
        <RunnerDot runner={runner} now={now} />
        {renaming ? (
          <input ref={nameInput} className="t-title-input t-runner-card-name" aria-label="Computer name" placeholder="Name (blank for default)" defaultValue={runner.name} maxLength={60} onBlur={() => finishName(true)} onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === "Escape") { e.preventDefault(); finishName(e.key === "Enter"); }
          }} />
        ) : (
          <span className="t-runner-card-name" title={runner.hostname && runner.hostname !== runner.name ? runner.hostname : undefined}>
            {runner.name || runner.id}
          </span>
        )}
        {kind && <span className="t-runner-card-kind">{kind}</span>}
        {menu.length > 0 && (
          <DropdownMenu
            renderTrigger={(p) => (
              <button type="button" className="t-runner-card-more" {...p} aria-label={`${runner.name || runner.id} menu`} title="More">
                <EllipsisHorizontalIcon aria-hidden />
              </button>
            )}
          >
            {menu}
          </DropdownMenu>
        )}
      </div>
      <div className="t-runner-card-status">{line}</div>
      {runner.harnesses.length > 0 ? (
        <div className="t-runner-card-agents" aria-label="Agents">
          {runner.harnesses.map((h) => (
            <span key={h.id} className="t-runner-card-agent" title={`${HARNESS_LABELS[h.id] ?? h.id} ${h.version}`}>
              <HarnessGlyph harness={h.id} />
              <span>{HARNESS_LABELS[h.id] ?? h.id}</span>
            </span>
          ))}
        </div>
      ) : (
        live && <div className="t-runner-card-status">No agents found</div>
      )}
      {waiting.length > 0 && (
        <span className="t-runner-waiting">
          <span className="t-needs">Needs you:</span>
          {waiting.map((w) => (
            <button key={w.id} type="button" className="t-link" onClick={() => openSession(runner.id, w.id)}>
              {w.title || "Untitled"}
            </button>
          ))}
        </span>
      )}
    </div>
  );
}
