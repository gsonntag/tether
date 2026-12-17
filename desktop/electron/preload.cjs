// What the window may ask of the main process, and nothing else (no Node, no ipcRenderer): the
// app's version and platform, the native folder picker, the SSH host flows (PR 4, hosts.cjs) and
// the Foliation sign-in (foliation.cjs; the window gets its status, never a token).
// Main checks every call comes from the app's own window and origin, and every argument's shape
// (bridge-guard.cjs).

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

/** A listener on one main → window channel; returns its removal. */
function listen(channel, fn) {
  if (typeof fn !== 'function') throw new TypeError('a function');
  const on = (_event, payload) => fn(payload);
  ipcRenderer.on(channel, on);
  return () => ipcRenderer.removeListener(channel, on);
}

const hosts = Object.freeze({
  list: () => invoke('hosts:list'),
  /** Adds an SSH alias or user@host (and an optional name); its setup starts. Resolves with its view. */
  add: (alias, name) => invoke('hosts:add', alias, name),
  rename: (id, name) => invoke('hosts:rename', id, name),
  /** Runs the setup checklist again (fixing what it can). */
  check: (id) => invoke('hosts:check', id),
  /** Installs this app's runner on the host and restarts it there. */
  update: (id) => invoke('hosts:update', id),
  scanHostKey: (id) => invoke('hosts:scan-key', id),
  /** Trusts the key shown: its fingerprints, as shown. */
  acceptHostKey: (id, fingerprints) => invoke('hosts:accept-key', id, fingerprints),
  rejectHostKey: (id) => invoke('hosts:reject-key', id),
  enableLinger: (id) => invoke('hosts:enable-linger', id),
  /** A host another computer's Tether set up: this computer installs its runner there instead. */
  takeOver: (id) => invoke('hosts:take-over', id),
  /** The existing step's answer: 'guest' uses the runner already on the host, 'own' installs a separate one. */
  chooseRunner: (id, choice) => invoke('hosts:choose-runner', id, choice),
  /** A host this app set up: switch it to the runner already there (this app's own runner there stops). */
  switchToExisting: (id) => invoke('hosts:switch-to-existing', id),
  connect: (id) => invoke('hosts:connect', id),
  disconnect: (id) => invoke('hosts:disconnect', id),
  /** Always connect: the host connects whenever Tether opens (and now, when turned on). */
  setAlways: (id, on) => invoke('hosts:set-always', id, on),
  /** Stops the runner there and removes ~/.tether (a guest: only its own file and socket); `forget`: only take it off this list. */
  remove: (id, forget) => invoke('hosts:remove', id, !!forget),
  /** Connect through: 'ssh' (only), 'foliation' (SSH if Foliation is down) or 'foliation-only'. */
  setVia: (id, via) => invoke('hosts:set-via', id, via),
  /** The web app's runners hidden on this Mac (their ids). */
  cloudHidden: () => invoke('hosts:cloud-hidden'),
  setCloudHidden: (runnerId, hidden) => invoke('hosts:set-cloud-hidden', runnerId, !!hidden),
  onCloudHiddenChanged: (fn) => listen('hosts:cloud-hidden-changed', fn),
  /** Move to Foliation for a host Tether set up itself (its runner restarts when idle; a token goes there). */
  moveToFoliation: (id, via) => invoke('hosts:move-to-foliation', id, via ?? 'foliation'),
  /** Takes such a host off the web app: back on SSH, its file there removed, its token revoked. */
  leaveWebApp: (id) => invoke('hosts:leave-web-app', id),
  /** Hosts' web app tokens Tether couldn't revoke: { unrevoked: [names], abandoned: [names] } (no secrets). */
  webTokens: () => invoke('hosts:web-tokens'),
  /** What still works on Tether's runner there: { known, busy: [titles], why? }. */
  checkIdle: (id) => invoke('hosts:check-idle', id),
  /** The confirm for one step of the guided move to one runner; its terminal (openFix) must follow. */
  confirmMoveStep: (id, step) => invoke('hosts:confirm-move-step', id, step),
  /** An assisted fix's terminal: { terminalId, command }. */
  openFix: (id, fix, cols, rows) => invoke('hosts:open-fix', id, fix, cols, rows),
  fixInput: (terminalId, data) => invoke('hosts:fix-input', terminalId, data),
  fixResize: (terminalId, cols, rows) => invoke('hosts:fix-resize', terminalId, cols, rows),
  fixClose: (terminalId) => invoke('hosts:fix-close', terminalId),
  onChanged: (fn) => listen('hosts:changed', fn),
  /** { terminalId, data (base64) } */
  onFixData: (fn) => listen('hosts:fix-data', fn),
  /** { terminalId, code } */
  onFixExit: (fn) => listen('hosts:fix-exit', fn),
});

const foliation = Object.freeze({
  /** What Settings → Foliation shows: state, account, web app, device code; never a token. */
  status: () => invoke('foliation:status'),
  /** Starts the device flow; `address`: the web app (asks for that app only), or empty (a full login that finds it). */
  signIn: (address) => invoke('foliation:sign-in', address ?? null),
  /** Opens Foliation's code page (the one the sign-in got) in the browser. */
  openVerification: () => invoke('foliation:open-verification'),
  cancel: () => invoke('foliation:cancel'),
  /** After a full login: the web app this Mac uses (its address, or org/app). */
  chooseApp: (address) => invoke('foliation:choose-app', address),
  /** Turns on the web app's app tokens for owners (the page confirmed first). */
  enableUserTokens: () => invoke('foliation:enable-user-tokens'),
  retry: () => invoke('foliation:retry'),
  /** Signs out; `takeMacOff` (default true): This Mac leaves the web app and its token is revoked first. */
  signOut: (takeMacOff) => invoke('foliation:sign-out', takeMacOff !== false),
  /** This Mac on the web app (mac-web.cjs): the toggle. */
  setMacOnWeb: (on) => invoke('foliation:set-mac-on-web', on === true),
  /** A new token for This Mac (its token was revoked), or try again after a refusal. */
  macRetry: () => invoke('foliation:mac-retry'),
  /** Signed out with This Mac still on the web app: take it off (its token is revoked once signed in again). */
  takeMacOff: () => invoke('foliation:take-mac-off'),
  onChanged: (fn) => listen('foliation:changed', fn),
});

const api = Object.freeze({
  desktop: true,
  platform: process.platform,
  version: () => invoke('desktop:version'),
  /** A folder the person picks in the system dialog, or null when they cancel. */
  chooseFolder: () => invoke('desktop:choose-folder'),
  hosts,
  foliation,
});

contextBridge.exposeInMainWorld('tetherDesktop', api);
