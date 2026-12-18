import { useEffect, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Heading } from "@astryxdesign/core/Heading";
import { cleanEmail, type RunnerGrant } from "../../../shared/access";
import type { RunnerBuild } from "../../../shared/protocol";
import { PEER_ACCESS, type PeerAccess } from "../../../shared/peerLink";
import { LOCAL_RUNNER_ID } from "../localMode";
import { rpc } from "../connection";
import { accessOf, type KnownRunner } from "../runners";
import { runnersForPage } from "../settings";
import { useStore } from "../store";

/**
 * Settings → Runners (owners only): each runner you own, its name, and who else it's shared with.
 * People need a share on the Tether app in Foliation first; here you pick which runners they see
 * and whether they can drive them or only view. A viewer share on Foliation only ever views.
 */
export function RunnersSettings({ local = false }: { local?: boolean } = {}) {
  const runners = runnersForPage(useStore((s) => s.runners), "runners");
  const serverBuild = useStore((s) => s.serverBuild);
  if (!runners.length) return <div className="t-inline-status">{local ? "No runner has connected yet." : "No runners of yours have connected yet."}</div>;
  return (
    <>
      {/* Local mode (the desktop app): one person, nobody to share with. */}
      {!local && (
        <p className="t-settings-note">
          Share Tether with someone in Foliation first. They see no runners until you add them to one here. "Can drive" lets them send messages and use terminals. "Can view" lets them read sessions only. Someone with a viewer share in Foliation can only view.
        </p>
      )}
      {runners.map((r) => <RunnerCard key={r.id} runner={r} serverBuild={serverBuild} sharing={!local} peerAccess={local} />)}
    </>
  );
}

export function RunnerCard({ runner, serverBuild: propServerBuild, sharing = true, peerAccess = false }: { runner: KnownRunner; serverBuild?: RunnerBuild; sharing?: boolean; peerAccess?: boolean }) {
  const linkOpen = useStore((s) => s.link === "open");
  const storeServerBuild = useStore((s) => s.serverBuild);
  const serverBuild = propServerBuild ?? storeServerBuild;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [email, setEmail] = useState("");
  const [level, setLevel] = useState<RunnerGrant["access"]>("view");
  const people = runner.shared ?? [];
  const disabled = busy || !linkOpen || !runner.online;
  const build = runner.build;
  const versionText = build ? `${build.commit} · ${build.date}${build.dirty ? " · local changes" : ""}` : runner.version;
  let updateNote: string | undefined;
  if (build?.behind !== undefined && build.behind > 0) {
    const branch = build.branch && build.branch !== "detached" ? build.branch : "main";
    updateNote = `Behind ${branch} by ${build.behind} commit${build.behind === 1 ? "" : "s"}: pull and restart the runner to update`;
  } else if (build?.behind === undefined && serverBuild?.commit && build?.commit && serverBuild.commit !== build.commit) {
    updateNote = `Different from the app's build (${serverBuild.commit}): restart the runner to update`;
  }

  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await f();
      return true;
    } catch (e) {
      setError((e as Error)?.message || "Couldn't save. Update and restart the runner.");
      return false;
    } finally {
      setBusy(false);
    }
  };
  // The runner says hello again with the new list, so the page follows from the runners frame.
  const save = (next: RunnerGrant[]) => run(() => rpc(runner.id, "setRunnerAccess", { people: next }));

  const add = async () => {
    const e = cleanEmail(email);
    if (!e) return setError("Enter an email address.");
    if (people.some((p) => p.email === e)) return setError("Already shared with them.");
    if (await save([...people, { email: e, access: level }])) setEmail("");
  };

  return (
    <section className="t-credential-harness t-runner-card" aria-label={runner.name || runner.id}>
      <Heading level={3}>
        {runner.name || runner.id}
        {!runner.online && <span className="t-credential-status"> · offline</span>}
      </Heading>
      <div className="t-usage-note">
        <span>{versionText}</span>
        {updateNote && <div>{updateNote}</div>}
      </div>
      <NameField runner={runner} disabled={disabled} run={run} />
      {/* The Mac app only: what agents on the person's other computers may do here (SPEC §9a). */}
      {peerAccess && <PeerAccessField runner={runner} disabled={disabled} />}
      {sharing && <>
      <div className="t-share-list" role="list" aria-label="Shared with">
        {people.length === 0 ? (
          <div className="t-inline-status">Not shared with anyone.</div>
        ) : (
          people.map((p) => (
            <div key={p.email} className="t-share-row" role="listitem">
              <span className="t-share-email">{p.email}</span>
              <select
                className="t-select"
                aria-label={`Access for ${p.email}`}
                value={p.access}
                disabled={disabled}
                onChange={(e) => void save(people.map((x) => (x.email === p.email ? { ...x, access: e.target.value as RunnerGrant["access"] } : x)))}
              >
                <option value="view">Can view</option>
                <option value="drive">Can drive</option>
              </select>
              <Button label="Remove" variant="secondary" size="sm" isDisabled={disabled} onClick={() => void save(people.filter((x) => x.email !== p.email))} />
            </div>
          ))
        )}
      </div>
      <form
        className="t-credential-entry"
        onSubmit={(e) => {
          e.preventDefault();
          if (!disabled) void add();
        }}
      >
        <input className="t-search" type="email" placeholder="Email to share with" aria-label={`Share ${runner.name || runner.id} with`} autoCapitalize="off" autoCorrect="off" spellCheck={false} value={email} disabled={disabled} onChange={(e) => setEmail(e.currentTarget.value)} />
        <select className="t-select" aria-label="Access" value={level} disabled={disabled} onChange={(e) => setLevel(e.target.value as RunnerGrant["access"])}>
          <option value="view">Can view</option>
          <option value="drive">Can drive</option>
        </select>
        <Button label="Share" variant="primary" type="submit" isDisabled={disabled || !email.trim()} />
      </form>
      </>}
      {error && <div className="t-inline-status error" role="alert">{error}</div>}
    </section>
  );
}

/** What each level allows, for this runner: the Mac's own runner, or an SSH host. */
export function peerAccessNote(level: PeerAccess, mac: boolean): string {
  if (level === "none") return mac ? "Agents on your SSH hosts can't see or reach sessions here." : "Agents on your other computers can't see or reach sessions here, not even the Mac's.";
  if (level === "message") return mac ? "Agents on your SSH hosts can list and message sessions here, not start new ones." : "Agents on your other computers can list and message sessions here. Sessions on the Mac can also start new ones here, without asking.";
  return mac ? "Agents on your SSH hosts can also ask to start a new session here. Tether asks you first, every time." : "Agents on your other computers can also ask to start a new session here; Tether asks you first. Sessions on the Mac start them without asking.";
}

const PEER_LABELS: Record<PeerAccess, string> = { none: "Nothing", message: "Message existing sessions", start: "Start sessions here, ask me first" };

/**
 * "Agents on other computers can:" Nothing, Message existing sessions, or Start sessions here (ask
 * me first). Off (Nothing) until the person picks another: cross-computer access is opt-in. The
 * card says so and what each level allows. The runner keeps it and enforces it (runnerSettings
 * answers the level in force).
 */
export function PeerAccessField({ runner, disabled, initial, before = false }: { runner: KnownRunner; disabled: boolean; initial?: PeerAccess; before?: boolean }) {
  const link = useStore((s) => s.link);
  const [level, setLevel] = useState<PeerAccess | undefined>(initial);
  // A runner from before opt-in (no peerOptIn in its answer): its unset level was on, not off.
  const [old, setOld] = useState(before);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (initial || link !== "open" || !runner.online) return;
    let gone = false;
    rpc(runner.id, "runnerSettings", {})
      .then((s) => !gone && (setLevel(s.peerAccess), setOld(s.peerOptIn !== true), setError(undefined)))
      .catch(() => !gone && setError("Couldn't load this setting. Update and restart the runner."));
    return () => {
      gone = true;
    };
  }, [runner.id, runner.online, link, initial]);
  const change = async (next: PeerAccess) => {
    setBusy(true);
    setError(undefined);
    try {
      const s = await rpc(runner.id, "setRunnerSettings", { peerAccess: next });
      setLevel(s.peerAccess);
      setOld(s.peerOptIn !== true);
      if (s.peerAccess !== next) setError("This runner didn't take the setting. Update and restart it.");
    } catch (e) {
      setError((e as Error)?.message || "Couldn't change the setting.");
    } finally {
      setBusy(false);
    }
  };
  const mac = runner.id === LOCAL_RUNNER_ID;
  return (
    <div className="t-peer-access">
      <label htmlFor={`peer-access-${runner.id}`}>Agents on other computers can:</label>
      <select id={`peer-access-${runner.id}`} className="t-select" value={level ?? ""} disabled={disabled || busy || !level} onChange={(e) => void change(e.target.value as PeerAccess)}>
        {!level && <option value="">{runner.online ? "Loading…" : "Unknown while offline"}</option>}
        {PEER_ACCESS.map((l) => (
          <option key={l} value={l}>
            {PEER_LABELS[l]}
          </option>
        ))}
      </select>
      <div className="t-peer-access-note">Off by default: until you choose otherwise, agents on your other computers can't see or reach anything here. Turn it on only if you trust what runs on your other computers.</div>
      {old && level && level !== "none" && (
        <div className="t-inline-status error" role="alert">
          This runner is from before cross-computer access was off by default, so it may be on without your choosing. Update it, or pick Nothing.
        </div>
      )}
      <ul className="t-peer-access-levels">
        {PEER_ACCESS.map((l) => (
          <li key={l} className={l === level ? "on" : undefined} aria-current={l === level ? "true" : undefined}>
            <b>{PEER_LABELS[l]}</b>: {peerAccessNote(l, mac)}
          </li>
        ))}
      </ul>
      {error && <div className="t-inline-status error" role="alert">{error}</div>}
    </div>
  );
}

function NameField({ runner, disabled, run }: { runner: KnownRunner; disabled: boolean; run: (f: () => Promise<unknown>) => Promise<boolean> }) {
  const [name, setName] = useState(runner.name);
  const [was, setWas] = useState(runner.name);
  // Follow a rename from elsewhere (Home, another device) unless it's being edited.
  if (runner.name !== was) {
    setWas(runner.name);
    setName(runner.name);
  }
  const changed = name.trim() !== runner.name;
  return (
    <form
      className="t-credential-entry"
      onSubmit={(e) => {
        e.preventDefault();
        if (!disabled && changed) void run(() => rpc(runner.id, "setRunnerName", { name: name.trim() }));
      }}
    >
      <input className="t-search" aria-label={`Name of ${runner.name || runner.id}`} placeholder="Name (blank for default)" maxLength={60} value={name} disabled={disabled} onChange={(e) => setName(e.currentTarget.value)} />
      <Button label="Rename" variant="secondary" type="submit" isDisabled={disabled || !changed} />
    </form>
  );
}
