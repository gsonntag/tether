import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { FoliationStatus } from "../desktop";

(globalThis as any).location ??= { protocol: "http:", host: "localhost" };
(globalThis as any).document ??= { addEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {} };

const { FoliationView, MacOnWebSection, MacStillOnWeb, SignOutConfirm, endedText, macLine, signOutText, statusLine } = await import("./FoliationSettings");

const noop = async () => undefined as any;
const actions = { signIn: noop, openVerification: noop, cancel: noop, chooseApp: noop, enableUserTokens: noop, retry: noop, signOut: noop, setMacOnWeb: noop, macRetry: noop, takeMacOff: noop };
const base: FoliationStatus = { state: "signedOut", keychain: "keychain", foliation: "console.foliation.dev", lastApp: null };
const signedIn: FoliationStatus = {
  ...base,
  state: "signedIn",
  account: { email: "gavin@example.com", name: "Gavin" },
  login: "app",
  app: { org: "acme", slug: "tether", url: "https://tether--acme.foliation.dev" },
  link: "connected",
};
const html = (s: FoliationStatus) => renderToStaticMarkup(<FoliationView status={s} actions={actions} />);

test("signed out: the explainer, the web app address (prefilled with the last one), Sign in", () => {
  const h = html({ ...base, lastApp: "https://tether--acme.foliation.dev" });
  expect(h).toContain("Sign in with Foliation to use this Mac and your hosts from the web app and your phone.");
  expect(h).toContain('value="https://tether--acme.foliation.dev"');
  expect(h).toContain("access to that web app only");
  expect(h).toContain("Sign in with Foliation");
  expect(h).not.toContain("disabled=\"\"");
});

test("signed out without the Keychain: says so and the button is off", () => {
  const h = html({ ...base, keychain: null });
  expect(h).toContain("Keychain isn&#x27;t available");
  expect(h).toMatch(/<button[^>]*disabled/);
});

test("a sign-in that ended says why", () => {
  expect(html({ ...base, reason: "refresh_expired" })).toContain("Foliation logins last 90 days");
  expect(endedText({ ...base, reason: "denied" })).toContain("denied");
  expect(endedText({ ...base, reason: "expired" })).toContain("ran out");
  expect(endedText({ ...base, reason: "refresh_reused" })).toContain("two places");
  expect(endedText({ ...base, reason: "refresh_lost" })).toContain("stopped while renewing");
  expect(endedText({ ...base, reason: "signout_offline" })).toContain("CLI sessions");
  expect(endedText({ ...base, reason: "error", message: "Foliation didn't answer." })).toBe("Foliation didn't answer.");
  expect(endedText(base)).toBeUndefined();
});

test("signing in: the code in large type, Open Foliation, Cancel, and what the approval page says", () => {
  const device = { userCode: "WDJB-MJHT", verificationUri: "https://console.foliation.dev/cli/verify", expiresAt: Date.now() + 15 * 60_000, scoped: true, app: "acme/tether", clientName: "Tether on Gavin's Mac" };
  const h = html({ ...base, state: "signingIn", device });
  expect(h).toContain('class="t-foliation-code-value"');
  expect(h).toContain("WDJB-MJHT");
  expect(h).toContain("Open Foliation");
  expect(h).toContain("Cancel");
  expect(h).toContain("Allow Tether on Gavin&#x27;s Mac on tether?");
  expect(h).toContain("15 minutes");
  const full = html({ ...base, state: "signingIn", device: { ...device, scoped: false, app: null } });
  expect(full).toContain("Sign in to the Foliation CLI?");
  expect(full).toContain("full Foliation login");
  const asking = html({ ...base, state: "signingIn" });
  expect(asking).toContain("Asking console.foliation.dev for a code");
  expect(asking).toContain("Cancel");
});

test("signed in: Connected, the account, the web app link, which login it is, Sign out; no placeholders left (This Mac and Your computers are real now)", () => {
  const h = html(signedIn);
  expect(h).toContain("Connected");
  expect(h).toContain("t-host-dot on");
  expect(h).toContain("gavin@example.com");
  expect(h).toContain('href="https://tether--acme.foliation.dev"');
  expect(h).toContain("This web app only");
  expect(h).toContain("Keychain");
  expect(h).toContain("Sign out");
  expect(h).not.toContain("Coming next");
  const full = html({ ...signedIn, login: "full", grantAsked: false });
  expect(full).toContain("Full Foliation login: Tether can do anything your account can");
  expect(full).toContain("sign in with the web app&#x27;s address");
  expect(html({ ...signedIn, login: "full", grantAsked: true })).toContain("console.foliation.dev doesn&#x27;t offer a sign-in for one web app yet");
  // Never a token.
  expect(h).not.toMatch(/fol_(pat|rt|uat)_/);
});

test("the status line follows the bridge and the sign-in", () => {
  expect(statusLine({ ...signedIn, link: "connecting" }).text).toBe("Connecting to Foliation…");
  expect(statusLine({ ...signedIn, link: null }).text).toBe("Connecting to Foliation…");
  expect(statusLine({ ...signedIn, link: "unreachable" }).text).toBe("Foliation unreachable: hosts use SSH");
  expect(statusLine({ ...signedIn, state: "unreachable", link: "connecting", message: "Foliation didn't answer" })).toMatchObject({ text: "Foliation unreachable: hosts use SSH", detail: "Foliation didn't answer. Trying again." });
  // The bridge still connected on its token: that's what counts.
  expect(statusLine({ ...signedIn, state: "unreachable", link: "connected" }).text).toBe("Connected");
  expect(statusLine({ ...signedIn, link: "mismatch" }).text).toContain("different version");
  expect(statusLine({ ...signedIn, state: "userTokensOff", userTokens: "off" }).text).toBe("App tokens are off for acme/tether");
  expect(statusLine({ ...signedIn, state: "userTokensOff", userTokens: "role" }).text).toContain("other roles only");
  expect(statusLine({ ...signedIn, message: "Foliation has no web app acme/tether that your account can open." }).dot).toBe("attention");
});

test("app tokens off: Turn on for owners (a confirm comes first); unreachable: Try again; needs a web app: choices and an address", () => {
  const off = html({ ...signedIn, state: "userTokensOff", userTokens: "off", link: null });
  expect(off).toContain("App tokens are off for acme/tether");
  expect(off).toContain("Turn on for owners");
  expect(html({ ...signedIn, state: "userTokensOff", userTokens: "role" })).not.toContain("Turn on for owners");
  expect(html({ ...signedIn, state: "unreachable", link: null })).toContain("Try again");
  const pick = html({ ...signedIn, state: "needsApp", login: "full", app: undefined, choices: [{ org: "acme", slug: "tether", url: null, role: "owner" }, { org: "beta", slug: "tether", url: null, role: "editor" }], message: "Pick the web app this Mac uses." });
  expect(pick).toContain("acme/tether (owner)");
  expect(pick).toContain("beta/tether (editor)");
  expect(pick).toContain("Use this web app");
});

const mac = { want: true, onWeb: true, state: "connected" as const, runnerId: "runner-mac-gavins-macbook-pro", name: "Gavin's MacBook Pro", host: "tether--acme.foliation.dev", expiresAt: Date.UTC(2027, 11, 17) };
const macHtml = (m: any) => renderToStaticMarkup(<MacOnWebSection mac={m} app="acme/tether" actions={actions} />);

test("this Mac on the web app: the toggle (on once picked), its consent text, and how it's going", () => {
  const h = html({ ...signedIn, mac });
  expect(h).toContain("Use this Mac from the web app and your phone");
  expect(h).toContain("Anyone who owns acme/tether on Foliation can run agents and shell commands on this Mac from the web.");
  expect(h).toMatch(/<input type="checkbox" checked=""/);
  expect(h).toContain("On the web app as Gavin&#x27;s MacBook Pro");
  expect(h).toContain("runner-mac-gavins-macbook-pro");
  expect(h).toContain("Renewed by Tether 30 days before it runs out");
  expect(h).not.toMatch(/fol_svc_/);
  // Off: unticked, nothing more said.
  const off = macHtml({ want: false, onWeb: false, state: "off", name: "Gavin's MacBook Pro" });
  expect(off).not.toMatch(/checked=""/);
  expect(off).not.toContain("t-host-dot");
  // No section before the web app is known.
  expect(html({ ...signedIn, state: "needsApp", app: undefined, mac })).not.toContain("Use this Mac from the web app");
});

test("this Mac's states: waiting for a restart, runner off, revoked (Reconnect), refused (Try again, the tokens there)", () => {
  expect(macLine({ ...mac, state: "connecting" })?.text).toBe("Connecting this Mac to the web app…");
  expect(macLine({ ...mac, state: "working", onWeb: false })?.text).toBe("Putting this Mac on the web app…");
  expect(macLine({ ...mac, state: "working", want: false })?.text).toBe("Taking this Mac off the web app…");
  expect(macLine({ ...mac, state: "working" })?.text).toBe("Renewing this Mac's web token…");
  expect(macLine({ ...mac, state: "waitingRestart" })?.text).toBe("This Mac joins the web app when its runner next restarts");
  expect(macLine({ ...mac, state: "runnerOff" })).toMatchObject({ dot: "off", text: "This Mac's runner isn't running, so it's offline in the web app" });
  expect(macLine({ ...mac, state: "off", onWeb: false })).toBeUndefined();
  const revoked = macHtml({ ...mac, state: "revoked" });
  expect(revoked).toContain("This Mac&#x27;s web token was revoked");
  expect(revoked).toContain("Reconnect");
  const limit = macHtml({ ...mac, onWeb: false, state: "problem", message: "acme/tether already has the most service tokens Foliation allows (20).", tokens: ["runner", "runner-host-a"] });
  expect(limit).toContain("Try again");
  expect(limit).toContain("This Mac couldn&#x27;t be put on the web app");
  expect(limit).toContain("already has the most service tokens");
  expect(limit).toContain("Its service tokens now: runner, runner-host-a.");
  expect(macHtml({ ...mac, unrevoked: ["runner-mac-old"] })).toContain("Not revoked yet: runner-mac-old.");
  expect(macHtml({ ...mac, abandoned: ["runner-mac-old (beta/tether)"] })).toContain("runner-mac-old (beta/tether). Revoke it in Foliation");
  // Waiting to try again (Foliation unreachable): it can still be turned off; only a request under way holds it.
  expect(macHtml({ ...mac, onWeb: false, state: "working", busy: false, message: "Foliation didn't answer. Trying again." })).not.toMatch(/<input type="checkbox"[^>]*disabled/);
  expect(macHtml({ ...mac, onWeb: false, state: "working", busy: true })).toMatch(/<input type="checkbox"[^>]*disabled/);
});

test("not picked yet (the checklist closed without confirming): the toggle off, said, and Pick computers offered with no hosts", () => {
  const undecided = { want: false, onWeb: false, state: "off" as const, undecided: true, name: "Gavin's MacBook Pro" };
  expect(macLine(undecided)).toMatchObject({ dot: "off", text: "This Mac isn't on the web app: not picked yet" });
  const h = renderToStaticMarkup(<FoliationView status={{ ...signedIn, mac: undecided }} actions={actions} onReview={() => {}} />);
  expect(h).not.toMatch(/<input type="checkbox" checked=""/);
  expect(h).toContain("not picked yet");
  expect(h).toContain("Nothing joins until you pick it");
  expect(h).toContain("Pick computers for Foliation…");
  // Picked (on or off): no such line, and the Pick button only with hosts.
  expect(html({ ...signedIn, mac: { ...undecided, undecided: undefined } })).not.toContain("not picked yet");
  expect(renderToStaticMarkup(<FoliationView status={{ ...signedIn, mac: { ...undecided, undecided: undefined } }} actions={actions} onReview={() => {}} />)).not.toContain("Pick computers for Foliation…");
});

test("sign out's text: hosts go back to SSH, the web app's other runners leave this window; moved hosts named as staying; never \"disappear\"", () => {
  const plain = renderToStaticMarkup(<SignOutConfirm busy={false} onSignOut={() => {}} onCancel={() => {}} />);
  expect(plain).toContain("Hosts you moved to Foliation go back to SSH. Runners you only see through the web app leave this window until you sign in again.");
  expect(plain).not.toContain("disappear");
  expect(signOutText(["Dev box"])).toContain("Dev box stays on the web app: its token doesn't depend on this sign-in. Take it off from its page.");
  expect(signOutText(["A", "B"])).toContain("A, B stay on the web app: their tokens don't depend on this sign-in. Take them off from their pages.");
  expect(signOutText([])).not.toContain("stay");
});

test("sign out: with this Mac on the web app, \"Also take this Mac off the web app\" (ticked); without, no tick box", () => {
  const on = renderToStaticMarkup(<SignOutConfirm mac={mac} busy={false} onSignOut={() => {}} onCancel={() => {}} />);
  expect(on).toContain("Also take this Mac off the web app");
  expect(on).toMatch(/<input type="checkbox" checked=""/);
  expect(on).toContain("Its web token is revoked first.");
  const off = renderToStaticMarkup(<SignOutConfirm mac={{ ...mac, onWeb: false, state: "off" }} busy={false} onSignOut={() => {}} onCancel={() => {}} />);
  expect(off).not.toContain("Also take this Mac off");
  expect(off).toContain("Sign Out");
});

test("signed out with this Mac still on the web app: said, with Take this Mac off the web app", () => {
  const h = html({ ...base, reason: "refresh_invalid", mac: { ...mac, state: "connected" } });
  expect(h).toContain("This Mac is still on the web app tether--acme.foliation.dev as Gavin&#x27;s MacBook Pro");
  expect(h).toContain("Take this Mac off the web app");
  expect(h).toContain("Sign in with Foliation");
  const gone = renderToStaticMarkup(<MacStillOnWeb mac={{ want: false, onWeb: false, state: "off", unrevoked: ["runner-mac-x"] }} actions={actions} />);
  expect(gone).toContain("runner-mac-x");
  expect(gone).toContain("the next time you sign in");
  expect(renderToStaticMarkup(<MacStillOnWeb mac={{ want: true, onWeb: false, state: "off" }} actions={actions} />)).toBe("");
});
