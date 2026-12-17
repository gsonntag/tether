(globalThis as any).location ??= { protocol: "http:", host: "localhost", hash: "", search: "" };
(globalThis as any).document ??= { addEventListener() {}, removeEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {}, removeEventListener() {} };
(globalThis as any).requestAnimationFrame ??= () => 0;
(globalThis as any).matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
(globalThis as any).localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };

import { afterAll, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { HostStep, HostView } from "../desktop";

const calls: string[] = [];
(globalThis as any).tetherDesktop = { desktop: true, platform: "darwin", hosts: new Proxy({}, { get: (_t, k) => (...a: unknown[]) => (calls.push(`${String(k)} ${JSON.stringify(a)}`), Promise.resolve()) }) };
afterAll(() => delete (globalThis as any).tetherDesktop);

const { HostPage, SwitchConsequences } = await import("./HostPage");
const { useHosts, alsoUsedBy } = await import("../desktop");
const { useStore } = await import("../store");

const CLOUD = "instance-20260403-0633";
const ok = (id: string, label = id): HostStep => ({ id, label, status: "ok" });
const base: HostView = {
  id: "h_0000000000000001",
  alias: "devbox",
  name: "Dev box",
  runnerId: CLOUD,
  use: "guest",
  guest: { name: "dev", service: "tether-runner", upstreamsDir: "/home/me/.config/tether/upstreams.d" },
  existing: { state: "capable", runnerId: CLOUD, name: "dev", service: "tether-runner", upstreamsDir: "/home/me/.config/tether/upstreams.d" },
  always: true,
  setupDone: true,
  state: "connected",
  busy: null,
  tunnel: "up",
  detail: "",
  steps: ["reach", "host_key", "sign_in", "platform", "git", "existing", "folder", "linger", "join", "connect", "harnesses"].map((s) => ok(s)),
  os: "Linux",
  osVersion: "Ubuntu 24.04",
  arch: "x86_64",
  mode: null,
  runtimeId: null,
  appRuntimeId: "0.1.0-abc",
  updateAvailable: false,
  hostKey: null,
  error: null,
};
// Server rendering reads a store's initial state (zustand's server snapshot): set it there too, and put it back after.
const hostsInitial = { ...useHosts.getInitialState() };
const runnersInitial = useStore.getInitialState().runners;
afterAll(() => {
  Object.assign(useHosts.getInitialState(), hostsInitial);
  Object.assign(useStore.getInitialState(), { runners: runnersInitial });
});
const page = (h: HostView, runner?: object) => {
  const hosts = { hosts: [h], loaded: true };
  const runners = { runners: runner ? [{ id: h.runnerId, name: "dev", hostname: "devbox", version: "0.1.0", protocol: 2, harnesses: [], online: true, ...runner } as any] : [] };
  Object.assign(useHosts.getInitialState(), hosts);
  Object.assign(useStore.getInitialState(), runners);
  useHosts.setState(hosts);
  useStore.setState(runners);
  return renderToStaticMarkup(<HostPage hostId={h.id} />);
};

test("a guest host: no Update runner, who runs it, its build, and Also used by from hello's upstreams", () => {
  const html = page(base, { build: { commit: "a1b2c3d", date: "2026-12-16", dirty: false, behind: 3 }, upstreams: [{ kind: "cloud", label: "tether.example", connected: true }, { kind: "desktop", label: "Tether on other-mac", connected: false }] });
  expect(html).not.toContain("Update runner");
  expect(html).toContain("Uses dev (instance-20260403-0633), the runner already on devbox, run by its own service (tether-runner).");
  expect(html).toContain("Runner build a1b2c3d, 3 behind.");
  expect(html).toContain("never updates, restarts or removes it");
  expect(html).toContain("Also used by: tether.example (web app), Tether on other-mac (not connected)");
  expect(html).not.toContain("Switch to the runner already on this host");
  expect(html).not.toContain("don&#x27;t work in one session from both");
  expect(html).toContain("Remove host");
});

test("alsoUsedBy names the web app and other computers", () => {
  expect(alsoUsedBy(undefined)).toEqual([]);
  expect(alsoUsedBy([{ kind: "cloud", label: "tether.example", connected: true }])).toEqual(["tether.example (web app)"]);
});

test("the existing step: two choices, the recommended one with the owner-rights consent", () => {
  const consent = "devbox already runs a Tether runner, dev (instance-20260403-0633), as the tether-runner service, which your web app uses. … Every app connected to a runner gets full owner rights on it … never updates, restarts or removes that runner";
  const step: HostStep = {
    id: "existing",
    label: "Tether runner already there",
    status: "action",
    code: "existing_runner",
    message: "devbox already runs Tether's runner. Use it from this computer too, or install a separate one?",
    action: { id: "use_existing", kind: "one-click", label: "Use the runner already on devbox", recommended: true, description: consent, secondary: { id: "install_separate", kind: "one-click", label: "Install a separate runner", description: "Tether installs a runner of its own…" } },
  };
  const html = page({ ...base, use: null, setupDone: false, state: "attention", runnerId: "runner-devbox", guest: null, steps: [ok("reach"), ok("git"), step, { id: "folder", label: "Tether folder", status: "pending" }] });
  expect(html).toContain("Use the runner already on devbox");
  expect(html).toContain("Recommended");
  expect(html).toContain("Install a separate runner");
  expect(html).toContain("full owner rights");
  expect(html.indexOf("Use the runner already on devbox")).toBeLessThan(html.indexOf("Install a separate runner"));
});

test("a runner that can't be joined yet: the person's steps there, and only a separate runner", () => {
  const step: HostStep = { id: "existing", label: "Tether runner already there", status: "action", code: "existing_old", message: "… add TETHER_UPSTREAMS_DIR=1 to ~/.config/tether/runner.env and restart it …", action: { id: "install_separate", kind: "one-click", label: "Install a separate runner" } };
  const html = page({ ...base, use: null, setupDone: false, state: "attention", guest: null, steps: [step] });
  expect(html).toContain("TETHER_UPSTREAMS_DIR=1");
  expect(html).toContain("Install a separate runner");
  expect(html).toContain("Check again");
  expect(html).not.toContain("Recommended");
});

test("a host Tether set up itself offers the switch when a runner that takes more apps is there; a legacy one gets the steps", () => {
  const own: HostView = { ...base, use: "own", guest: null, runnerId: "runner-devbox", mode: "systemd", runtimeId: "0.1.0-abc" };
  const html = page(own);
  expect(html).toContain("Switch to the runner already on this host");
  expect(html).toContain("Update runner");
  expect(html).toContain("don&#x27;t work in one session from both at once");
  const legacy = page({ ...own, existing: { state: "legacy", runnerId: CLOUD, name: null, service: "tether-runner", upstreamsDir: null } });
  expect(legacy).not.toContain("Switch to the runner already on this host");
  expect(legacy).toContain("TETHER_UPSTREAMS_DIR=1");
  expect(page({ ...own, existing: null })).not.toContain("another Tether runner");
});

test("the switch's confirmation says what really happens: verified first, the old runner's files not moved, transcripts read from the harnesses' files", () => {
  const html = renderToStaticMarkup(<SwitchConsequences alias="devbox" short="dev" />);
  expect(html).toContain("This computer first connects to dev; only once that works");
  expect(html).toContain("If anything fails on the way, nothing is switched.");
  expect(html).toContain("not moved or merged");
  expect(html).toContain("names, pins, notices and API costs of its sessions");
  expect(html).toContain("dev doesn&#x27;t show those");
  expect(html).toContain("<code>~/.claude</code>");
  expect(html).toContain("which any runner there reads");
  // Not the old claim that the old runner's transcripts move under the new one.
  expect(html).not.toContain("show under");
});

test("Connect through: only once signed in; a guest the web app lists can move; through Foliation no Always connect, Connect or Disconnect", () => {
  // Never signed in: nothing about Foliation.
  expect(page({ ...base, link: null })).not.toContain("Connect through");
  // Signed in, on SSH, the web app lists it: the choices, and what moving means.
  let html = page({ ...base, link: "connected", via: "ssh", onWebApp: true, webAppChecked: true, path: "ssh" }, {});
  expect(html).toContain("Connect through");
  expect(html).toContain("Foliation (SSH if Foliation is down)");
  expect(html).toContain("Foliation only");
  expect(html).toContain("SSH only");
  expect(html).toContain("is on the web app already, so nothing changes on devbox");
  expect(html).toContain("Always connect");
  expect(html).not.toMatch(/<input[^>]*type="radio"[^>]*disabled/);
  // Not on the web app: it stays on SSH, the Foliation choices are off.
  html = page({ ...base, link: "connected", via: "ssh", onWebApp: false }, {});
  expect(html).toContain("The web app doesn&#x27;t list instance-20260403-0633 now, so Dev box stays on SSH.");
  expect(html.match(/<input[^>]*type="radio"[^>]*disabled/g)?.length).toBe(2);
  // Listed, but its runner over SSH doesn't say it's connected there: maybe another runner; it stays.
  html = page({ ...base, link: "connected", via: "ssh", onWebApp: true, webAppChecked: false, path: "ssh" }, {});
  expect(html).toContain("may be another runner. Dev box stays on SSH.");
  expect(html.match(/<input[^>]*type="radio"[^>]*disabled/g)?.length).toBe(2);
  // Through Foliation: connected that way; Always connect comes back with SSH.
  html = page({ ...base, link: "connected", via: "foliation", onWebApp: true, path: "foliation", always: false, alwaysBefore: true }, { via: "cloud" });
  expect(html).toContain("Connected · Through Foliation");
  expect(html).toContain("Always connect (on) comes back with SSH only, and when you sign out of Foliation.");
  expect(html).not.toContain("whenever Tether opens");
  expect(html).not.toContain(">Disconnect<");
  expect(html).not.toContain(">Connect<");
  // Falling back: over SSH, and why.
  html = page({ ...base, link: "unreachable", via: "foliation", onWebApp: false, path: "ssh", fallback: true }, {});
  expect(html).toContain("Connected · Over SSH while Foliation is down");
  expect(html).toContain("Foliation is down: over SSH until it has been back for 2 minutes");
  // An own-mode host (T6): Move to Foliation, saying what it does there after the click; the choices stay off until then.
  html = page({ ...base, use: "own", guest: null, link: "connected", via: "ssh", path: "ssh", ownMove: { update: false, restart: true, newId: null } }, {});
  expect(html).toContain("the web app doesn&#x27;t have it yet");
  expect(html).toContain("Move to Foliation…");
  expect(html.match(/<input[^>]*type="radio"[^>]*disabled/g)?.length).toBe(2);
  // Its runner older than the app's: Update runner first.
  html = page({ ...base, use: "own", guest: null, link: "connected", via: "ssh", path: "ssh", ownMove: { update: true, restart: true, newId: null } }, {});
  expect(html).toContain("Update its runner first");
  // Moved (its token there): like a guest, plus Take off the web app.
  html = page({ ...base, use: "own", guest: null, link: "connected", via: "foliation", onWebApp: true, path: "foliation", web: { name: "runner-devbox", expiresAt: null, label: "tether--acme.foliation.dev" } }, { via: "cloud" });
  expect(html).toContain("On the web app as <code>runner-devbox</code>");
  expect(html).toContain("Take off the web app…");
  expect(html).not.toMatch(/<input[^>]*type="radio"[^>]*disabled/);
  // Signed out, still moved: no Connect through; its own section says it's still on the web app, with Take off and Sign in.
  const moved = { ...base, use: "own" as const, guest: null, via: "ssh" as const, path: "ssh" as const, link: "off" as any, signedIn: false, web: { name: "runner-devbox", expiresAt: null, label: "tether--acme.foliation.dev" } };
  html = page(moved, {});
  expect(html).toContain("This host is still on the web app");
  expect(html).toContain("Its token doesn&#x27;t depend on your Foliation sign-in");
  expect(html).toContain("Take off the web app…");
  expect(html).toContain("Sign in…");
  expect(html).not.toContain("On the web app as <code>runner-devbox</code>");
  // Taken off while signed out: its token still valid until a sign-in revokes it, said, with Sign in.
  html = page({ ...moved, web: null, webTokenLeft: "runner-devbox" }, {});
  expect(html).not.toContain("This host is still on the web app");
  expect(html).toContain("is off the web app, but its token <code>runner-devbox</code> is still valid: revoking it needs a Foliation sign-in");
  expect(html).toContain("Sign in…");
  // Signed in: the usual Take off (in Connect through), not this section.
  html = page({ ...moved, link: "connected", signedIn: true }, {});
  expect(html).not.toContain("This host is still on the web app");
  expect(html).toContain("Take off the web app…");
  // Two runners: the guided steps, never a Move button.
  html = page({ ...base, use: "own", guest: null, link: "connected", via: "ssh", path: "ssh", twoRunners: true, existing: { state: "legacy", runnerId: "runner-x", name: null, service: "tether-runner", upstreamsDir: null }, oneRunner: { done: {}, idle: null, commands: { move_stop: "systemctl --user stop tether-runner", move_update: "u", move_start: "s", move_dry_run: "d", move_merge: "m" }, switched: false } }, {});
  expect(html).toContain("runs two Tether runners: move it to one runner first");
  expect(html).not.toContain("Move to Foliation…");
  expect(html).toContain("Move to one runner, then Foliation");
  expect(html).toContain("systemctl --user stop tether-runner");
  expect(html).toContain("Stop tether-runner on devbox and copy ~/.tether and ~/.config/tether");
  expect(html).toContain("runs it only when you press Enter there");
  // Every terminal step's button is off until its confirm is ticked.
  const buttons = html.match(/<button[^>]*>(?:<span[^>]*>)+Open the terminal…/g) ?? [];
  expect(buttons.length).toBe(5);
  expect(buttons.every((b) => b.includes('disabled=""'))).toBe(true);
  expect(calls.filter((c) => c.startsWith("confirmMoveStep") || c.startsWith("openFix"))).toEqual([]);
});
