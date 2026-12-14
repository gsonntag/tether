// Tether for macOS (docs/notes/desktop-plan.md, PR 3): the main process.
//
// At launch: the fixed port; a new browser key and app token, the runner's token kept
// (runner-tokens.json); the local server (bundled Bun, server/ in local mode) on 127.0.0.1:<port>;
// This Mac's runner (runtime copied to the app's data folder, run by launchd, systemd or detached);
// the key cookie; the window on http://127.0.0.1:<port>/; the app client (its own WebSocket to the
// server, owner rights) and resumeAll once the runner connects.
// At quit: the dialog in quit.cjs.

const electron = require('electron');
const { app, BrowserWindow, ipcMain, session, shell } = electron;
const os = require('node:os');
const { dirname, join } = require('node:path');

const { desktopPaths, RUNNER_ID } = require('./paths.cjs');
const { prepareTokens, privateDir, randomSecret, writeUrlFile } = require('./secrets.cjs');
const { isPortFree, loadOrChoosePort, pickPort, savePort } = require('./port.cjs');
const { LocalServer, endStaleServer } = require('./local-server.cjs');
const { findRuntime, installRunnerRuntime } = require('./runtime.cjs');
const { resolveShellEnv, runnerPath, userShell } = require('./shell-env.cjs');
const { RunnerService, prepareRunnerHome, runnerEnv } = require('./runner-service.cjs');
const { AppClient } = require('./app-client.cjs');
const { busySessions, describeBusy, quitFlow, BUTTONS, CHOICES, UNKNOWN_BUTTONS } = require('./quit.cjs');
const { appOrigin, guardContents, secureSession, webPreferences } = require('./security.cjs');
const { assertAppFrame } = require('./bridge-guard.cjs');

const PRODUCT_NAME = 'Tether';
/** The window's storage partition: persistent, so the page's localStorage outlives a launch. */
const PARTITION = 'persist:tether';
/** The cookie the local server reads (server/src/local.ts LOCAL_KEY_COOKIE). */
const LOCAL_KEY_COOKIE = 'tether_local_key';
const THIS_COMPUTER = process.platform === 'darwin' ? 'This Mac' : 'This computer';

app.setName(PRODUCT_NAME);
/** The main process's log: stdout (tests, a terminal) and, once the data folder is known, logs/main.log. */
let logFile;
const log = (line) => {
  console.log(`[desktop] ${line}`);
  if (logFile) {
    try {
      require('node:fs').appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
    } catch {}
  }
};

let paths;
let server;
let client;
let runnerService;
let mainWindow;
let origin;
/** "quit" once the quit flow said so: the next before-quit goes through. */
let quitConfirmed = false;
let quitting;
let progressWindow;

if (!app.requestSingleInstanceLock()) {
  // Another Tether owns the port and the runner: show its window instead.
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(launch).catch(fail);
}

async function launch() {
  paths = desktopPaths({ userData: app.getPath('userData'), home: app.getPath('home') });
  privateDir(paths.userData);
  privateDir(paths.logsDir);
  logFile = join(paths.logsDir, 'main.log');
  log(`Tether ${app.getVersion()} starting`);
  const runtime = findRuntime({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, desktopDir: join(__dirname, '..') });
  log(`runtime ${runtime.id} at ${runtime.root}`);

  // The login shell's PATH is read while the server starts (it can take a few seconds).
  const shellEnv = resolveShellEnv({ timeoutMs: 10_000 });

  const port = await choosePort();
  origin = appOrigin(port);
  const tokens = prepareTokens(paths.tokensFile);
  const key = randomSecret();
  writeUrlFile(paths.urlFile, port, tokens.runner);

  server = new LocalServer({ runtime, port, key, tokensFile: paths.tokensFile, logFile: paths.serverLog, pidFile: paths.serverPidFile });
  await server.start();
  log(`local server on ${origin}`);

  runnerService = new RunnerService({ paths, home: app.getPath('home'), log });
  const saved = runnerService.saved();
  const runnerRuntime = installRunnerRuntime(runtime, paths.runtimesDir, { keep: [saved.runtimeId] });
  prepareRunnerHome(paths, THIS_COMPUTER);
  const env = await shellEnv;
  if (env.status !== 'ok') log(`the login shell's PATH wasn't read (${env.reason}); using the usual places`);
  const user = safeUser();
  const rEnv = runnerEnv({ paths, home: app.getPath('home'), user, shell: userShell(), lang: env.env?.LANG, path: runnerPath({ shellEnv: env, home: app.getPath('home'), bunDir: dirname(runnerRuntime.bun) }) });
  const did = await runnerService.ensure(runnerRuntime, rEnv);
  log(`runner (${runnerService.mode}): ${did}`);

  const ses = session.fromPartition(PARTITION);
  secureSession(ses, port);
  await ses.cookies.set({ url: `${origin}/`, name: LOCAL_KEY_COOKIE, value: key, httpOnly: true, sameSite: 'strict', path: '/' });

  ipcMain.handle('desktop:version', (event) => {
    assertAppFrame(event, mainWindow, origin);
    return app.getVersion();
  });
  ipcMain.handle('desktop:choose-folder', async (event) => {
    assertAppFrame(event, mainWindow, origin);
    const res = await electron.dialog.showOpenDialog(mainWindow, { properties: ['openDirectory', 'createDirectory'] });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });

  client = new AppClient({ url: origin, token: tokens.app, runnerId: RUNNER_ID, log });
  let resumed = false;
  client.on('runner', (info) => {
    if (!info) return log('runner disconnected');
    log(`runner connected${info.paused ? ` (paused: ${info.paused})` : ''}`);
    // Opening the app is the person coming back: stopAll's pause ends (once per launch). Sessions'
    // own held queues stay held until each is resumed.
    if (!resumed && info.stopAll) {
      resumed = true;
      client
        .rpc(RUNNER_ID, 'resumeAll', {}, 15_000)
        .then(() => log('resumeAll done'))
        .catch((e) => {
          resumed = false;
          log(`resumeAll failed: ${e.message}`);
        });
    }
  });
  client.start();

  createWindow();
  app.on('activate', () => showWindow());
}

function createWindow() {
  const win = new BrowserWindow({
    title: PRODUCT_NAME,
    width: 1280,
    height: 800,
    minWidth: 480,
    minHeight: 400,
    backgroundColor: '#1a1b1e',
    show: false,
    webPreferences: webPreferences({ preload: join(__dirname, 'preload.cjs'), partition: PARTITION }),
  });
  mainWindow = win;
  guardContents(win.webContents, origin, (url) => shell.openExternal(url).catch(() => {}));
  win.once('ready-to-show', () => win.show());
  // The page sets its own title; the window keeps the app's name.
  win.on('page-title-updated', (e) => e.preventDefault());
  win.webContents.on('render-process-gone', () => {
    if (!win.isDestroyed()) win.loadURL(`${origin}/`).catch(() => {});
  });
  // Closing the last window quits on Linux and Windows, through the quit dialog; the window closes
  // only once quitting is decided (Cancel keeps it). On macOS the app stays, as usual.
  win.on('close', (e) => {
    if (process.platform !== 'darwin' && !quitConfirmed) {
      e.preventDefault();
      app.quit();
    }
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = undefined;
  });
  win.loadURL(`${origin}/`).catch((e) => log(`the window didn't load: ${e.message}`));
  return win;
}

function showWindow() {
  if (!origin) return;
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/** The saved port; if something else listens there, say so and offer a new one. */
async function choosePort() {
  const { port, fresh } = await loadOrChoosePort(paths.portFile);
  if (fresh) log(`chose port ${port}`);
  if (await endStaleServer(paths.serverPidFile)) log('ended a local server an earlier run left behind');
  if (await isPortFree(port)) return port;
  const res = await electron.dialog.showMessageBox({
    type: 'warning',
    message: `Tether's port ${port} is in use by another program.`,
    detail: "Tether keeps one port, so the window keeps its drafts and settings. Quit and close the other program, or pick a new port (the window's saved drafts and settings start over).",
    buttons: ['Pick a New Port', 'Quit'],
    defaultId: 0,
    cancelId: 1,
  });
  if (res.response !== 0) {
    app.exit(0);
    return new Promise(() => {});
  }
  const next = await pickPort();
  savePort(paths.portFile, next);
  log(`moved to port ${next}`);
  return next;
}

app.on('before-quit', (event) => {
  if (quitConfirmed || !server) return;
  event.preventDefault();
  quitting ??= decideQuit().finally(() => (quitting = undefined));
});

/**
 * What runs on This Mac, for the quit dialog: the runner's own list, fetched now. Without it (the
 * runner isn't connected, or the list didn't come) it is unknown, and the dialog asks, unless the
 * runner's service is positively known not to be running (then there is nothing to stop).
 */
async function busyNow() {
  if (client?.runner()) {
    try {
      return { known: true, busy: busySessions(await client.refreshSessions(5000)) };
    } catch (e) {
      return { known: false, why: `its session list didn't come (${e.message})` };
    }
  }
  const st = await runnerService.status().catch((e) => ({ running: false, unknown: e.message }));
  if (st.unknown) return { known: false, why: `its runner isn't connected, and its service couldn't be checked (${st.unknown})` };
  if (!st.running && !st.loaded) return { known: true, busy: [] };
  return { known: false, why: "its runner is running but isn't connected to Tether" };
}

const parentWindow = () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined);

async function decideQuit() {
  const answer = await quitFlow({
    listBusy: busyNow,
    askUnknown: async (why) => {
      const res = await electron.dialog.showMessageBox(parentWindow(), {
        type: 'question',
        message: `Tether can't tell whether sessions on ${THIS_COMPUTER} are running.`,
        detail: `${why[0].toUpperCase()}${why.slice(1)}.\n\nStop its runner (sessions are stopped first if it answers), or keep it running in the background. Sessions on other computers keep running either way.`,
        buttons: UNKNOWN_BUTTONS,
        defaultId: 1,
        cancelId: 2,
        noLink: true,
      });
      return CHOICES[res.response] ?? 'cancel';
    },
    ask: async (busy) => {
      const res = await electron.dialog.showMessageBox(parentWindow(), {
        type: 'question',
        message: `Sessions are still running on ${THIS_COMPUTER}.`,
        detail: `${describeBusy(busy)}\n\nStop them, or keep them running in the background: reopen Tether to see how they went. Sessions on other computers keep running either way.`,
        buttons: BUTTONS,
        defaultId: 1,
        cancelId: 2,
        noLink: true,
      });
      return CHOICES[res.response] ?? 'cancel';
    },
    stopAll: () => client.rpc(RUNNER_ID, 'stopAll', {}, 40_000),
    progress: (on) => (on ? showProgress() : hideProgress()),
    reportNotStopped: async (list) => {
      log(`not stopped: ${list.map((s) => s.title).join(', ')}`);
      await electron.dialog.showMessageBox(parentWindow(), {
        type: 'warning',
        message: list.length === 1 ? "A session didn't stop." : `${list.length} sessions didn't stop.`,
        detail: `${list.map((s) => `• ${s.title || s.id}: ${s.why}`).join('\n')}\n\nTether stops ${THIS_COMPUTER}'s runner next.`,
        buttons: ['Continue'],
      });
    },
    reportCancelled: async (list) => {
      await electron.dialog.showMessageBox(parentWindow(), {
        type: 'warning',
        message: `Stopping was cancelled: ${THIS_COMPUTER}'s runner was resumed while it stopped sessions.`,
        detail: `${list.length ? `Not stopped:\n${list.map((s) => `• ${s.title || s.id}`).join('\n')}\n\n` : ''}Tether didn't quit. Quit again to choose.`,
        buttons: ['OK'],
      });
    },
    stopRunner: async () => {
      await runnerService.stop();
      log('runner stopped');
    },
    askStopFailed: async (err) => {
      const res = await electron.dialog.showMessageBox(parentWindow(), {
        type: 'warning',
        message: `Tether couldn't stop ${THIS_COMPUTER}'s runner.`,
        detail: `${err.message}.\n\nIt may still be running. Quit anyway, or cancel and try again.`,
        buttons: ['Quit Anyway', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      });
      return res.response === 0 ? 'quit' : 'cancel';
    },
    log,
  });
  log(`quit: ${answer}`);
  if (answer !== 'quit') return;
  quitConfirmed = true;
  await shutdown();
  app.quit();
}

/** The app's own parts end; This Mac's runner keeps running unless the quit flow stopped it. */
async function shutdown() {
  client?.close();
  await server?.stop().catch(() => {});
  server = undefined;
}

function showProgress() {
  if (progressWindow && !progressWindow.isDestroyed()) return;
  mainWindow?.setProgressBar?.(2);
  progressWindow = new BrowserWindow({
    parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
    modal: !!mainWindow,
    width: 340,
    height: 96,
    resizable: false,
    minimizable: false,
    maximizable: false,
    closable: false,
    frame: false,
    show: true,
    backgroundColor: '#1a1b1e',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  progressWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  progressWindow.webContents.on('will-navigate', (e) => e.preventDefault());
  progressWindow.loadFile(join(__dirname, 'stopping.html')).catch(() => {});
}

function hideProgress() {
  mainWindow?.setProgressBar?.(-1);
  if (progressWindow && !progressWindow.isDestroyed()) progressWindow.destroy();
  progressWindow = undefined;
}

function safeUser() {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER;
  }
}

async function fail(error) {
  console.error(`Tether couldn't start: ${error?.stack ?? error}`);
  await server?.stop().catch(() => {});
  try {
    electron.dialog.showErrorBox("Tether couldn't start", `${error?.message ?? error}${paths ? `\n\nLogs: ${paths.logsDir}` : ''}`);
  } catch {}
  app.exit(1);
}
