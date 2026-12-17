// The desktop app (desktop/, Electron): what its preload bridge offers this page, when the page runs
// there (`window.tetherDesktop`, desktop/electron/preload.cjs). In a browser there is no bridge and
// none of this shows. SSH hosts live in the app's main process (desktop/electron/hosts.cjs); this
// keeps the page's copy of their views, updated whenever the app says they changed.

import { create } from "zustand";
import type { HarnessId } from "../../shared/transcript";

export type HostState = "setting_up" | "attention" | "connecting" | "connected" | "reconnecting" | "disconnected" | "removing";
export type StepStatus = "pending" | "running" | "ok" | "failed" | "action" | "unchecked";

export interface HostAction {
  id: string;
  kind: "one-click" | "assisted";
  label: string;
  description?: string;
  /** an assisted fix's command, as it will run */
  command?: string;
  secondary?: HostAction;
  /** the choice the app recommends (the existing step's "Use the runner already on …") */
  recommended?: boolean;
  /** the existing step: the runner found there, as "name (id)" */
  runnerName?: string;
}

/** The Tether runner already on a host, as its last check found it (desktop/electron/host-setup.cjs existingRunner). */
export interface ExistingRunner {
  /** capable: it can be joined; mismatch: another protocol; stopped: not running; legacy: too old or extra apps not turned on */
  state: "capable" | "mismatch" | "stopped" | "legacy";
  runnerId: string | null;
  name: string | null;
  service: string | null;
  upstreamsDir: string | null;
}

export interface HostStep {
  id: string;
  label: string;
  status: StepStatus;
  note?: string;
  code?: string;
  message?: string;
  log?: string[];
  action?: HostAction;
  /** a harness that isn't signed in: its sign-in, in Settings */
  links?: { label: string; runnerId: string; harness: HarnessId }[];
}

export interface HostKeyScan {
  hostname: string;
  port: number;
  keys: { name: string; type: string; fingerprint: string }[];
}

export interface HostView {
  id: string;
  alias: string;
  name: string;
  runnerId: string | null;
  /** guest: uses the runner already on the host (nothing installed); own: Tether installed its own; null: not asked yet */
  use: "guest" | "own" | null;
  /** a guest's runner: its name, the service that runs it, its upstreams folder */
  guest: { name: string; service: string | null; upstreamsDir: string | null } | null;
  /** the runner already on the host, from its last check */
  existing: ExistingRunner | null;
  /** connects whenever Tether opens; else only on Connect */
  always: boolean;
  setupDone: boolean;
  state: HostState;
  busy: "setup" | "update" | "remove" | null;
  /** the tunnel: stopped, connecting, up, or down (trying again) */
  tunnel: "stopped" | "connecting" | "up" | "down";
  detail: string;
  /** why the last try to connect failed, while it keeps trying (absent from an older app) */
  failure?: string | null;
  steps: HostStep[];
  os: string | null;
  osVersion: string | null;
  arch: string | null;
  mode: string | null;
  runtimeId: string | null;
  appRuntimeId: string | null;
  updateAvailable: boolean;
  hostKey: HostKeyScan | null;
  error: string | null;
}

export interface HostsBridge {
  list(): Promise<HostView[]>;
  add(alias: string, name?: string): Promise<HostView>;
  rename(id: string, name: string): Promise<void>;
  check(id: string): Promise<void>;
  update(id: string): Promise<void>;
  scanHostKey(id: string): Promise<HostKeyScan | null>;
  acceptHostKey(id: string, fingerprints: string[]): Promise<void>;
  rejectHostKey(id: string): Promise<void>;
  enableLinger(id: string): Promise<{ enabled: boolean }>;
  /** A host another computer's Tether set up: this computer installs its runner there instead. */
  takeOver(id: string): Promise<void>;
  /** The existing step's answer: "guest" uses the runner already on the host, "own" installs a separate one. */
  chooseRunner(id: string, choice: "guest" | "own"): Promise<void>;
  /** A host Tether set up itself: switch it to the runner already there (Tether's own runner there stops). */
  switchToExisting(id: string): Promise<void>;
  connect(id: string): Promise<void>;
  disconnect(id: string): Promise<void>;
  setAlways(id: string, on: boolean): Promise<void>;
  remove(id: string, forget?: boolean): Promise<void>;
  openFix(id: string, fix: string, cols: number, rows: number): Promise<{ terminalId: string; command: string }>;
  fixInput(terminalId: string, data: string): Promise<void>;
  fixResize(terminalId: string, cols: number, rows: number): Promise<void>;
  fixClose(terminalId: string): Promise<void>;
  onChanged(fn: (list: HostView[]) => void): () => void;
  onFixData(fn: (m: { terminalId: string; data: string }) => void): () => void;
  onFixExit(fn: (m: { terminalId: string; code: number | null }) => void): () => void;
}

/**
 * The Mac app's Foliation sign-in (desktop/electron/foliation.cjs `status()`): never a token.
 * signedOut (with why: denied, expired, refresh_expired, refresh_reused, refresh_invalid, unreadable,
 * signout_offline, error), signingIn (the device code), signedIn, needsApp (a full login that hasn't
 * found its web app), userTokensOff (the web app's app tokens are off, or not for this role),
 * unreachable (Foliation didn't answer; tried again).
 */
export type FoliationState = "signedOut" | "signingIn" | "signedIn" | "needsApp" | "userTokensOff" | "unreachable";

/** The local server's link to the web app (server/src/cloudBridge.ts, shared/protocol.ts CloudLinkState). */
export type FoliationLink = "off" | "idle" | "connecting" | "connected" | "unreachable" | "expired" | "signedOut" | "forbidden" | "revoked" | "mismatch";

/**
 * This Mac on the web app (desktop/electron/mac-web.cjs): its runner also dials the web app as
 * `runner-mac-<slug>`. `state`: off, working (asking Foliation), waitingRestart (its runner joins at
 * its next restart), runnerOff, connecting, connected, revoked (its token was revoked: Reconnect),
 * problem (Foliation refused; `message` says why).
 */
export interface MacOnWebStatus {
  want: boolean;
  onWeb: boolean;
  state: "off" | "working" | "waitingRestart" | "runnerOff" | "connecting" | "connected" | "revoked" | "problem";
  runnerId?: string | null;
  /** the Mac's name on the web app */
  name?: string;
  /** the web app's host it dials */
  host?: string;
  expiresAt?: number;
  message?: string;
  /** the web app's token names, when it has too many */
  tokens?: string[];
  /** this Mac's earlier tokens not revoked yet */
  unrevoked?: string[];
  /** this Mac's earlier tokens in another web app this sign-in can't revoke ("name (org/app)") */
  abandoned?: string[];
  /** a request to Foliation is under way: the toggle waits for it */
  busy?: boolean;
}

export interface FoliationStatus {
  state: FoliationState;
  mac?: MacOnWebStatus;
  reason?: string;
  message?: string;
  /** how the login is kept: the macOS Keychain, plain (tests only), or null (it can't be) */
  keychain: "keychain" | "plain" | null;
  /** Foliation's host */
  foliation: string;
  /** the web app last used (its address), for the next sign-in */
  lastApp: string | null;
  device?: { userCode: string; verificationUri: string; expiresAt: number; scoped: boolean; app: string | null; clientName: string };
  account?: { email: string; name: string };
  /** app: an app-scoped grant (this web app only); full: a full Foliation login */
  login?: "app" | "full";
  /** a full login although an app grant was asked for: this Foliation has no app-scoped sign-in */
  grantAsked?: boolean;
  app?: { org: string; slug: string; url: string | null };
  link?: FoliationLink | null;
  userTokens?: "off" | "role";
  choices?: { org: string; slug: string; url: string | null; role: string | null }[];
}

export interface FoliationBridge {
  status(): Promise<FoliationStatus>;
  signIn(address?: string | null): Promise<FoliationStatus>;
  openVerification(): Promise<void>;
  cancel(): Promise<void>;
  chooseApp(address: string): Promise<void>;
  enableUserTokens(): Promise<void>;
  retry(): Promise<void>;
  /** `takeMacOff` (default true): This Mac leaves the web app and its token is revoked first */
  signOut(takeMacOff?: boolean): Promise<void>;
  /** absent in an app from before "This Mac on the web app" */
  setMacOnWeb?(on: boolean): Promise<void>;
  macRetry?(): Promise<void>;
  takeMacOff?(): Promise<void>;
  onChanged(fn: (s: FoliationStatus) => void): () => void;
}

export interface DesktopBridge {
  desktop: true;
  platform: string;
  version(): Promise<string>;
  chooseFolder(): Promise<string | null>;
  hosts?: HostsBridge;
  /** absent in an app from before Foliation sign-in */
  foliation?: FoliationBridge;
}

/** The desktop app's bridge, when this page runs in it. */
export function desktopBridge(): DesktopBridge | undefined {
  const b = (globalThis as { tetherDesktop?: DesktopBridge }).tetherDesktop;
  return b && b.desktop === true ? b : undefined;
}

/** The SSH host flows, when this page runs in the desktop app. */
export const hostsBridge = (): HostsBridge | undefined => desktopBridge()?.hosts;

/** The Foliation sign-in, when this page runs in a desktop app that has it. */
export const foliationBridge = (): FoliationBridge | undefined => desktopBridge()?.foliation;

/** "Error invoking remote method 'hosts:add': Error: <message>" → "<message>". */
export function bridgeError(e: unknown): string {
  const m = (e as Error)?.message ?? String(e);
  return m.replace(/^Error invoking remote method '[^']*': (?:Error: )?/u, "") || "That did not work.";
}

interface HostsState {
  /** the app's hosts; empty outside the desktop app */
  hosts: HostView[];
  loaded: boolean;
  /** the Add host dialog */
  addOpen: boolean;
}

export const useHosts = create<HostsState>(() => ({ hosts: [], loaded: false, addOpen: false }));

let started = false;
/** Follows the app's hosts (once). Nothing outside the desktop app. */
export function startHosts(bridge: HostsBridge | undefined = hostsBridge()) {
  if (started || !bridge) return;
  started = true;
  bridge.onChanged((hosts) => useHosts.setState({ hosts, loaded: true }));
  void bridge.list().then(
    (hosts) => useHosts.setState({ hosts, loaded: true }),
    () => useHosts.setState({ loaded: true }),
  );
}

/** The host whose runner this is, if any. */
export const hostOfRunner = (hosts: HostView[], runnerId: string) => hosts.find((h) => h.runnerId === runnerId);

/** "Also used by …": the other apps a guest's runner serves (hello's `upstreams`), as the host page names them. */
export function alsoUsedBy(upstreams: { kind: "cloud" | "desktop"; label: string; connected: boolean }[] | undefined): string[] {
  return (upstreams ?? []).map((u) => `${u.kind === "cloud" ? `${u.label} (web app)` : u.label}${u.connected ? "" : " (not connected)"}`);
}

/** What a host's state says, in a few words. */
export const HOST_STATE_LABEL: Record<HostState, string> = {
  setting_up: "Setting up…",
  attention: "Needs attention",
  connecting: "Connecting…",
  connected: "Connected",
  reconnecting: "Reconnecting…",
  disconnected: "Not connected",
  removing: "Removing…",
};

/** The dot's look: on (connected), busy (setting up, connecting), off (gray: not connected), or attention. */
export function hostDot(state: HostState): "on" | "busy" | "off" | "attention" {
  if (state === "connected") return "on";
  if (state === "attention") return "attention";
  if (state === "setting_up" || state === "connecting" || state === "reconnecting" || state === "removing") return "busy";
  return "off";
}

/** Passed checks, the step that needs the person (or runs), and the ones not reached yet. */
export function splitSteps(steps: HostStep[]) {
  const passed = steps.filter((s) => s.status === "ok");
  const current = steps.find((s) => s.status === "running" || s.status === "failed" || s.status === "action");
  const later = steps.filter((s) => s.status === "pending" || (s.status === "unchecked" && s !== current));
  return { passed, current, later };
}

/** Whether Connect or Disconnect applies to a host now (neither while it's set up, updated or removed). */
export function hostConnection(h: Pick<HostView, "state" | "tunnel" | "busy">): "connect" | "disconnect" | undefined {
  if (h.busy || h.state === "removing") return undefined;
  return h.state === "connected" || h.tunnel !== "stopped" ? "disconnect" : "connect";
}

/**
 * What the page says about an SSH host whose runner isn't here yet, so its sessions read as on their
 * way, not gone: connecting (at launch, after sleep, a reconnect), failing and trying again (with
 * why, and Retry), needing attention (its page), or not connected (Connect). Nothing once the runner
 * is online, for a host being removed, or one not set up yet (it has no sessions).
 */
export interface HostWait {
  kind: "connecting" | "failed" | "attention" | "off";
  /** "Connecting to devbox via SSH…", "Couldn't reach devbox", "devbox needs attention", "devbox isn't connected" */
  title: string;
  /** why it failed, or what it's doing now */
  detail?: string;
  /** a try is running now (a spinner), else it's waiting to try again (Retry) */
  trying: boolean;
}

export function hostWait(host: HostView | undefined, runnerOnline: boolean | undefined): HostWait | undefined {
  if (!host || runnerOnline || !host.runnerId || !host.setupDone) return undefined;
  const n = host.name || host.alias;
  switch (host.state) {
    case "removing":
      return undefined;
    case "setting_up":
      return { kind: "connecting", title: `Setting up ${n}…`, trying: true };
    case "attention":
      return { kind: "attention", title: `${n} needs attention`, detail: host.error || splitSteps(host.steps).current?.message || undefined, trying: false };
    case "disconnected":
      return { kind: "off", title: `${n} isn't connected`, trying: false };
  }
  // connecting, reconnecting, or connected with its runner not at this page yet
  const failure = host.failure || (host.tunnel === "down" ? host.detail : "");
  if (failure) return { kind: "failed", title: `Couldn't reach ${n}`, detail: failure.replace(/\s*Trying again\.$/u, ""), trying: host.tunnel !== "down" };
  return { kind: "connecting", title: `Connecting to ${n} via SSH…`, ...(host.tunnel === "up" || host.state === "connected" ? { detail: "Waiting for its runner." } : {}), trying: true };
}
