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

/** How a host is reached (hosts.cjs "Connect through"): SSH only, Foliation falling back to SSH, or Foliation only. */
export type HostVia = "ssh" | "foliation" | "foliation-only";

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
  /** connects whenever Tether opens; else only on Connect (SSH only: through Foliation it comes back with SSH) */
  always: boolean;
  /** Connect through (absent from an app before Foliation: SSH) */
  via?: HostVia;
  /** through Foliation: Always connect as it comes back with SSH */
  alwaysBefore?: boolean | null;
  /** how it is reached now: ssh (its runner is at this Mac's server), foliation (through the web app), or null */
  path?: "ssh" | "foliation" | null;
  /** through Foliation, but over SSH for now: the web app hasn't listed it for a while */
  fallback?: boolean;
  /** the web app on Foliation lists its runner now */
  onWebApp?: boolean;
  /** ...and its runner, over SSH, says it is connected to that web app (moving needs it) */
  webAppChecked?: boolean;
  /** this Mac's link to the web app (null: not signed in this run) */
  link?: FoliationLink | null;
  setupDone: boolean;
  state: HostState;
  busy: "setup" | "update" | "remove" | "move" | null;
  /** own mode on the web app (moved to Foliation by this Mac): its token's name and expiry, the web app's host */
  web?: { name: string; expiresAt: number | null; label: string | null } | null;
  /** signed in to Foliation now: a moved host's token can be revoked only then */
  signedIn?: boolean;
  /** taken off the web app while signed out: its token's name, valid until the next sign-in revokes it */
  webTokenLeft?: string | null;
  /** own mode, also running the web app's runner (tether-runner): moved only through the guided steps */
  twoRunners?: boolean;
  /** own mode, not on the web app: what Move to Foliation would do (update first, restart its runner, a new id) */
  ownMove?: { update: boolean; restart: boolean; newId: string | null } | null;
  /** the guided move to one runner: each step's script, how each ended, what still works there */
  oneRunner?: OneRunnerView | null;
  /** what a move to Foliation is doing now */
  moveNote?: string | null;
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

/** The guided move's steps that run in an assisted terminal, in order (desktop/electron/host-assist.cjs MOVE_SCRIPTS). */
export type MoveStep = "move_stop" | "move_update" | "move_start" | "move_dry_run" | "move_merge";

export interface OneRunnerView {
  /** how each step's terminal ended (0: it worked; null: closed or stopped) */
  done: Partial<Record<MoveStep, number | null>>;
  /** what still works on Tether's own runner there (the first step), when last looked at */
  idle: { known: boolean; busy: string[]; why?: string; at: number } | null;
  /** each step's script on the host, exactly as it runs */
  commands: Record<MoveStep, string>;
  /** Tether uses the web app's runner there now (switched) */
  switched: boolean;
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
  /** Connect through (absent from an app before Foliation). Moving to Foliation needs the web app to list its runner now. */
  setVia?(id: string, via: HostVia): Promise<void>;
  /** The web app's runners hidden on this Mac. */
  cloudHidden?(): Promise<string[]>;
  setCloudHidden?(runnerId: string, hidden: boolean): Promise<void>;
  onCloudHiddenChanged?(fn: (ids: string[]) => void): () => void;
  /** Move to Foliation for a host Tether set up itself (absent from an app before own-mode moves). */
  moveToFoliation?(id: string, via?: HostVia): Promise<void>;
  /** Takes such a host off the web app: back on SSH, its file removed there, its token revoked. */
  leaveWebApp?(id: string): Promise<void>;
  checkIdle?(id: string): Promise<OneRunnerView["idle"]>;
  /** Hosts' web app tokens Tether couldn't revoke yet (tried again at the next sign-in), and ones Foliation wouldn't let it. */
  webTokens?(): Promise<{ unrevoked: string[]; abandoned: string[] }>;
  /** The confirm for one step of the guided move; its terminal (openFix with the step's id) must follow. */
  confirmMoveStep?(id: string, step: MoveStep): Promise<void>;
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
  /** not picked yet: signed in, the checklist not confirmed (nothing joins until the person picks) */
  undecided?: boolean;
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
  /** This Mac on the web app (absent until the app has it) */
  setMacOnWeb?(on: boolean): Promise<unknown>;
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

/** Whether Connect or Disconnect applies to a host now (neither while it's set up, updated or removed, nor through Foliation). */
export function hostConnection(h: Pick<HostView, "state" | "tunnel" | "busy" | "via">): "connect" | "disconnect" | undefined {
  if (h.busy || h.state === "removing" || viaOf(h) !== "ssh") return undefined;
  return h.state === "connected" || h.tunnel !== "stopped" ? "disconnect" : "connect";
}

/** A host's Connect through (SSH for an app before Foliation). */
export const viaOf = (h: Pick<HostView, "via">): HostVia => h.via ?? "ssh";

/** Connect through, in the page's words. */
export const VIA_LABEL: Record<HostVia, string> = {
  foliation: "Foliation (SSH if Foliation is down)",
  "foliation-only": "Foliation only",
  ssh: "SSH only",
};

/** How the host is reached now, in a few words ("Through Foliation", "Over SSH (Foliation is down)"), or undefined when it isn't. */
export function hostPathLabel(h: Pick<HostView, "path" | "fallback">): string | undefined {
  if (h.path === "foliation") return "Through Foliation";
  if (h.path === "ssh") return h.fallback ? "Over SSH while Foliation is down" : "Over SSH";
  return undefined;
}

/** "Through Foliation" → "through Foliation", mid-sentence. */
export const midSentence = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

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
  // Through Foliation (not falling back): waiting for the web app to list it.
  if (viaOf(host) !== "ssh" && !host.fallback) {
    if (host.failure) return { kind: "failed", title: `Couldn't reach ${n} through Foliation`, detail: host.failure, trying: true };
    const why = host.link === "connected" ? "Waiting for the web app to list it." : "Waiting for Foliation.";
    return { kind: "connecting", title: `Connecting to ${n} via Foliation…`, detail: viaOf(host) === "foliation" ? `${why} SSH takes over if it isn't there within 30 seconds.` : why, trying: true };
  }
  // connecting, reconnecting, or connected with its runner not at this page yet
  const failure = host.failure || (host.tunnel === "down" ? host.detail : "");
  const meanwhile = host.fallback ? "Foliation is down, so Tether uses SSH meanwhile." : "";
  if (failure) return { kind: "failed", title: `Couldn't reach ${n}`, detail: [meanwhile, failure.replace(/\s*Trying again\.$/u, "")].filter(Boolean).join(" "), trying: host.tunnel !== "down" };
  const waiting = host.tunnel === "up" || host.state === "connected" ? "Waiting for its runner." : "";
  const detail = [meanwhile, waiting].filter(Boolean).join(" ");
  return { kind: "connecting", title: `Connecting to ${n} via SSH…`, ...(detail ? { detail } : {}), trying: true };
}
