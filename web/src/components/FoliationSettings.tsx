// Settings → Foliation (desktop app only: local mode with window.tetherDesktop.foliation). Signing
// this Mac in to Foliation (desktop/electron/foliation.cjs) lets its server's cloud bridge reach the
// web app, so computers on the web app show here too (server/src/cloudBridge.ts). The page only ever
// gets the sign-in's status from the app: never a token.

import { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Spinner } from "@astryxdesign/core/Spinner";
import { bridgeError, foliationBridge, useHosts, type FoliationBridge, type FoliationStatus } from "../desktop";
import { ComputersSheet, YourComputers } from "./FoliationComputers";

type Actions = Pick<FoliationBridge, "signIn" | "openVerification" | "cancel" | "chooseApp" | "enableUserTokens" | "retry" | "signOut">;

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
          <div className="t-foliation-confirm" role="group" aria-label="Sign out">
            <div className="t-credential-hint">Sign out of Foliation? Tether ends this login in Foliation and forgets it here. Computers reached through Foliation disappear from this Mac until you sign in again.</div>
            <div className="t-credential-entry">
              <Button label="Sign Out" variant="primary" isDisabled={busy} onClick={() => void run(async () => { await actions.signOut(); setConfirm(undefined); })} />
              <Button label="Cancel" variant="secondary" onClick={() => setConfirm(undefined)} />
            </div>
          </div>
        ) : (
          <div className="t-credential-entry">
            <Button label="Sign out" variant="secondary" isDisabled={busy} onClick={() => setConfirm("signOut")} />
          </div>
        )}
        {errorLine}
      </section>
      <section className="t-credential-slot t-foliation-next" aria-label="Coming next" aria-disabled="true">
        <label className="t-notify">
          <input type="checkbox" disabled />
          <span className="t-notify-text">
            <span className="t-notify-title">Use this Mac from the web app and your phone</span>
            <span className="t-inline-status">Coming next.</span>
          </span>
        </label>
      </section>
      {s.state === "signedIn" && <YourComputers status={s} onReview={onReview} />}
    </div>
  );
}
