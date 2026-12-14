// What the window may ask of the main process, and nothing else (no Node, no ipcRenderer): the
// app's version and platform, and the native folder picker. PR 4 adds the SSH host flows.
// Main checks every call comes from the app's own window and origin (bridge-guard.cjs).

const { contextBridge, ipcRenderer } = require('electron');

const api = Object.freeze({
  desktop: true,
  platform: process.platform,
  version: () => ipcRenderer.invoke('desktop:version'),
  /** A folder the person picks in the system dialog, or null when they cancel. */
  chooseFolder: () => ipcRenderer.invoke('desktop:choose-folder'),
});

contextBridge.exposeInMainWorld('tetherDesktop', api);
