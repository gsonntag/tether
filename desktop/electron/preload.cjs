// What the window may ask of the main process, and nothing else (no Node, no ipcRenderer): the
// app's version and platform, the native folder picker, and the SSH host flows (PR 4, hosts.cjs).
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

const api = Object.freeze({
  desktop: true,
  platform: process.platform,
  version: () => invoke('desktop:version'),
  /** A folder the person picks in the system dialog, or null when they cancel. */
  chooseFolder: () => invoke('desktop:choose-folder'),
  hosts,
});

contextBridge.exposeInMainWorld('tetherDesktop', api);
