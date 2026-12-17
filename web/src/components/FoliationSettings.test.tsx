import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { FoliationStatus } from "../desktop";

(globalThis as any).location ??= { protocol: "http:", host: "localhost" };
(globalThis as any).document ??= { addEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {} };

const { FoliationView, endedText, statusLine } = await import("./FoliationSettings");

const noop = async () => undefined as any;
const actions = { signIn: noop, openVerification: noop, cancel: noop, chooseApp: noop, enableUserTokens: noop, retry: noop, signOut: noop };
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

test("signed in: Connected, the account, the web app link, which login it is, Sign out; placeholders for what comes next", () => {
  const h = html(signedIn);
  expect(h).toContain("Connected");
  expect(h).toContain("t-host-dot on");
  expect(h).toContain("gavin@example.com");
  expect(h).toContain('href="https://tether--acme.foliation.dev"');
  expect(h).toContain("This web app only");
  expect(h).toContain("Keychain");
  expect(h).toContain("Sign out");
  expect(h).toContain("Coming next");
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
