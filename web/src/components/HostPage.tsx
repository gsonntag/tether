// An SSH host's page (the desktop app; docs/notes/desktop-plan.md, PR 4), after Railyard's
// HostPage: its status and setup checklist (with the fixes the app can run or help with), the
// harnesses its runner found with their versions and sign-in, its sessions, and the connection's
// tools: Always connect, Connect or Disconnect, Check again, Update runner, Remove. A host that isn't
// connected has Connect in its header too.
// Signed in with Foliation, a guest host has "Connect through" (Foliation, SSH if Foliation is down;
// Foliation only; SSH only): through Foliation it has no Connect, Disconnect or Always connect (that
// comes back with SSH). A host Tether set up itself moves with Move to Foliation (its runner restarted
// when idle, a web app token put there; Take off the web app undoes it, also signed out: the file goes
// over SSH, and its token waits for the next sign-in to be revoked). One that also runs the web
// app's tether-runner gets the guided move to one runner instead: each step's script shown, run in an
// assisted terminal only after a confirm and Enter.
// A guest host (it uses the Tether runner already there, docs/notes/desktop-plan.md, "Guest mode") has no
// Update runner: that runner is run by its own service, and Tether never updates, restarts or
// removes it; Remove takes away only Tether's own file there. Its page says which other apps use the
// runner (hello's `upstreams`). A host Tether set up itself offers "Switch to the runner already on
// this host" when its check found one.
// Everything about the host comes from the app's main process (desktop.ts); its runner's harnesses
// and sessions come from the server like any runner's.

import { useEffect, useMemo, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { CheckIcon, ChevronRightIcon, CommandLineIcon, ExclamationTriangleIcon, PlusIcon, ServerIcon, SignalIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { TermView } from "./TermView";
import { harnessLoginHref, type HarnessLoginStatus } from "../../../shared/harnessLogin";
import { HARNESS_LABELS, type HarnessId } from "../../../shared/transcript";
import { rpc } from "../connection";
import { alsoUsedBy, bridgeError, HOST_STATE_LABEL, hostConnection, hostDot, hostPathLabel, hostsBridge, midSentence, splitSteps, useHosts, VIA_LABEL, viaOf, type HostAction, type HostStep, type HostVia, type HostView, type MoveStep } from "../desktop";
import type { RunnerInfo } from "../../../shared/protocol";
import { navigate, openSession } from "../route";
import { folderName, recentSessions } from "../sessionList";
import { newSessionDraft, useStore } from "../store";
import { FixTerminal } from "./FixTerminal";
import { PageFrame } from "./PageFrame";
import { HarnessGlyph, shortAgo } from "./SessionRow";
import { ShowSidebarButton } from "./SidebarToggle";
import { useNow } from "./useNow";

export function HostPage({ hostId }: { hostId: string }) {
  const host = useHosts((s) => s.hosts.find((h) => h.id === hostId));
  const loaded = useHosts((s) => s.loaded);
  const runner = useStore((s) => (host?.runnerId ? s.runners.find((r) => r.id === host.runnerId && r.online) : undefined));
  const [terminal, setTerminal] = useState(false);
  if (!host) return <PageFrame title="Host">{loaded ? <div className="t-inline-status">This host isn't in the list any more.</div> : <div className="t-inline-status">Loading…</div>}</PageFrame>;
  return (
    <div className="t-page t-host-page" data-host={host.id}>
      <div className="t-page-head">
        <ShowSidebarButton />
        <Icon icon={ServerIcon} size="sm" />
        <h1>{host.name}</h1>
        <span className="t-host-alias">{host.alias}</span>
        <span className={`t-host-dot ${hostDot(host.state)}`} role="img" aria-label={HOST_STATE_LABEL[host.state]} title={HOST_STATE_LABEL[host.state]} />
        <span className="t-grow" />
        {!runner && hostConnection(host) === "connect" && host.setupDone && (
          <button type="button" className="t-head-button" onClick={() => void hostsBridge()?.connect(host.id)}>
            <Icon icon={SignalIcon} size="sm" />
            <span>Connect</span>
          </button>
        )}
        {runner && (
          <button type="button" className="t-head-button" aria-pressed={terminal} onClick={() => setTerminal((t) => !t)}>
            <Icon icon={CommandLineIcon} size="sm" />
            <span>Terminal</span>
          </button>
        )}
        {runner && (
          <button type="button" className="t-head-button" onClick={() => newSessionDraft({ runnerId: runner.id })}>
            <Icon icon={PlusIcon} size="sm" />
            <span>New session on {host.name}</span>
          </button>
        )}
      </div>
      <div className="t-host-split">
        <div className="t-page-body">
          <div className="t-page-column">
            <StatusSection host={host} runner={runner} />
            <HarnessesSection host={host} online={!!runner} harnesses={runner?.harnesses ?? []} />
            <SessionsSection host={host} />
            {host.oneRunner && (host.twoRunners || !(host.oneRunner.done.move_merge === 0 && viaOf(host) !== "ssh")) && <OneRunnerGuide host={host} />}
            <ToolsSection host={host} runner={runner} />
          </div>
        </div>
        {terminal && runner && <HostTerminal runnerId={runner.id} folder={runner.userHome ?? "~"} name={host.name} onClose={() => setTerminal(false)} />}
      </div>
    </div>
  );
}

function StatusSection({ host, runner }: { host: HostView; runner?: RunnerInfo }) {
  const { passed, current, later } = splitSteps(host.steps);
  const [showPassed, setShowPassed] = useState(false);
  const links = host.steps.flatMap((s) => s.links ?? []);
  const path = host.state === "connected" ? hostPathLabel(host) : undefined;
  const status = host.state === "connected" ? (path ? `Connected · ${path}` : "Connected") : host.state === "attention" && !current ? "Not set up yet" : HOST_STATE_LABEL[host.state];
  return (
    <section className="t-section" aria-labelledby="t-host-status">
      <div className="t-section-head">
        <h2 id="t-host-status">Status</h2>
      </div>
      <div className="t-host-status" aria-live="polite">
        {status}
        {/* Why the connection is down; a failed step says it itself below. */}
        {host.detail && host.state !== "connected" && !(current && current.status !== "running") ? <span className="t-host-detail"> · {host.detail}</span> : null}
      </div>
      {host.use === "guest" && host.setupDone && <GuestRunnerNote host={host} runner={runner} />}
      {host.steps.length > 0 && (
        <div className="t-checklist" aria-label="Setup checklist">
          {passed.length > 0 && (
            <>
              <button type="button" className="t-check-summary" aria-expanded={showPassed} onClick={() => setShowPassed(!showPassed)}>
                <span className={`t-tree-chev${showPassed ? " open" : ""}`} aria-hidden="true">
                  <Icon icon={ChevronRightIcon} size="sm" />
                </span>
                <Icon icon={CheckIcon} size="sm" />
                {passed.length === host.steps.length ? `Setup: all ${passed.length} checks passed` : `${passed.length} check${passed.length === 1 ? "" : "s"} passed`}
              </button>
              {showPassed && (
                <ul className="t-check-list">
                  {passed.map((s) => (
                    <li key={s.id} className="t-check-ok">
                      <Icon icon={CheckIcon} size="sm" />
                      <span className="t-check-label">{s.label}</span>
                      {s.note && <span className="t-check-note">{s.note}</span>}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
          {current && <CurrentStep host={host} step={current} />}
          {later.length > 0 && <div className="t-check-later">Not checked yet: {later.map((s) => s.label).join(", ")}</div>}
          {links.map((l) => (
            <a key={`${l.runnerId}:${l.harness}`} className="t-link" href={harnessLoginHref(l.runnerId, l.harness)}>
              {l.label}
            </a>
          ))}
        </div>
      )}
      {host.error && (
        <div className="t-inline-status error" role="alert">
          {host.error}
        </div>
      )}
    </section>
  );
}

/** The step running now, or the one that needs the person: what's wrong, and its fix. */
function CurrentStep({ host, step }: { host: HostView; step: HostStep }) {
  if (step.status === "running") {
    return (
      <div className="t-check-current running" data-step={step.id}>
        <span className="t-spinner" aria-hidden="true" />
        <span className="t-check-label">{step.label}</span>
        {step.note && <span className="t-check-note">{step.note}</span>}
      </div>
    );
  }
  return (
    <div className="t-check-current failed" data-step={step.id} role="group" aria-label={step.label}>
      <div className="t-check-title">
        <Icon icon={ExclamationTriangleIcon} size="sm" />
        <span className="t-check-label">{step.label}</span>
      </div>
      {step.message && <p className="t-check-message">{step.message}</p>}
      {step.log && step.log.length > 0 && <pre className="t-check-log">{step.log.join("\n")}</pre>}
      {step.action ? <StepFix host={host} action={step.action} /> : <CheckAgain host={host} />}
    </div>
  );
}

function CheckAgain({ host, label = "Check again" }: { host: HostView; label?: string }) {
  return <Button label={label} size="sm" variant="secondary" isDisabled={!!host.busy} onClick={() => void hostsBridge()?.check(host.id)} />;
}

/** A step's fix: a host key to compare and trust, linger with one click, or a terminal running the command. */
function StepFix({ host, action }: { host: HostView; action: HostAction }) {
  const bridge = hostsBridge();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [terminal, setTerminal] = useState<HostAction>();
  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await f();
    } catch (e) {
      setError(bridgeError(e));
    } finally {
      setBusy(false);
    }
  };
  if (!bridge) return null;
  if (action.id === "use_existing" || action.id === "install_separate") return <RunnerChoice host={host} action={action} />;
  if (action.id === "accept_host_key") {
    return host.hostKey ? (
      <HostKeyFix host={host} />
    ) : (
      <div className="t-fix">
        {action.description && <p className="t-fix-text">{action.description}</p>}
        <div className="t-fix-actions">
          <Button label={busy ? "Fetching the key…" : action.label} size="sm" variant="primary" isDisabled={busy || !!host.busy} onClick={() => void run(() => bridge.scanHostKey(host.id))} />
          <CheckAgain host={host} />
        </div>
        {error && <div className="t-inline-status error">{error}</div>}
      </div>
    );
  }
  if (action.kind === "one-click") {
    return (
      <div className="t-fix">
        {action.description && <p className="t-fix-text">{action.description}</p>}
        <div className="t-fix-actions">
          <Button label={busy ? "Working…" : action.label} size="sm" variant="primary" isDisabled={busy || !!host.busy} onClick={() => void run(() => (action.id === "enable_linger" ? bridge.enableLinger(host.id) : action.id === "take_over" ? bridge.takeOver(host.id) : bridge.check(host.id)))} />
          <CheckAgain host={host} />
        </div>
        {error && <div className="t-inline-status error">{error}</div>}
      </div>
    );
  }
  // Assisted: a terminal here runs the exact command; the person types what it asks.
  const assisted = (a: HostAction, primary: boolean) => (
    <div className="t-fix" key={a.id}>
      {a.description && <p className="t-fix-text">{a.description}</p>}
      {a.command && <code className="t-fix-command">{a.command}</code>}
      <div className="t-fix-actions">
        <Button label={a.label} size="sm" variant={primary ? "primary" : "secondary"} isDisabled={!!terminal || !!host.busy} onClick={() => setTerminal(a)} />
        {primary && <CheckAgain host={host} />}
      </div>
    </div>
  );
  return (
    <>
      {assisted(action, true)}
      {action.secondary && assisted(action.secondary, false)}
      {terminal && <FixTerminal hostId={host.id} fix={terminal.id} onClose={() => setTerminal(undefined)} />}
    </>
  );
}

/**
 * The existing step's question: use the Tether runner already on the host (recommended; the consent
 * says every app connected to it gets full owner rights), or install a separate one. For a runner
 * that can't be joined yet, the step's message has the person's steps there, and only the second.
 */
function RunnerChoice({ host, action }: { host: HostView; action: HostAction }) {
  const bridge = hostsBridge()!;
  const [busy, setBusy] = useState<"guest" | "own">();
  const [error, setError] = useState<string>();
  const choose = async (choice: "guest" | "own") => {
    setBusy(choice);
    setError(undefined);
    try {
      await bridge.chooseRunner(host.id, choice);
    } catch (e) {
      setError(bridgeError(e));
    } finally {
      setBusy(undefined);
    }
  };
  const options = [action, action.secondary].filter((a): a is HostAction => !!a);
  return (
    <div className="t-fix t-runner-choice" role="group" aria-label="Which runner to use">
      {options.map((a) => {
        const choice = a.id === "use_existing" ? "guest" : "own";
        return (
          <div key={a.id} className={`t-runner-option${a.recommended ? " recommended" : ""}`}>
            <div className="t-runner-option-head">
              <Button label={busy === choice ? "Working…" : a.label} size="sm" variant={a.recommended ? "primary" : "secondary"} isDisabled={!!busy || !!host.busy} onClick={() => void choose(choice)} />
              {a.recommended && <span className="t-runner-recommended">Recommended</span>}
            </div>
            {a.description && <p className="t-fix-text">{a.description}</p>}
          </div>
        );
      })}
      {action.id === "install_separate" && (
        <div className="t-fix-actions">
          <CheckAgain host={host} />
        </div>
      )}
      {error && <div className="t-inline-status error">{error}</div>}
    </div>
  );
}

/** The host's key as ssh-keyscan fetched it: compare, then trust it (exactly these keys) or not. */
function HostKeyFix({ host }: { host: HostView }) {
  const bridge = hostsBridge()!;
  const scan = host.hostKey!;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const ed = scan.keys.find((k) => k.type === "ssh-ed25519");
  const where = scan.port === 22 ? scan.hostname : `${scan.hostname} port ${scan.port}`;
  return (
    <div className="t-fix t-host-key">
      <p className="t-fix-text">
        {host.alias} ({where}) presents this host key. Compare the fingerprint with the host's before you trust it: on the host, <code>ssh-keygen -lf /etc/ssh/ssh_host_{ed ? "ed25519" : (scan.keys[0]?.name ?? "ed25519").toLowerCase()}_key.pub</code> prints it.
      </p>
      <dl className="t-fingerprints">
        {scan.keys.map((k) => (
          <div key={k.fingerprint} className="t-fingerprint">
            <dt>{k.name}</dt>
            <dd>
              <code>{k.fingerprint}</code>
            </dd>
          </div>
        ))}
      </dl>
      <div className="t-fix-actions">
        <Button
          label={busy ? "Trusting…" : "Trust and connect"}
          size="sm"
          variant="primary"
          isDisabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(undefined);
            try {
              await bridge.acceptHostKey(
                host.id,
                scan.keys.map((k) => k.fingerprint),
              );
            } catch (e) {
              setError(bridgeError(e));
            } finally {
              setBusy(false);
            }
          }}
        />
        <Button label="Don't trust" size="sm" variant="secondary" isDisabled={busy} onClick={() => void bridge.rejectHostKey(host.id)} />
      </div>
      {error && <div className="t-inline-status error">{error}</div>}
    </div>
  );
}

const SIGN_IN_TEXT: Partial<Record<HarnessLoginStatus["state"], string>> = { signedIn: "Signed in", signedOut: "Not signed in", unavailable: "Not installed", unknown: "Sign-in unknown" };

function HarnessesSection({ host, online, harnesses }: { host: HostView; online: boolean; harnesses: { id: HarnessId; version: string }[] }) {
  const linkOpen = useStore((s) => s.link === "open");
  const [status, setStatus] = useState<Record<string, HarnessLoginStatus["state"]>>({});
  const key = harnesses.map((h) => h.id).join(",");
  useEffect(() => {
    if (!online || !linkOpen || !host.runnerId) return;
    let gone = false;
    for (const h of harnesses) {
      void rpc(host.runnerId, "harnessLoginStatus", { harness: h.id }, 15_000).then(
        (s) => !gone && setStatus((x) => ({ ...x, [h.id]: s.state })),
        () => !gone && setStatus((x) => ({ ...x, [h.id]: "unknown" })),
      );
    }
    return () => {
      gone = true;
    };
  }, [online, linkOpen, host.runnerId, key]);
  return (
    <section className="t-section" aria-labelledby="t-host-harnesses">
      <div className="t-section-head">
        <h2 id="t-host-harnesses">Harnesses</h2>
      </div>
      {!online || !host.runnerId ? (
        <div className="t-host-quiet">Shown once {host.name} is connected.</div>
      ) : harnesses.length === 0 ? (
        <div className="t-host-quiet">No harness found on {host.name}. Install Claude Code, Codex, Antigravity or OpenCode there.</div>
      ) : (
        <div className="t-list" role="list" aria-label={`Harnesses on ${host.name}`}>
          {harnesses.map((h) => (
            <div key={h.id} className="t-list-row t-host-harness" role="listitem">
              <HarnessGlyph harness={h.id} />
              <span className="t-list-title">{HARNESS_LABELS[h.id] ?? h.id}</span>
              <span className="t-list-sub">{h.version}</span>
              <span className="t-grow" />
              <span className="t-list-sub">{status[h.id] ? SIGN_IN_TEXT[status[h.id]!] : "Checking…"}</span>
              {status[h.id] === "signedOut" && (
                <a className="t-link" href={harnessLoginHref(host.runnerId!, h.id)}>
                  Sign in…
                </a>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function SessionsSection({ host }: { host: HostView }) {
  const summaries = useStore((s) => s.summaries);
  const now = useNow();
  const rows = useMemo(() => (host.runnerId ? recentSessions(summaries, "", host.runnerId).slice(0, 12) : []), [summaries, host.runnerId]);
  return (
    <section className="t-section" aria-labelledby="t-host-sessions">
      <div className="t-section-head">
        <h2 id="t-host-sessions">Sessions</h2>
      </div>
      {rows.length === 0 ? (
        <div className="t-host-quiet">No sessions on {host.name} yet.</div>
      ) : (
        <div className="t-list" role="list" aria-label={`Sessions on ${host.name}`}>
          {rows.map((r) => (
            <button key={r.id} type="button" role="listitem" className="t-list-row t-host-session" onClick={() => openSession(r.runnerId, r.id)}>
              <HarnessGlyph harness={r.harness} />
              <span className="t-list-title">{r.title || "Untitled"}</span>
              <span className="t-grow" />
              <span className="t-list-sub">
                {folderName(r.projectPath)} · {r.status === "running" ? "working" : shortAgo(r.updatedAt, now)}
              </span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

/** The runner a guest uses (under its status): who runs it, its build, and which other apps use it too. */
function GuestRunnerNote({ host, runner }: { host: HostView; runner?: RunnerInfo }) {
  const name = host.guest?.name && host.guest.name !== host.runnerId ? `${host.guest.name} (${host.runnerId})` : (host.runnerId ?? "");
  const build = runner?.build;
  const others = alsoUsedBy(runner?.upstreams);
  return (
    <>
      <div className="t-host-quiet">
        Uses {name}, the runner already on {host.alias}, run by its own service{host.guest?.service ? ` (${host.guest.service})` : ""}.
        {build ? ` Runner build ${build.commit}${build.behind ? `, ${build.behind} behind` : ""}.` : ""} Tether on this computer never updates, restarts or removes it: update it on {host.alias}.
      </div>
      {others.length > 0 && (
        <div className="t-host-quiet t-host-also" aria-label="Also used by">
          Also used by: {others.join(", ")}
        </div>
      )}
    </>
  );
}

/**
 * What switching does, as the confirmation says it: the runner there is verified before this
 * computer's own one stops; the old runner's files stay where they are (nothing is merged); what
 * shows under the runner there is what any runner on the host reads (the harnesses' own files).
 */
export function SwitchConsequences({ alias, short }: { alias: string; short: string }) {
  return (
    <>
      <p className="t-fix-text">
        This computer first connects to {short}; only once that works does Tether stop this computer's own runner on {alias} (tether-desktop-runner) and remove its service. If anything fails on the way, nothing is switched. Sessions running in the old runner stop.
      </p>
      <p className="t-fix-text">
        Its files stay in <code>~/.tether</code> and are not moved or merged: its settings, the keys and accounts added to it, the names, pins, notices and API costs of its sessions, and Codex threads on its API keys. {short} doesn't show those. The conversations on your harnesses' own sign-ins are the harnesses' files in your home folder on {alias} (such as <code>~/.claude</code> and <code>~/.codex</code>), which any runner there reads, so {short} lists them as its own sessions.
      </p>
      <p className="t-fix-text">
        Every app connected to a runner gets full owner rights on it, this computer and your web app alike. Tether on this computer never updates, restarts or removes {short}.
      </p>
    </>
  );
}

/** A host Tether set up itself, where its check found a runner that takes more apps: switch to it (confirmed). */
function SwitchToExisting({ host }: { host: HostView }) {
  const bridge = hostsBridge()!;
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const e = host.existing!;
  const name = e.name && e.name !== e.runnerId ? `${e.name} (${e.runnerId})` : (e.runnerId ?? "the runner there");
  const short = e.name ?? e.runnerId ?? "it";
  return (
    <div className="t-fix t-switch-runner" role="group" aria-label="Switch to the runner already on this host">
      <p className="t-fix-text">
        {host.alias} also runs {name}{e.service ? `, as the ${e.service} service` : ""}, the runner your web app uses. This computer can use it instead of its own: one runner, the same sessions in both apps.
      </p>
      {!confirm ? (
        <div className="t-fix-actions">
          <Button label="Switch to the runner already on this host…" size="sm" variant="secondary" isDisabled={!!host.busy} onClick={() => setConfirm(true)} />
        </div>
      ) : (
        <>
          <SwitchConsequences alias={host.alias} short={short} />
          <div className="t-fix-actions">
            <Button
              label={busy ? "Switching…" : `Switch to ${short}`}
              size="sm"
              variant="primary"
              isDisabled={busy || !!host.busy}
              onClick={async () => {
                setBusy(true);
                setError(undefined);
                try {
                  await bridge.switchToExisting(host.id);
                  setConfirm(false);
                } catch (x) {
                  setError(bridgeError(x));
                } finally {
                  setBusy(false);
                }
              }}
            />
            <Button label="Cancel" size="sm" variant="ghost" isDisabled={busy} onClick={() => setConfirm(false)} />
          </div>
        </>
      )}
      {error && <div className="t-inline-status error">{error}</div>}
    </div>
  );
}

function ToolsSection({ host, runner }: { host: HostView; runner?: RunnerInfo }) {
  const bridge = hostsBridge()!;
  const guest = host.use === "guest";
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await f();
    } catch (e) {
      setError(bridgeError(e));
    } finally {
      setBusy(false);
    }
  };
  const connected = hostConnection(host) === "disconnect";
  const ssh = viaOf(host) === "ssh";
  return (
    <section className="t-section" aria-labelledby="t-host-tools">
      <div className="t-section-head">
        <h2 id="t-host-tools">Connection and tools</h2>
      </div>
      <ConnectThrough host={host} />
      <StillOnWebApp host={host} />
      {ssh && (
        <label className="t-check-row">
          <input type="checkbox" checked={host.always} onChange={(e) => void run(() => bridge.setAlways(host.id, e.currentTarget.checked))} />
          Always connect
          <span className="t-host-quiet">{host.always ? "whenever Tether opens" : "off: Tether connects only when you press Connect"}</span>
        </label>
      )}
      <div className="t-fix-actions">
        {!ssh ? null : connected ? <Button label="Disconnect" size="sm" variant="secondary" isDisabled={busy || !!host.busy} onClick={() => void run(() => bridge.disconnect(host.id))} /> : <Button label="Connect" size="sm" variant="secondary" isDisabled={busy || !!host.busy} onClick={() => void run(() => bridge.connect(host.id))} />}
        <Button label="Check again" size="sm" variant="secondary" isDisabled={busy || !!host.busy} onClick={() => void run(() => bridge.check(host.id))} />
        {!guest && <Button label={host.busy === "update" ? "Updating…" : "Update runner"} size="sm" variant="secondary" isDisabled={busy || !!host.busy || !host.updateAvailable} onClick={() => void run(() => bridge.update(host.id))} />}
        <Button label="Remove host" size="sm" variant="secondary" isDisabled={busy || !!host.busy} onClick={() => setConfirm(true)} />
      </div>
      {guest ? (
        host.osVersion ? <div className="t-host-quiet">{host.osVersion}</div> : null
      ) : (
        <div className="t-host-quiet">
          {host.runtimeId ? `Runner ${host.runtimeId}${host.updateAvailable ? `; this app has ${host.appRuntimeId}` : ""}` : "The runner isn't installed yet."}
          {host.mode ? ` · ${host.mode === "systemd" ? "systemd user service" : host.mode === "launchd" ? "launchd agent" : "background process"}` : ""}
          {host.osVersion ? ` · ${host.osVersion}` : ""}
        </div>
      )}
      <div className="t-host-quiet">
        {ssh ? <>Quitting Tether (or Disconnect) leaves {host.name}'s runner working; it reconnects {host.always ? "when Tether opens" : "when you press Connect"}.</> : <>Quitting Tether leaves {host.name}'s runner working; it is there again whenever Tether runs.</>}
        {!guest && host.existing ? ` ${host.alias} also runs another Tether runner: both see the same harness sessions, so don't work in one session from both at once.` : ""}
      </div>
      {/* With the guided move shown (OneRunnerGuide), its step 5 offers the switch instead. */}
      {!guest && host.setupDone && !host.oneRunner && host.existing?.state === "capable" && <SwitchToExisting host={host} />}
      {!guest && host.setupDone && !host.oneRunner && host.existing?.state === "legacy" && (
        <div className="t-host-quiet">
          To use one runner for both apps: on {host.alias}, add <code>TETHER_UPSTREAMS_DIR=1</code> to its <code>runner.env</code> and restart it ({host.existing.service ?? "tether-runner"}), updating it first if it's older. Then Check again here to switch. Tether never changes or restarts it for you.
        </div>
      )}
      {confirm && (
        <div className="t-fix t-remove-confirm" role="group" aria-label="Remove host">
          {guest ? (
            <p className="t-fix-text">
              Remove {host.name}? Tether disconnects and deletes only its own file in the runner's folder there{host.guest?.upstreamsDir ? <> (<code>{host.guest.upstreamsDir}</code>)</> : null} and its own socket. {host.guest?.name ?? "The runner"}, its service and its sessions keep running for your other apps.
            </p>
          ) : (
            <p className="t-fix-text">
              Remove {host.name}? Tether stops its runner there and deletes <code>~/.tether</code> (the runner, its service and its settings). Sessions running there stop. The harnesses' own transcripts stay.
            </p>
          )}
          <div className="t-fix-actions">
            <Button
              label={host.busy === "remove" ? "Removing…" : "Remove"}
              size="sm"
              variant="primary"
              isDisabled={busy || !!host.busy}
              onClick={() =>
                void run(async () => {
                  await bridge.remove(host.id);
                  navigate({ page: "home" });
                })
              }
            />
            {error && (
              <Button
                label="Remove from this list only"
                size="sm"
                variant="secondary"
                isDisabled={busy || !!host.busy}
                onClick={() =>
                  void run(async () => {
                    await bridge.remove(host.id, true);
                    navigate({ page: "home" });
                  })
                }
              />
            )}
            <Button label="Cancel" size="sm" variant="ghost" icon={<Icon icon={XMarkIcon} size="sm" />} isDisabled={busy} onClick={() => (setConfirm(false), setError(undefined))} />
          </div>
        </div>
      )}
      {error && (
        <div className="t-inline-status error" role="alert">
          {error}
        </div>
      )}
    </section>
  );
}

const VIA_ORDER: HostVia[] = ["foliation", "foliation-only", "ssh"];

/**
 * Connect through (signed in with Foliation, or a host moved there): Foliation (SSH if Foliation is
 * down), Foliation only, or SSH only. A guest's runner is the web app's already, so moving it changes
 * nothing on the host; the app checks the web app lists it first. A host Tether set up itself moves
 * with Move to Foliation (OwnMove), then switches like a guest. Nothing shows in an app before
 * Foliation, or never signed in.
 */
function ConnectThrough({ host }: { host: HostView }) {
  const bridge = hostsBridge();
  const via = viaOf(host);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const signedIn = !!host.link && host.link !== "off";
  // Signed out (the app says so, or no link): nothing to pick; a moved host's StillOnWebApp says the rest.
  if (!bridge?.setVia || (via === "ssh" && (!signedIn || host.signedIn === false))) return null;
  // A guest's runner, or an own host's moved there (its token on the host): on the web app already.
  const guest = (host.use === "guest" || !!host.web) && host.setupDone;
  // From SSH: only once the web app lists its runner and that runner, over SSH, says it's the one there (the app checks again).
  const canMove = guest && (via !== "ssh" || (!!host.onWebApp && !!host.webAppChecked));
  const pick = async (next: HostVia) => {
    if (next === via) return;
    setBusy(true);
    setError(undefined);
    try {
      await bridge.setVia!(host.id, next);
    } catch (e) {
      setError(bridgeError(e));
    } finally {
      setBusy(false);
    }
  };
  const now = hostPathLabel(host);
  return (
    <div className="t-connect-through" role="radiogroup" aria-label="Connect through">
      <div className="t-connect-through-head">
        Connect through
        {now && <span className="t-host-quiet"> · now {midSentence(now)}</span>}
      </div>
      {VIA_ORDER.map((v) => (
        <label key={v} className="t-check-row">
          <input type="radio" name={`via-${host.id}`} checked={via === v} disabled={busy || !!host.busy || (v !== "ssh" && !canMove)} onChange={() => void pick(v)} />
          {VIA_LABEL[v]}
          {v === "foliation" && via === v && host.fallback && <span className="t-host-quiet">Foliation is down: over SSH until it has been back for 2 minutes</span>}
        </label>
      ))}
      {!guest ? (
        !host.setupDone ? (
          <div className="t-host-quiet">{host.name} isn't set up yet.</div>
        ) : host.twoRunners ? (
          <div className="t-host-quiet">{host.alias} runs two Tether runners: move it to one runner first (the steps below), then it can use Foliation.</div>
        ) : bridge.moveToFoliation && host.ownMove ? (
          <OwnMove host={host} signedIn={host.link === "connected"} />
        ) : (
          <div className="t-host-quiet">{`${host.name} needs changes on ${host.alias} to be reached through Foliation: its runner isn't on the web app. It stays on SSH.`}</div>
        )
      ) : via === "ssh" ? (
        <div className="t-host-quiet">
          {host.onWebApp && host.webAppChecked
            ? `${host.runnerId} is on the web app already, so nothing changes on ${host.alias}. Through Foliation its SSH connection stays off and comes back by itself when Foliation is down for 30 seconds.`
            : host.onWebApp && host.path !== "ssh"
              ? `Connect ${host.name} over SSH first: Tether asks its runner there whether it's the one the web app lists.`
              : host.onWebApp
                ? `${host.runnerId} doesn't say it's connected to this web app, so the one the web app lists may be another runner. ${host.name} stays on SSH.`
                : `The web app doesn't list ${host.runnerId} now${host.link === "connected" ? "" : " (this Mac isn't connected to it)"}, so ${host.name} stays on SSH.`}
        </div>
      ) : (
        <div className="t-host-quiet">Always connect{host.alwaysBefore === true ? " (on)" : host.alwaysBefore === false ? " (off)" : ""} comes back with SSH only, and when you sign out of Foliation.</div>
      )}
      {host.web && host.signedIn !== false && bridge.leaveWebApp && <LeaveWebApp host={host} />}
      {host.moveNote && (
        <div className="t-inline-status" role="status">
          {host.moveNote}
        </div>
      )}
      {error && (
        <div className="t-inline-status error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

/**
 * Move to Foliation for a host Tether set up itself, with no other runner there (hosts.cjs moveOwn):
 * what it does on the host is said before the person's click.
 */
function OwnMove({ host, signedIn }: { host: HostView; signedIn: boolean }) {
  const bridge = hostsBridge()!;
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const m = host.ownMove!;
  const id = m.newId ?? host.runnerId;
  const move = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await bridge.moveToFoliation!(host.id, "foliation");
      setConfirm(false);
    } catch (e) {
      setError(bridgeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="t-fix t-own-move" role="group" aria-label="Move to Foliation">
      <p className="t-fix-text">
        {host.name}'s runner is Tether's own, so the web app doesn't have it yet. Move to Foliation puts it there too: then this Mac reaches it through Foliation, and SSH is the fallback.
      </p>
      {m.update && <div className="t-inline-status">Update its runner first (Update runner, below): the one on {host.alias} is older than this app's.</div>}
      {!confirm ? (
        <div className="t-fix-actions">
          <Button label="Move to Foliation…" size="sm" variant="secondary" isDisabled={!signedIn || m.update || !!host.busy} onClick={() => setConfirm(true)} />
          {!signedIn && <span className="t-host-quiet">This Mac isn't connected to the web app now.</span>}
        </div>
      ) : (
        <>
          <ul className="t-fix-list">
            {m.restart && (
              <li>
                Tether restarts its runner on {host.alias} with more than one app allowed (<code>TETHER_UPSTREAMS_DIR=1</code> in <code>~/.tether/runner.env</code>), as Update runner does, and only when nothing runs there.
              </li>
            )}
            {m.newId && (
              <li>
                Its runner id becomes <code>{m.newId}</code> (it was <code>{host.runnerId}</code>: on the web app, <code>runner-mac-…</code> names are your Mac's). Links to its sessions from before stop working.
              </li>
            )}
            <li>
              Tether makes a Foliation service token named <code>{id}</code> (one of the web app's 20) and puts it in <code>~/.tether/config/upstreams.d/cloud.json</code> on {host.alias} (mode 600).
            </li>
            <li>Anyone who owns the web app on Foliation can then run agents and shell commands on {host.alias} from the web.</li>
            <li>Once the web app lists it, the SSH connection ends; it comes back by itself when Foliation has been down for 30 seconds. Sessions and settings stay as they are: it's the same runner.</li>
          </ul>
          <div className="t-fix-actions">
            <Button label={busy ? "Moving…" : `Move ${host.name} to Foliation`} size="sm" variant="primary" isDisabled={busy || !!host.busy} onClick={() => void move()} />
            <Button label="Cancel" size="sm" variant="ghost" isDisabled={busy} onClick={() => setConfirm(false)} />
          </div>
        </>
      )}
      {error && (
        <div className="t-inline-status error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

/** An own host on the web app: its token, and Take off the web app (the file there goes, the token is revoked, back on SSH). */
function LeaveWebApp({ host }: { host: HostView }) {
  const bridge = hostsBridge()!;
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const w = host.web!;
  return (
    <div className="t-host-quiet t-leave-web">
      On the web app as <code>{w.name}</code>
      {w.expiresAt ? `; its token runs until ${new Date(w.expiresAt).toLocaleDateString()}` : ""}.{" "}
      {!confirm ? (
        <button type="button" className="t-link" disabled={!!host.busy} onClick={() => setConfirm(true)}>
          Take off the web app…
        </button>
      ) : (
        <div className="t-fix" role="group" aria-label="Take off the web app">
          <p className="t-fix-text">
            {host.name} goes back to SSH. Tether removes <code>~/.tether/config/upstreams.d/cloud.json</code> from {host.alias} and revokes its token: the web app and your phone lose it. Nothing restarts.
          </p>
          <div className="t-fix-actions">
            <Button
              label={busy ? "Taking it off…" : "Take off the web app"}
              size="sm"
              variant="primary"
              isDisabled={busy || !!host.busy}
              onClick={async () => {
                setBusy(true);
                setError(undefined);
                try {
                  await bridge.leaveWebApp!(host.id);
                  setConfirm(false);
                } catch (e) {
                  setError(bridgeError(e));
                } finally {
                  setBusy(false);
                }
              }}
            />
            <Button label="Cancel" size="sm" variant="ghost" isDisabled={busy} onClick={() => setConfirm(false)} />
          </div>
        </div>
      )}
      {error && (
        <div className="t-inline-status error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

/**
 * Signed out, a host Tether moved to the web app is still there: its token doesn't depend on the
 * sign-in. Take off the web app removes the web app's file over SSH (the host leaves it); revoking the
 * token needs a sign-in, so it stays valid until the next one revokes it (or it's revoked in Foliation).
 * Once taken off, the page says the token still waits.
 */
export function StillOnWebApp({ host }: { host: HostView }) {
  const bridge = hostsBridge();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (host.signedIn !== false || !bridge?.leaveWebApp) return null;
  const signIn = <Button label="Sign in…" size="sm" variant="ghost" onClick={() => navigate({ page: "foliation" })} />;
  if (!host.web) {
    if (!host.webTokenLeft) return null;
    return (
      <div className="t-fix t-still-on-web" role="group" aria-label="Its web app token">
        <p className="t-fix-text">
          {host.name} is off the web app, but its token <code>{host.webTokenLeft}</code> is still valid: revoking it needs a Foliation sign-in. Tether revokes it the next time you sign in, or revoke it in Foliation now (the web app's settings, Service tokens).
        </p>
        <div className="t-fix-actions">{signIn}</div>
      </div>
    );
  }
  const take = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await bridge.leaveWebApp!(host.id);
      setConfirm(false);
    } catch (e) {
      setError(bridgeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="t-fix t-still-on-web" role="group" aria-label="Still on the web app">
      <p className="t-fix-text">
        <strong>This host is still on the web app</strong> as <code>{host.web.name}</code>
        {host.web.label ? ` (${host.web.label})` : ""}. Its token doesn&apos;t depend on your Foliation sign-in, so anyone who owns the web app can still use {host.alias} from the web.
      </p>
      {!confirm ? (
        <div className="t-fix-actions">
          <Button label="Take off the web app…" size="sm" variant="secondary" isDisabled={!!host.busy} onClick={() => setConfirm(true)} />
          {signIn}
        </div>
      ) : (
        <>
          <p className="t-fix-text">
            Tether removes <code>~/.tether/config/upstreams.d/cloud.json</code> from {host.alias} over SSH, so it leaves the web app now. Its token <code>{host.web.name}</code> stays valid until it is revoked, which needs a sign-in: Tether revokes it the next time you sign in, or revoke it in Foliation (the web app's settings, Service tokens). Nothing restarts.
          </p>
          <div className="t-fix-actions">
            <Button label={busy ? "Taking it off…" : "Take off the web app"} size="sm" variant="primary" isDisabled={busy || !!host.busy} onClick={() => void take()} />
            {signIn}
            <Button label="Cancel" size="sm" variant="ghost" isDisabled={busy} onClick={() => setConfirm(false)} />
          </div>
        </>
      )}
      {error && (
        <div className="t-inline-status error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

/** The guided move's terminal steps (README "Moving a host to one runner"): what each does, and what it touches. */
const MOVE_STEP_TEXT: Record<MoveStep, { title: string; what: string; confirm: string }> = {
  move_stop: {
    title: "Stop tether-runner and back up both runners' folders",
    what: "So its code and packages never change under a running runner. The web app shows this host offline until tether-runner starts again, and turns running on tether-runner from the web app stop: Tether can't see those, so check the web app first. Tether's own runner here is not touched. These steps are for Linux hosts with systemd.",
    confirm: "Stop tether-runner on {alias} and copy ~/.tether and ~/.config/tether",
  },
  move_update: {
    title: "Update ~/tether-prod and let it take more than one app",
    what: "With tether-runner stopped: ~/tether-prod to origin/main, its packages installed, and TETHER_UPSTREAMS_DIR=1 added to its runner.env. Note the commit the step before printed: it's the one to go back to.",
    confirm: "Change ~/tether-prod and tether-runner's runner.env on {alias}",
  },
  move_start: {
    title: "Start tether-runner and check its log",
    what: "Look for 'upstreams: cloud (…); more from …/upstreams.d' in its log. If it doesn't start, go back (below) before switching. Tether checks the host again when the terminal ends.",
    confirm: "Start tether-runner on {alias}",
  },
  move_dry_run: {
    title: "Merge the old runner's state: the dry run",
    what: "The merge needs tether-runner stopped for a minute, so this stops it: this Mac and the web app lose the host until it starts again (the next step, or the start step). The dry run changes nothing: it prints every decision. Read it before the next step.",
    confirm: "Stop tether-runner on {alias} for the merge's dry run",
  },
  move_merge: {
    title: "Apply the merge and start tether-runner again",
    what: "It first backs up tether-runner's folders (and prints how to put them back), then merges session names, pins, archive, notices, API costs and short links. API keys and Claude accounts are listed, not copied. tether-runner starts again either way.",
    confirm: "Merge into tether-runner's folders on {alias} and restart it",
  },
};

/** How a step's terminal ended, as the page says it. */
function stepState(code: number | null | undefined): { done: boolean; text: string } | null {
  if (code === undefined) return null;
  if (code === 0) return { done: true, text: "Done." };
  if (code === 130) return { done: false, text: "Not run." };
  return { done: false, text: code === null ? "Closed before it finished." : `It ended with exit ${code}: read its output, fix what it says, and run it again.` };
}

/** One terminal step: its script, the confirm, then its assisted terminal (Enter there runs it). */
function MoveTerminalStep({ host, step, n, enabled, why }: { host: HostView; step: MoveStep; n: number; enabled: boolean; why?: string }) {
  const bridge = hostsBridge()!;
  const [ok, setOk] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const t = MOVE_STEP_TEXT[step];
  const ended = stepState(host.oneRunner?.done[step]);
  const start = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await bridge.confirmMoveStep!(host.id, step);
      setOpen(true);
      setOk(false);
    } catch (e) {
      setError(bridgeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className={`t-move-step${ended?.done ? " is-done" : ""}`} data-step={step}>
      <div className="t-move-step-head">
        <span className="t-move-step-n">{ended?.done ? <Icon icon={CheckIcon} size="sm" /> : n}</span>
        <span className="t-move-step-title">{t.title}</span>
      </div>
      <p className="t-fix-text">{t.what}</p>
      <pre className="t-move-script" aria-label={`What runs on ${host.alias}`}>
        {host.oneRunner?.commands[step]}
      </pre>
      {ended && <div className={`t-inline-status${ended.done ? "" : " error"}`}>{ended.text}</div>}
      {!enabled && why && <div className="t-host-quiet">{why}</div>}
      {open ? (
        <FixTerminal hostId={host.id} fix={step} onClose={() => setOpen(false)} />
      ) : (
        <>
          <label className="t-check-row">
            <input type="checkbox" checked={ok} disabled={!enabled || busy} onChange={(e) => setOk(e.currentTarget.checked)} />
            {t.confirm.replace("{alias}", host.alias)}
          </label>
          <div className="t-fix-actions">
            <Button label={busy ? "Opening…" : ended ? "Run it again…" : "Open the terminal…"} size="sm" variant="secondary" isDisabled={!enabled || !ok || busy} onClick={() => void start()} />
            <span className="t-host-quiet">The terminal shows this script again and runs it only when you press Enter there.</span>
          </div>
        </>
      )}
      {error && (
        <div className="t-inline-status error" role="alert">
          {error}
        </div>
      )}
    </li>
  );
}

/**
 * A host running both the web app's tether-runner and Tether's own runner: the move to one runner, as
 * README "Moving a host to one runner" has it, step by step. Tether never runs these by itself: each
 * terminal step needs its confirm here and Enter in its terminal. Then it uses Foliation as a guest.
 */
function OneRunnerGuide({ host }: { host: HostView }) {
  const bridge = hostsBridge()!;
  const g = host.oneRunner!;
  const [checking, setChecking] = useState(false);
  const done = g.done;
  const idle = g.idle;
  const idleNow = !!idle?.known && idle.busy.length === 0;
  const switched = g.switched;
  const capable = host.existing?.state === "capable";
  if (!bridge.confirmMoveStep) return null;
  return (
    <section className="t-section t-one-runner" aria-labelledby="t-host-one-runner">
      <div className="t-section-head">
        <h2 id="t-host-one-runner">Move to one runner, then Foliation</h2>
      </div>
      <p className="t-fix-text">
        {host.alias} runs the web app's runner (tether-runner, from <code>~/tether-prod</code>) and Tether's own. To reach it through Foliation it needs to be one runner: tether-runner, with this Mac's sessions merged in. These are your steps; Tether runs none of them by itself, and shows each one's script before you run it.
      </p>
      <ol className="t-move-steps">
        <li className={`t-move-step${switched || idleNow ? " is-done" : ""}`} data-step="idle">
          <div className="t-move-step-head">
            <span className="t-move-step-n">{switched || idleNow ? <Icon icon={CheckIcon} size="sm" /> : 1}</span>
            <span className="t-move-step-title">Let work finish</span>
          </div>
          <p className="t-fix-text">No running turns, nothing queued or scheduled on Tether's runner there. End the agents' TUIs in its terminals: they don't move.</p>
          {!switched && (
            <div className="t-fix-actions">
              <Button
                label={checking ? "Checking…" : "Check"}
                size="sm"
                variant="secondary"
                isDisabled={checking}
                onClick={async () => {
                  setChecking(true);
                  try {
                    await bridge.checkIdle?.(host.id);
                  } finally {
                    setChecking(false);
                  }
                }}
              />
              {idle && <span className={`t-host-quiet${idle.known && !idle.busy.length ? "" : " error"}`}>{!idle.known ? (idle.why ?? "Tether couldn't tell.") : idle.busy.length ? `Still working: ${idle.busy.join(", ")}` : "Nothing runs there now."}</span>}
            </div>
          )}
        </li>
        <MoveTerminalStep host={host} step="move_stop" n={2} enabled={!switched && host.twoRunners === true} why={switched ? "Done: Tether uses tether-runner now." : undefined} />
        <MoveTerminalStep host={host} step="move_update" n={3} enabled={!switched && done.move_stop === 0} why={switched ? undefined : "After step 2."} />
        <MoveTerminalStep host={host} step="move_start" n={4} enabled={host.twoRunners === true || switched} why={switched ? "After the switch: it starts tether-runner again (after a dry run you don't want to apply)." : undefined} />
        <li className={`t-move-step${switched ? " is-done" : ""}`} data-step="switch">
          <div className="t-move-step-head">
            <span className="t-move-step-n">{switched ? <Icon icon={CheckIcon} size="sm" /> : 5}</span>
            <span className="t-move-step-title">Switch Tether on this Mac to tether-runner</span>
          </div>
          {switched ? (
            <p className="t-fix-text">Done: Tether uses tether-runner on {host.alias}.</p>
          ) : capable ? (
            <SwitchToExisting host={host} />
          ) : (
            <p className="t-fix-text">Once tether-runner runs and takes more than one app (step 4), Check again (below) finds it and the switch is offered here.</p>
          )}
        </li>
        <MoveTerminalStep host={host} step="move_dry_run" n={6} enabled={switched} why={switched ? undefined : "After the switch (step 5)."} />
        <MoveTerminalStep host={host} step="move_merge" n={7} enabled={switched && done.move_dry_run === 0} why={done.move_dry_run === 0 ? undefined : "After the dry run (step 6) worked."} />
        <li className="t-move-step" data-step="foliation">
          <div className="t-move-step-head">
            <span className="t-move-step-n">8</span>
            <span className="t-move-step-title">Reach it through Foliation</span>
          </div>
          <p className="t-fix-text">With one runner on the web app, Connect through (below) moves it: nothing more changes on {host.alias}.</p>
        </li>
      </ol>
      <details className="t-move-back">
        <summary>Going back</summary>
        <p className="t-fix-text">
          In this order: Remove the host here (only Tether's file and socket go). Stop tether-runner. Only right after a merge that went wrong, put its folders back from the merge's backup (the merge printed how). Take <code>TETHER_UPSTREAMS_DIR=1</code> out of its runner.env, and if you want the old code back, check out the commit step 2 printed in <code>~/tether-prod</code> and run <code>bun install</code> in its runner folder. Start tether-runner, then add the host again with Install a separate runner. The backups from step 2 end in <code>.bak-&lt;time&gt;</code>. README "Moving a host to one runner" has every command.
        </p>
      </details>
    </section>
  );
}

/**
 * A shell on the host, in its home folder, on the right half of its page: the one already open
 * there (a project shell of the home folder), else a new one. Closing the panel leaves it running;
 * End closes it.
 */
function HostTerminal({ runnerId, folder, name, onClose }: { runnerId: string; folder: string; name: string; onClose: () => void }) {
  const [shell, setShell] = useState<string>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let gone = false;
    setShell(undefined);
    setError(undefined);
    void rpc(runnerId, "listShells", { projectPath: folder })
      .then(({ shells }) => shells[0] ?? rpc(runnerId, "newShell", { projectPath: folder }))
      .then((s) => !gone && setShell(s.id))
      .catch((e) => !gone && setError((e as Error).message));
    return () => void (gone = true);
  }, [runnerId, folder]);
  const end = () => {
    if (shell) void rpc(runnerId, "closeShell", { shellId: shell }).catch(() => {});
    onClose();
  };
  return (
    <aside className="t-host-term" aria-label={`Terminal on ${name}`}>
      <div className="t-host-term-head">
        <Icon icon={CommandLineIcon} size="sm" />
        <span className="t-grow">Terminal on {name}</span>
        <button type="button" className="t-link" onClick={end} disabled={!shell}>End</button>
        <button type="button" className="t-side-icon" aria-label="Close terminal" title="Close (keeps it running)" onClick={onClose}>
          <Icon icon={XMarkIcon} size="sm" />
        </button>
      </div>
      <div className="t-host-term-body">
        {error ? <div className="t-inline-status error">{error}</div> : shell ? <TermView key={shell} runnerId={runnerId} cover={false} target={{ shellId: shell }} onStatus={(st) => st === "ended" && onClose()} /> : <div className="t-inline-status">Opening a shell…</div>}
      </div>
    </aside>
  );
}
