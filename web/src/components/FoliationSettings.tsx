// Settings → Foliation (desktop app only: local mode with window.tetherDesktop.foliation). Signing
// this Mac in to Foliation (desktop/electron/foliation.cjs) lets its server's cloud bridge reach the
// web app, so computers on the web app show here too (server/src/cloudBridge.ts), and lets this Mac
// itself be used from the web app (desktop/electron/mac-web.cjs): it joins only once the person picks
// it, in the checklist after signing in or with the toggle here. The page only ever gets the sign-in's
// status from the app: never a token.

import { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Spinner } from "@astryxdesign/core/Spinner";
import { bridgeError, foliationBridge, useHosts, type FoliationBridge, type FoliationStatus, type MacOnWebStatus } from "../desktop";
import { ComputersSheet, YourComputers } from "./FoliationComputers";

type Actions = Pick<FoliationBridge, "signIn" | "openVerification" | "cancel" | "chooseApp" | "enableUserTokens" | "retry" | "signOut" | "setMacOnWeb" | "macRetry" | "takeMacOff">;

/** Why a sign-in ended, in the page's words. */
export function endedText(s: Pick<FoliationStatus, "reason" | "message" | "foliation">): string | undefined {
  switch (s.reason) {
    case "denied":
      return "The sign-in was denied in Foliation.";
    case "expired":
      return "The code ran out before it was approved. Try again.";
    case "refresh_expired":
      return "Your sign-in ended: Foliation logins last 90 days. Sign in again.";
    case "refresh_reused":
      return "Your sign-in ended: Foliation saw it used from two places (a copied file, or another Tether) and ended it to be safe. Sign in again.";
    case "refresh_lost":
      return "Your sign-in ended: Tether stopped while renewing it, and the renewal can't be finished now. Sign in again. The old login stays listed in Foliation (Account → CLI sessions) until it runs out.";
    case "refresh_invalid":
      return "Your sign-in ended: it was revoked in Foliation, or ran out. Sign in again.";
    case "unreadable":
      return s.message ?? "This Mac's saved sign-in couldn't be read. Sign in again.";
    case "signout_offline":
      return `Signed out on this Mac, but ${s.foliation} couldn't be reached: the login stays listed in Foliation (Account → CLI sessions) until it runs out. Revoke it there to end it now.`;
    case "error":
      return s.message ?? "The sign-in didn't work.";
  }
  return undefined;
}

export interface StatusLine {
  /** the dot: on (connected), busy (connecting), attention (needs the person), off */
  dot: "on" | "busy" | "attention" | "off";
  text: string;
  detail?: string;
}

/** The signed-in status line: Connected, Connecting to Foliation…, unreachable (hosts use SSH), app tokens off, a problem. */
export function statusLine(s: FoliationStatus): StatusLine {
  const app = s.app ? `${s.app.org}/${s.app.slug}` : "the web app";
  if (s.state === "userTokensOff")
    return s.userTokens === "role"
      ? { dot: "attention", text: `${app} gives app tokens to other roles only`, detail: "An owner of the web app can change who gets app tokens in Foliation (the app's settings, App tokens)." }
      : { dot: "attention", text: `App tokens are off for ${app}`, detail: "Tether reaches the web app with an app token, which Foliation gives only once the web app allows it." };
  if (s.state === "needsApp") return { dot: "attention", text: "Pick the web app", ...(s.message ? { detail: s.message } : {}) };
  if (s.state === "unreachable" && s.link !== "connected") return { dot: "off", text: "Foliation unreachable: hosts use SSH", detail: `${s.message ? `${s.message}. ` : ""}Trying again.` };
  if (s.message) return { dot: "attention", text: s.message };
  switch (s.link) {
    case "connected":
      return { dot: "on", text: "Connected" };
    case "unreachable":
      return { dot: "off", text: "Foliation unreachable: hosts use SSH", detail: "Trying again." };
    case "mismatch":
      return { dot: "attention", text: "The web app runs a different version of Tether", detail: "Its computers are hidden here until the versions match." };
    case "forbidden":
      return { dot: "attention", text: `Your Foliation account can't open ${app}` };
  }
  return { dot: "busy", text: "Connecting to Foliation…" };
}

/** This Mac on the web app, as a status line (undefined: nothing to say, it's off). */
export function macLine(m: MacOnWebStatus): StatusLine | undefined {
  switch (m.state) {
    case "connected":
      return { dot: "on", text: `On the web app as ${m.name ?? "this Mac"}` };
    case "connecting":
      return { dot: "busy", text: "Connecting this Mac to the web app…" };
    case "working":
      return { dot: "busy", text: !m.want ? "Taking this Mac off the web app…" : m.onWeb ? "Renewing this Mac's web token…" : "Putting this Mac on the web app…", ...(m.message ? { detail: m.message } : {}) };
    case "waitingRestart":
      return { dot: "busy", text: "This Mac joins the web app when its runner next restarts", detail: "Its runner restarts when Tether updates it, or after you quit with Stop sessions (or Stop the runner) and open Tether again." };
    case "runnerOff":
      return { dot: "off", text: "This Mac's runner isn't running, so it's offline in the web app" };
    case "revoked":
      return { dot: "attention", text: "This Mac's web token was revoked", detail: "It was revoked in Foliation, so the web app no longer lets this Mac in. Reconnect makes a new one." };
    case "problem":
      return { dot: "attention", text: m.onWeb ? "This Mac's web token couldn't be renewed" : "This Mac couldn't be put on the web app", ...(m.message ? { detail: m.message } : {}) };
  }
  if (m.message) return { dot: "off", text: m.message };
  if (m.undecided) return { dot: "off", text: "This Mac isn't on the web app: not picked yet", detail: "Nothing joins until you pick it: turn this on, or use Pick computers for Foliation below." };
  return undefined;
}

const longDate = (t: number) => new Date(t).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });

/** Signed in: the toggle "Use this Mac from the web app and your phone", what it means, and how it's going. */
export function MacOnWebSection({ mac: m, app, actions }: { mac: MacOnWebStatus; app: string; actions: Actions }) {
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
  const line = m.want || m.onWeb || m.message || m.undecided ? macLine(m) : undefined;
  // Only while a request is under way: waiting to try again, it can always be turned off.
  const canToggle = !!actions.setMacOnWeb && !busy && !m.busy;
  return (
    <section className="t-credential-slot t-foliation-mac" aria-label="This Mac on the web app">
      <label className="t-notify">
        <input type="checkbox" checked={m.want} disabled={!canToggle} onChange={(e) => void run(() => actions.setMacOnWeb!(e.currentTarget.checked))} />
        <span className="t-notify-text">
          <span className="t-notify-title">Use this Mac from the web app and your phone</span>
          <span className="t-credential-hint">Anyone who owns {app} on Foliation can run agents and shell commands on this Mac from the web.</span>
        </span>
      </label>
      {line && (
        <>
          <div className="t-credential-title">
            <span className={`t-host-dot ${line.dot}`} aria-hidden="true" />
            <span>{line.text}</span>
          </div>
          {line.detail && <div className="t-credential-hint">{line.detail}</div>}
        </>
      )}
      {m.tokens && m.tokens.length > 0 && <div className="t-credential-hint">Its service tokens now: {m.tokens.join(", ")}.</div>}
      {m.state === "revoked" && actions.macRetry && (
        <div className="t-credential-entry">
          <Button label="Reconnect" variant="primary" isDisabled={busy} onClick={() => void run(() => actions.macRetry!())} />
        </div>
      )}
      {m.state === "problem" && m.want && actions.macRetry && (
        <div className="t-credential-entry">
          <Button label="Try again" variant="secondary" isDisabled={busy} onClick={() => void run(() => actions.macRetry!())} />
        </div>
      )}
      {m.onWeb && m.runnerId && (
        <dl className="t-foliation-facts">
          <dt>On the web app</dt>
          <dd>
            {m.name} ({m.runnerId}){m.host ? ` on ${m.host}` : ""}
          </dd>
          {m.expiresAt !== undefined && (
            <>
              <dt>Its token</dt>
              <dd>Renewed by Tether 30 days before it runs out ({longDate(m.expiresAt)}).</dd>
            </>
          )}
        </dl>
      )}
      {m.unrevoked && m.unrevoked.length > 0 && <div className="t-credential-hint">Not revoked yet: {m.unrevoked.join(", ")}. Tether revokes {m.unrevoked.length === 1 ? "it" : "them"} once Foliation answers.</div>}
      {m.abandoned && m.abandoned.length > 0 && <div className="t-credential-hint">This sign-in can&apos;t revoke this Mac&apos;s old token{m.abandoned.length === 1 ? "" : "s"} in another web app: {m.abandoned.join(", ")}. Revoke {m.abandoned.length === 1 ? "it" : "them"} in Foliation (that web app&apos;s settings, Service tokens).</div>}
      {error && error !== m.message && (
        <div className="t-inline-status error" role="alert">
          {error}
        </div>
      )}
    </section>
  );
}

/** Signed out with this Mac still on the web app (its token outlives the login): say so, and offer to take it off. */
export function MacStillOnWeb({ mac: m, actions }: { mac: MacOnWebStatus; actions: Actions }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (!m.onWeb) {
    if (!m.unrevoked?.length) return null;
    return <div className="t-credential-hint">This Mac&apos;s old web token{m.unrevoked.length === 1 ? "" : "s"} ({m.unrevoked.join(", ")}) couldn&apos;t be revoked: Tether revokes {m.unrevoked.length === 1 ? "it" : "them"} the next time you sign in, or revoke {m.unrevoked.length === 1 ? "it" : "them"} in Foliation (the web app&apos;s settings, Service tokens).</div>;
  }
  const line = macLine(m);
  return (
    <section className="t-credential-slot t-foliation-mac" aria-label="This Mac on the web app">
      <div className="t-credential-title">
        {line && <span className={`t-host-dot ${line.dot}`} aria-hidden="true" />}
        <span>
          This Mac is still on the web app{m.host ? ` ${m.host}` : ""}
          {m.name ? ` as ${m.name}` : ""}
        </span>
      </div>
      <div className="t-credential-hint">Its token doesn&apos;t depend on your Foliation sign-in, so anyone who owns the web app can still use this Mac from the web.</div>
      {line && m.state !== "connected" && <div className="t-credential-hint">{line.text}.</div>}
      {actions.takeMacOff && (
        <div className="t-credential-entry">
          <Button
            label="Take this Mac off the web app"
            variant="secondary"
            isDisabled={busy}
            onClick={() => {
              setBusy(true);
              setError(undefined);
              void actions.takeMacOff!().then(
                () => setBusy(false),
                (e) => {
                  setError(bridgeError(e));
                  setBusy(false);
                },
              );
            }}
          />
        </div>
      )}
      <div className="t-credential-hint">It leaves at once. Its token is revoked the next time you sign in (or revoke it in Foliation now).</div>
      {error && (
        <div className="t-inline-status error" role="alert">
          {error}
        </div>
      )}
    </section>
  );
}

/**
 * What Sign out does to the computers here: hosts reached through Foliation go back to SSH; the web
 * app's other runners leave this window; hosts Tether moved there (`moved`) stay on the web app.
 */
export function signOutText(moved: string[] = []): string {
  const stay = moved.length
    ? ` ${moved.join(", ")} ${moved.length === 1 ? "stays" : "stay"} on the web app: ${moved.length === 1 ? "its token doesn't" : "their tokens don't"} depend on this sign-in. Take ${moved.length === 1 ? "it" : "them"} off from ${moved.length === 1 ? "its page" : "their pages"}.`
    : "";
  return `Sign out of Foliation? Tether ends this login in Foliation and forgets it here. Hosts you moved to Foliation go back to SSH. Runners you only see through the web app leave this window until you sign in again.${stay}`;
}

/** Sign out's confirm: with this Mac on the web app, "Also take this Mac off the web app" (ticked). */
export function SignOutConfirm({ mac, busy, onSignOut, onCancel }: { mac?: MacOnWebStatus; busy: boolean; onSignOut: (takeMacOff: boolean) => void; onCancel: () => void }) {
  const [takeOff, setTakeOff] = useState(true);
  const onWeb = !!mac && (mac.onWeb || mac.state === "working");
  // Hosts Tether moved to the web app keep their own tokens: they stay there after sign out.
  const hosts = useHosts((h) => h.hosts);
  const moved = hosts.filter((x) => !!x.web).map((x) => x.name);
  return (
    <div className="t-foliation-confirm" role="group" aria-label="Sign out">
      <div className="t-credential-hint">{signOutText(moved)}</div>
      {onWeb && (
        <label className="t-notify">
          <input type="checkbox" checked={takeOff} disabled={busy} onChange={(e) => setTakeOff(e.currentTarget.checked)} />
          <span className="t-notify-text">
            <span className="t-notify-title">Also take this Mac off the web app</span>
            <span className="t-credential-hint">{takeOff ? "Its web token is revoked first." : "This Mac stays on the web app: its token keeps working after you sign out."}</span>
          </span>
        </label>
      )}
      <div className="t-credential-entry">
        <Button label="Sign Out" variant="primary" isDisabled={busy} onClick={() => onSignOut(onWeb ? takeOff : true)} />
        <Button label="Cancel" variant="secondary" onClick={onCancel} />
      </div>
    </div>
  );
}

/** Settings → Foliation, following the app's sign-in. */
export function FoliationSettings() {
  const [bridge] = useState(foliationBridge);
  const [status, setStatus] = useState<FoliationStatus>();
  // A sign-in that just finished here offers the checklist of computers (once it has a web app).
  const [offer, setOffer] = useState(false);
  const prev = useRef<FoliationStatus["state"] | undefined>(undefined);
  const hostCount = useHosts((h) => h.hosts.length);
  useEffect(() => {
    if (!status) return;
    if (prev.current === "signingIn" && status.state !== "signingIn" && status.state !== "signedOut") setOffer(true);
    if (status.state === "signedOut") setOffer(false);
    prev.current = status.state;
  }, [status?.state]);
  useEffect(() => {
    if (!bridge) return;
    const off = bridge.onChanged(setStatus);
    void bridge.status().then(setStatus, () => {});
    return off;
  }, [bridge]);
  if (!bridge) return <div className="t-inline-status">Foliation sign-in needs the Tether app for Mac.</div>;
  if (!status) return <div className="t-inline-status">Loading…</div>;
  const sheet = offer && status.state === "signedIn" && !!status.app && (hostCount > 0 || !!bridge.setMacOnWeb);
  return (
    <>
      <FoliationView status={status} actions={bridge} onReview={() => setOffer(true)} />
      {sheet && <ComputersSheet status={status} onClose={() => setOffer(false)} />}
    </>
  );
}

export function FoliationView({ status: s, actions, onReview }: { status: FoliationStatus; actions: Actions; onReview?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [address, setAddress] = useState(s.lastApp ?? "");
  const [confirm, setConfirm] = useState<"signOut" | "userTokens">();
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
  const errorLine = error && (
    <div className="t-inline-status error" role="alert">
      {error}
    </div>
  );

  if (s.state === "signedOut") {
    const ended = endedText(s);
    return (
      <div className="t-foliation">
        <p className="t-settings-note">Sign in with Foliation to use this Mac and your hosts from the web app and your phone.</p>
        {ended && (
          <div className="t-inline-status error" role="alert">
            {ended}
          </div>
        )}
        {s.mac && <MacStillOnWeb mac={s.mac} actions={actions} />}
        <form
          className="t-credential-slot"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => actions.signIn(address.trim() || null));
          }}
        >
          <label className="t-field">
            Web app address
            <input className="t-search" placeholder="https://tether--yourorg.foliation.dev" autoCapitalize="off" autoCorrect="off" spellCheck={false} value={address} disabled={busy} onChange={(e) => setAddress(e.currentTarget.value)} />
          </label>
          <div className="t-credential-hint">
            With the address, Tether asks Foliation for access to that web app only; an owner of the web app or an admin of its organization approves it. Leave it empty to sign in with your full Foliation login, and Tether finds the web app for you.
          </div>
          {!s.keychain && <div className="t-inline-status error">This Mac's Keychain isn't available to Tether, so it can't keep a Foliation sign-in safely.</div>}
          {s.keychain === "plain" && <div className="t-inline-status">Test mode: the sign-in is kept without encryption.</div>}
          <div className="t-credential-entry">
            <Button label="Sign in with Foliation" variant="primary" type="submit" isDisabled={busy || !s.keychain} />
          </div>
          {errorLine}
        </form>
      </div>
    );
  }

  if (s.state === "signingIn") {
    const d = s.device;
    const minutes = d ? Math.max(1, Math.round((d.expiresAt - Date.now()) / 60_000)) : 0;
    const appSlug = d?.app?.split("/")[1];
    return (
      <div className="t-foliation">
        <section className="t-credential-slot t-foliation-code" aria-label="Sign in with Foliation">
          {!d ? (
            <>
              <div className="t-credential-hint">
                <Spinner size="sm" /> Asking {s.foliation} for a code…
              </div>
              <div className="t-credential-entry">
                <Button label="Cancel" variant="secondary" onClick={() => void run(() => actions.cancel())} />
              </div>
            </>
          ) : (
            <>
              <div className="t-credential-hint">Enter this code in Foliation:</div>
              <div className="t-foliation-code-value" aria-label="Code">
                {d.userCode}
              </div>
              {d.scoped ? (
                <div className="t-credential-hint">
                  Check that the page says “Allow {d.clientName} on {appSlug}?” and names the app {d.app}. Only an owner of {d.app} or an admin of its organization can approve it.
                </div>
              ) : (
                <div className="t-credential-hint">
                  The page asks “Sign in to the Foliation CLI?”: this signs Tether in with your full Foliation login.
                </div>
              )}
              <div className="t-credential-entry">
                <Button label="Open Foliation" variant="primary" onClick={() => void run(() => actions.openVerification())} />
                <Button label="Cancel" variant="secondary" onClick={() => void run(() => actions.cancel())} />
              </div>
              <div className="t-credential-hint">
                <Spinner size="sm" /> Waiting for the approval. The code runs out in about {minutes} minute{minutes === 1 ? "" : "s"}.
              </div>
            </>
          )}
          {errorLine}
        </section>
      </div>
    );
  }

  const line = statusLine(s);
  const appName = s.app ? `${s.app.org}/${s.app.slug}` : undefined;
  return (
    <div className="t-foliation">
      <section className="t-credential-slot" aria-label="Foliation sign-in">
        <div className="t-credential-title">
          <span className={`t-host-dot ${line.dot}`} aria-hidden="true" />
          <span>{line.text}</span>
        </div>
        {line.detail && <div className="t-credential-hint">{line.detail}</div>}
        {s.state === "userTokensOff" && s.userTokens === "off" && (
          confirm === "userTokens" ? (
            <div className="t-foliation-confirm" role="group" aria-label="Turn on app tokens">
              <div className="t-credential-hint">
                Let owners of {appName} get app tokens? Foliation's App tokens setting for {appName} becomes “Owners”. Tether needs it to reach the web app.
              </div>
              <div className="t-credential-entry">
                <Button label="Turn On" variant="primary" isDisabled={busy} onClick={() => void run(async () => { await actions.enableUserTokens(); setConfirm(undefined); })} />
                <Button label="Cancel" variant="secondary" onClick={() => setConfirm(undefined)} />
              </div>
            </div>
          ) : (
            <div className="t-credential-entry">
              <Button label="Turn on for owners" variant="primary" isDisabled={busy} onClick={() => setConfirm("userTokens")} />
            </div>
          )
        )}
        {s.state === "unreachable" && (
          <div className="t-credential-entry">
            <Button label="Try again" variant="secondary" isDisabled={busy} onClick={() => void run(() => actions.retry())} />
          </div>
        )}
        {s.state === "needsApp" && (
          <form
            className="t-foliation-choose"
            onSubmit={(e) => {
              e.preventDefault();
              void run(() => actions.chooseApp(address.trim()));
            }}
          >
            {(s.choices ?? []).map((c) => (
              <div key={`${c.org}/${c.slug}`} className="t-share-row">
                <span className="t-share-email">
                  {c.org}/{c.slug}
                  {c.role ? ` (${c.role})` : ""}
                </span>
                <Button label="Use" variant="secondary" size="sm" isDisabled={busy} onClick={() => void run(() => actions.chooseApp(`${c.org}/${c.slug}`))} />
              </div>
            ))}
            <label className="t-field">
              Web app address
              <input className="t-search" placeholder="https://tether--yourorg.foliation.dev" autoCapitalize="off" autoCorrect="off" spellCheck={false} value={address} disabled={busy} onChange={(e) => setAddress(e.currentTarget.value)} />
            </label>
            <div className="t-credential-entry">
              <Button label="Use this web app" variant="primary" type="submit" isDisabled={busy || !address.trim()} />
            </div>
          </form>
        )}
        <dl className="t-foliation-facts">
          {s.account && (
            <>
              <dt>Account</dt>
              <dd>
                {s.account.name ? `${s.account.name} · ` : ""}
                {s.account.email}
              </dd>
            </>
          )}
          {s.app && (
            <>
              <dt>Web app</dt>
              <dd>
                {s.app.url ? (
                  <a href={s.app.url} target="_blank" rel="noreferrer">
                    {appName}
                  </a>
                ) : (
                  appName
                )}
              </dd>
            </>
          )}
          <dt>Access</dt>
          <dd>
            {s.login === "app" ? (
              <>This web app only: Tether may read it, get app tokens for it, change who may get them, and add or remove computers (runner tokens). Nothing else, and no other app.</>
            ) : (
              <>
                Full Foliation login: Tether can do anything your account can, in every organization. Sign out and sign in with the web app's address for access to that web app only.
              </>
            )}
          </dd>
          <dt>Kept in</dt>
          <dd>{s.keychain === "plain" ? "A plain file (test mode)" : "This Mac's Keychain (encrypted)"}</dd>
        </dl>
        {confirm === "signOut" ? (
          <SignOutConfirm mac={s.mac} busy={busy} onSignOut={(takeMacOff) => void run(async () => { await actions.signOut(takeMacOff); setConfirm(undefined); })} onCancel={() => setConfirm(undefined)} />
        ) : (
          <div className="t-credential-entry">
            <Button label="Sign out" variant="secondary" isDisabled={busy} onClick={() => setConfirm("signOut")} />
          </div>
        )}
        {errorLine}
      </section>
      {s.mac && s.app && s.state !== "needsApp" && <MacOnWebSection mac={s.mac} app={appName ?? "the web app"} actions={actions} />}
      {s.state === "signedIn" && <YourComputers status={s} onReview={onReview} macUndecided={!!s.mac?.undecided} />}
    </div>
  );
}
