// Tether for macOS (docs/notes/desktop-plan.md, PR 3): the main process.
//
// At launch: the fixed port; a new browser key and app token, the runner's token kept
// (runner-tokens.json); the local server (bundled Bun, server/ in local mode) on 127.0.0.1:<port>;
// This Mac's runner (runtime copied to the app's data folder, run by launchd, systemd or detached);
// the key cookie; the window on http://127.0.0.1:<port>/; the app client (its own WebSocket to the
// server, owner rights) and resumeAll once the runner connects.
// SSH hosts (PR 4, hosts.cjs): the list, each host's setup and its tunnel; the window drives them
// through the preload bridge (hosts:*), every call checked here.
// Foliation sign-in (foliation.cjs): the login in the Keychain-encrypted foliation.bin, the web app
// token in cloud.json for the local server's cloud bridge; the window drives it (foliation:*) and
// only ever sees its status.
// This Mac on the web app (mac-web.cjs): opt-in, on by default once signed in; its runner's
// upstreams.d/cloud.json with a `runner-mac-<slug>` service token, and the state from its hello.
// At quit: the dialog in quit.cjs. Hosts' tunnels end; their runners keep working.

const electron = require('electron');
const { Notices } = require('./notices.cjs');
const { app, BrowserWindow, ipcMain, session, shell } = electron;
const os = require('node:os');
const { dirname, join } = require('node:path');

const { desktopPaths, RUNNER_ID, RUNNER_NAME } = require('./paths.cjs');
const { prepareTokens, privateDir, randomSecret, writeUrlFile } = require('./secrets.cjs');
const { isPortFree, loadOrChoosePort, pickPort, savePort } = require('./port.cjs');
const { LocalServer, endStaleServer } = require('./local-server.cjs');
const { findRuntime, installRunnerRuntime } = require('./runtime.cjs');
const { resolveShellEnv, runnerPath, userShell } = require('./shell-env.cjs');
const { RunnerService, ensureRunner, prepareRunnerHome, runnerEnv } = require('./runner-service.cjs');
const { AppClient } = require('./app-client.cjs');
const { busyState, describeBusy, quitFlow, webNote, BUTTONS, CHOICES, UNKNOWN_BUTTONS } = require('./quit.cjs');
const { crashLimiter, messageBox, quitsWhenAllClosed, shouldResume } = require('./lifecycle.cjs');
const { appOrigin, guardContents, secureSession, webPreferences } = require('./security.cjs');
const { assertAppFrame, checkArgs } = require('./bridge-guard.cjs');
const { HostManager, validateHostId } = require('./hosts.cjs');
const { FixTerminals } = require('./fix-terminal.cjs');
const { validateFix } = require('./host-assist.cjs');
const { Foliation, computerName } = require('./foliation.cjs');
const { MacOnWeb } = require('./mac-web.cjs');
const { HostWebTokens } = require('./host-web.cjs');

const PRODUCT_NAME = 'Tether';
/** The window's storage partition: persistent, so the page's localStorage outlives a launch. */
const PARTITION = 'persist:tether';
/** The cookie the local server reads (server/src/local.ts LOCAL_KEY_COOKIE). */
const LOCAL_KEY_COOKIE = 'tether_local_key';
/** This machine, mid-sentence in the app's own dialogs. */
const THIS_COMPUTER = process.platform === 'darwin' ? 'this Mac' : 'this computer';
const THIS_COMPUTER_CAP = process.platform === 'darwin' ? 'This Mac' : 'This computer';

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
/** The runner's PATH (the login shell's): where tmux is when its server must be ended. */
let runnerPathVar;
let hosts;
let fixTerminals;
let foliation;
let macWeb;
/** own-mode hosts' web app tokens (host-web.cjs) */
let hostWeb;

if (!app.requestSingleInstanceLock()) {
  // Another Tether owns the port and the runner: show its window instead.
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  // The Dock icon (macOS) opens the window again once it was closed.
  app.on('activate', () => showWindow());
  app.whenReady().then(launch).catch(fail);
}

// Closing the last window: macOS keeps the app (Dock icon, menu bar), elsewhere it quits through the
// quit dialog. Without this handler Electron would quit on macOS too.
app.on('window-all-closed', () => {
  if (quitsWhenAllClosed(process.platform)) app.quit();
});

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
  // SSH hosts' runners keep their tokens (hosts.json names them).
  const tokens = prepareTokens(paths.tokensFile, HostManager.tokenNames(paths.hostsFile));
  privateDir(dirname(paths.serverSocket));
  const key = randomSecret();
  writeUrlFile(paths.urlFile, port, tokens.runner);

  // The Foliation sign-in, before the server reads cloud.json: a file left without a login is removed,
  // and a saved login is refreshed when due and gets a fresh web app token. safeStorage keeps its key
  // in the macOS Keychain; Tether refuses to keep a login without it.
  // This Mac's id on the web app goes into cloud.json (the bridge hides it), and the page's status
  // has This Mac's part (mac-web.cjs). Foliation's consent page asks "Allow Tether on <app>?"; the
  // Mac's name is the login's device_label.
  const macName = computerName();
  foliation = new Foliation({ userData: paths.userData, safeStorage: electron.safeStorage, version: app.getVersion(), clientName: 'Tether', deviceLabel: macName, log, macRunnerId: () => macWeb?.cloudRunnerId(), macStatus: () => macWeb?.status() });
  foliation.start();

  server = new LocalServer({ runtime, port, key, tokensFile: paths.tokensFile, logFile: paths.serverLog, pidFile: paths.serverPidFile, socket: paths.serverSocket, cloudFile: paths.cloudFile });
  await server.start();
  log(`local server on ${origin}`);

  runnerService = new RunnerService({ paths, home: app.getPath('home'), log });
  // This Mac on the web app: its runner's upstreams.d/cloud.json, while signed in and switched on.
  macWeb = new MacOnWeb({ foliation, upstreamsDir: paths.runnerUpstreamsDir, computerName: macName, runnerUpstreams: () => runnerService.servesUpstreams(), log });
  hostWeb = new HostWebTokens({ foliation, log });
  const saved = runnerService.saved();
  const runnerRuntime = installRunnerRuntime(runtime, paths.runtimesDir, { keep: [saved.runtimeId] });
  prepareRunnerHome(paths, RUNNER_NAME);
  const env = await shellEnv;
  if (env.status !== 'ok') log(`the login shell's PATH wasn't read (${env.reason}); using the usual places`);
  const user = safeUser();
  const rEnv = runnerEnv({ paths, home: app.getPath('home'), user, shell: userShell(), lang: env.env?.LANG, path: runnerPath({ shellEnv: env, home: app.getPath('home'), bunDir: dirname(runnerRuntime.bun) }) });
  runnerPathVar = rEnv.PATH;
  // A runner that can't start (on macOS: Tether's background item turned off in System Settings)
  // never stops the app: the window opens, and says why This Mac isn't there.
  const started = await ensureRunner(runnerService, runnerRuntime, rEnv, log);
  if (started.ok) log(`runner (${runnerService.mode}): ${started.did}`);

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
  /** whether this launch has looked at the runner's pause (its first connection) */
  let checked = false;
  client.on('runner', (info) => {
    // Its hello's `upstreams` say how its link to the web app is (Settings → Foliation).
    macWeb.runnerInfo(info);
    if (!info) return log('runner disconnected');
    log(`runner connected${info.paused ? ` (paused: ${info.paused})` : ''}`);
    if (checked) return;
    checked = true;
    // Opening the app is the person coming back: a pause left by "Stop sessions and quit" ends, at
    // the first connection of the launch only (a later pause is the person's). Sessions' own held
    // queues stay held until each is resumed.
    if (!shouldResume(info)) return;
    client
      .rpc(RUNNER_ID, 'resumeAll', {}, 15_000)
      .then(() => log('resumeAll done'))
      .catch((e) => {
        checked = false;
        log(`resumeAll failed: ${e.message}`);
      });
  });
  // Sessions that need you, finish or fail, and agents' notes for you: the system's notifications.
  // The app client is paired with the web app too (server/src/cloudBridge.ts), so runners reached
  // through Foliation notify here as well, except the ones the person hid on this Mac.
  const notices = new Notices({ Notification: electron.Notification, focused: () => !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused(), open: openOn, log });
  client.on('notify', (runnerId, n) => {
    if (!hosts?.hiddenNow(runnerId)) notices.show(runnerId, n);
  });
  client.start();

  const send = (channel, payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
  };
  hosts = new HostManager({
    file: paths.hostsFile,
    tokensFile: paths.tokensFile,
    localSocket: paths.serverSocket,
    client,
    runtime,
    cacheDirs: [paths.downloadsDir, join(__dirname, '..', 'build', 'downloads')],
    web: hostWeb,
    log,
  });
  hosts.on('changed', (list) => send('hosts:changed', list));
  hosts.on('hidden', (ids) => send('hosts:cloud-hidden-changed', ids));
  fixTerminals = new FixTerminals({ bun: runtime.bun, ptyHost: runtime.ptyHost, home: app.getPath('home'), send });
  registerHostHandlers();

  let hostWebKey;
  let hostsSignedIn = hostWeb.signedIn();
  foliation.on('changed', (status) => {
    send('foliation:changed', status);
    macWeb.loginChanged();
    // Hosts' tokens that couldn't be revoked before: at each new sign-in (or web app). The host pages
    // then stop saying a token waits (`webTokenLeft`).
    const key = foliation.rec?.app ? `${foliation.rec.loginId}|${foliation.rec.app.org}/${foliation.rec.app.slug}|${foliation.state}` : '';
    if (key && key !== hostWebKey && hostWeb.signedIn()) void hostWeb.retry().finally(() => hosts.changed());
    hostWebKey = key;
    // The host pages say what a moved host's Take off can do signed in or out (`signedIn`).
    if (hostWeb.signedIn() !== hostsSignedIn) {
      hostsSignedIn = hostWeb.signedIn();
      hosts.changed();
    }
  });
  macWeb.on('changed', () => foliation.changed());
  client.on('cloud', (state) => foliation.linkState(state));
  electron.powerMonitor.on('resume', () => {
    foliation.wake();
    macWeb.wake();
  });
  macWeb.start();
  registerFoliationHandlers();
  // Computing the runner's upload (its id says whether a host needs an update) takes a moment.
  setImmediate(() => {
    try {
      hosts.runtimeInfo();
    } catch (e) {
      log(`the runner upload for hosts couldn't be prepared: ${e.message}`);
    }
    hosts.startAll();
  });

  createWindow();
  if (!started.ok) {
    messageBox(electron.dialog, () => mainWindow, { type: 'warning', message: "The local runner couldn't start.", detail: started.message, buttons: ['OK'] }).catch(() => {});
  }
}

/**
 * The SSH host flows the window may ask for (preload.cjs `hosts`). Each checks the caller is the
 * app's own window and every argument's type and shape; errors come back as messages only.
 */
function registerHostHandlers() {
  const handle = (channel, types, fn) =>
    ipcMain.handle(channel, async (event, ...args) => {
      assertAppFrame(event, mainWindow, origin);
      checkArgs(args, types);
      try {
        return await fn(...args);
      } catch (e) {
        // A message the window can show; never a stack.
        throw new Error(e?.message ? String(e.message).slice(0, 2000) : 'That did not work.');
      }
    });
  const id = (v) => validateHostId(v);
  handle('hosts:list', [], () => hosts.list());
  handle('hosts:add', ['string', 'string?'], (alias, name) => hosts.add(alias, name));
  handle('hosts:rename', ['string', 'string'], (h, name) => hosts.rename(id(h), name));
  handle('hosts:check', ['string'], (h) => void hosts.check(id(h)).catch(() => {}));
  handle('hosts:update', ['string'], (h) => void hosts.update(id(h)).catch(() => {}));
  handle('hosts:scan-key', ['string'], (h) => hosts.scanHostKey(id(h)));
  handle('hosts:accept-key', ['string', 'string[]'], (h, fps) => hosts.acceptHostKey(id(h), fps));
  handle('hosts:reject-key', ['string'], (h) => hosts.rejectHostKey(id(h)));
  handle('hosts:enable-linger', ['string'], (h) => hosts.enableLinger(id(h)));
  handle('hosts:take-over', ['string'], (h) => void hosts.takeOver(id(h)).catch(() => {}));
  handle('hosts:choose-runner', ['string', 'string'], (h, choice) => {
    if (choice !== 'guest' && choice !== 'own') throw new Error('Invalid choice.');
    void hosts.chooseRunner(id(h), choice).catch(() => {});
  });
  handle('hosts:switch-to-existing', ['string'], (h) => hosts.switchToExisting(id(h)));
  handle('hosts:connect', ['string'], (h) => void hosts.connect(id(h)));
  handle('hosts:disconnect', ['string'], (h) => hosts.disconnect(id(h)));
  handle('hosts:set-always', ['string', 'boolean'], (h, on) => hosts.setAlways(id(h), on));
  handle('hosts:remove', ['string', 'boolean'], (h, forget) => hosts.remove(id(h), { forget }));
  handle('hosts:set-via', ['string', 'string'], (h, via) => hosts.setVia(id(h), via));
  // Own mode on Foliation (hosts.cjs moveOwn), and the guided move to one runner (confirm, then its terminal).
  handle('hosts:move-to-foliation', ['string', 'string'], (h, via) => hosts.moveOwn(id(h), via));
  handle('hosts:leave-web-app', ['string'], (h) => hosts.leaveWebApp(id(h)));
  handle('hosts:check-idle', ['string'], (h) => hosts.checkIdle(id(h)));
  handle('hosts:web-tokens', [], () => hostWeb.status());
  handle('hosts:confirm-move-step', ['string', 'string'], (h, step) => hosts.confirmMoveStep(id(h), step));
  handle('hosts:cloud-hidden', [], () => hosts.cloudHidden());
  handle('hosts:set-cloud-hidden', ['string', 'boolean'], (runnerId, hidden) => hosts.setCloudHidden(runnerId, hidden));
  handle('hosts:open-fix', ['string', 'string', 'int', 'int'], async (h, fix, cols, rows) => {
    id(h);
    validateFix(fix);
    const command = await hosts.assistedCommand(h, fix);
    const terminalId = fixTerminals.open({ command, cols, rows, onExit: (code) => hosts.afterAssist(h, fix, code) });
    return { terminalId, command: command.display };
  });
  handle('hosts:fix-input', ['string', 'string'], (t, data) => fixTerminals.input(t, data));
  handle('hosts:fix-resize', ['string', 'int', 'int'], (t, cols, rows) => fixTerminals.resize(t, cols, rows));
  handle('hosts:fix-close', ['string'], (t) => fixTerminals.close(t));
}

/** Settings → Foliation (preload.cjs `foliation`): checked as the host calls are; answers carry no token. */
function registerFoliationHandlers() {
  const handle = (channel, types, fn) =>
    ipcMain.handle(channel, async (event, ...args) => {
      assertAppFrame(event, mainWindow, origin);
      checkArgs(args, types);
      try {
        return await fn(...args);
      } catch (e) {
        throw new Error(e?.message ? String(e.message).slice(0, 500) : 'That did not work.');
      }
    });
  handle('foliation:status', [], () => foliation.status());
  handle('foliation:sign-in', ['string?'], (address) => foliation.signIn(address ?? undefined));
  handle('foliation:open-verification', [], () => {
    // Only the page the device flow got from Foliation (its origin was checked against Foliation's).
    const uri = foliation.verificationUri();
    if (uri) void shell.openExternal(uri).catch(() => {});
  });
  handle('foliation:cancel', [], () => foliation.cancelSignIn());
  handle('foliation:choose-app', ['string'], (address) => foliation.chooseApp(address));
  handle('foliation:enable-user-tokens', [], () => foliation.enableUserTokens());
  handle('foliation:retry', [], () => void foliation.retry());
  // Sign out takes This Mac off the web app too (its token revoked first), unless unticked, and every
  // host back to SSH, connected now, with its own Always connect (hosts.cjs).
  handle('foliation:sign-out', ['boolean'], async (takeMacOff) => {
    try {
      await macWeb.signOut({ takeOff: takeMacOff });
    } finally {
      hosts.signedOut();
    }
  });
  handle('foliation:set-mac-on-web', ['boolean'], (on) => macWeb.setWant(on));
  handle('foliation:mac-retry', [], () => macWeb.retry());
  handle('foliation:take-mac-off', [], () => macWeb.takeOffNow());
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
  // A crashed page is reloaded, at most 3 times a minute; then the window says so instead.
  const crashed = crashLimiter();
  win.webContents.on('render-process-gone', (_e, details) => {
    if (win.isDestroyed()) return;
    log(`the window's page crashed (${details?.reason ?? 'unknown'})`);
    if (crashed() === 'reload') return void win.loadURL(`${origin}/`).catch(() => {});
    messageBox(electron.dialog, () => win, { type: 'error', message: "Tether's window keeps crashing.", detail: `It crashed more than 3 times in a minute (${details?.reason ?? 'unknown reason'}), so it isn't reloaded again. Close the window and open it again, or quit Tether. Logs: ${paths.logsDir}`, buttons: ['OK'] }).catch(() => {});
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

/** Shows the window, on a session when one is named (a notification's click). */
function openOn(runnerId, sessionId) {
  showWindow();
  const win = mainWindow;
  if (!sessionId || !win || win.isDestroyed()) return;
  const hash = `#/s/${encodeURIComponent(runnerId)}/${encodeURIComponent(sessionId)}`;
  const go = () => void win.webContents.executeJavaScript(`location.hash = ${JSON.stringify(hash)}`).catch(() => {});
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', go);
  else go();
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

const parentWindow = () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined);
/** A message box over the window, or on its own when the window is closed (macOS). */
const box = (options) => messageBox(electron.dialog, parentWindow, options);

async function decideQuit() {
  const answer = await quitFlow({
    listBusy: () => busyState({ client, status: () => runnerService.status() }),
    askUnknown: async (why) => {
      const res = await box({
        type: 'question',
        message: `Tether can't tell whether sessions on ${THIS_COMPUTER} are running.`,
        detail: `${why[0].toUpperCase()}${why.slice(1)}.\n\nStop its runner (sessions are stopped first if it answers; if they can't be confirmed stopped, its terminals are closed too), or keep it running in the background. Sessions on other computers keep running either way.${webNote(macWeb?.onWeb(), { stopLabel: 'Stop the runner', computer: THIS_COMPUTER_CAP })}`,
        buttons: UNKNOWN_BUTTONS,
        defaultId: 1,
        cancelId: 2,
        noLink: true,
      });
      return CHOICES[res.response] ?? 'cancel';
    },
    ask: async (busy) => {
      const res = await box({
        type: 'question',
        message: `Sessions are still running on ${THIS_COMPUTER}.`,
        detail: `${describeBusy(busy)}\n\nStop them, or keep them running in the background: reopen Tether to see how they went. Sessions on other computers keep running either way.${webNote(macWeb?.onWeb(), { stopLabel: 'Stop sessions', computer: THIS_COMPUTER_CAP })}`,
        buttons: BUTTONS,
        defaultId: 1,
        cancelId: 2,
        noLink: true,
      });
      return CHOICES[res.response] ?? 'cancel';
    },
    // A runner that just failed to list its sessions (frozen, or not connected) isn't waited on long:
    // "Stopping sessions…" would otherwise sit there for the full 40 s before the runner is stopped.
    stopAll: ({ quick } = {}) => client.rpc(RUNNER_ID, 'stopAll', {}, quick ? 8_000 : 40_000),
    progress: (on) => (on ? showProgress() : hideProgress()),
    reportNotStopped: async (list) => {
      log(`not stopped: ${list.map((s) => s.title).join(', ')}`);
      await box({
        type: 'warning',
        message: list.length === 1 ? "A session didn't stop." : `${list.length} sessions didn't stop.`,
        detail: `${list.map((s) => `• ${s.title || s.id}: ${s.why}`).join('\n')}\n\nTether stops the local runner next, and closes its terminals.`,
        buttons: ['Continue'],
      });
    },
    reportCancelled: async (list) => {
      await box({
        type: 'warning',
        message: 'Stopping was cancelled: the local runner was resumed while it stopped sessions.',
        detail: `${list.length ? `Not stopped:\n${list.map((s) => `• ${s.title || s.id}`).join('\n')}\n\n` : ''}Tether didn't quit. Quit again to choose.`,
        buttons: ['OK'],
      });
    },
    stopRunner: async () => {
      await runnerService.stop();
      log('runner stopped');
    },
    killTerminals: async () => {
      const r = await runnerService.killTerminals({ path: runnerPathVar });
      log(r.ended ? "ended the runner's own tmux server (its TUIs and shells)" : 'no runner tmux server to end');
    },
    reportTerminals: async (err) => {
      await box({ type: 'warning', message: `Terminals on ${THIS_COMPUTER} may keep running.`, detail: `Tether stopped its runner but couldn't end the runner's terminals (${err.message}). Programs started in them may still be running.`, buttons: ['Quit'] });
    },
    askStopFailed: async (err) => {
      const res = await box({
        type: 'warning',
        message: "Tether couldn't stop the local runner.",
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
  // A Foliation refresh in flight is saved before quitting (the crash path covers the rest).
  await foliation?.settle(5000);
  foliation?.stop();
  macWeb?.stop();
  fixTerminals?.closeAll();
  hosts?.shutdown();
  client?.close();
  await server?.stop().catch(() => {});
  server = undefined;
}

function showProgress() {
  if (progressWindow && !progressWindow.isDestroyed()) return;
  mainWindow?.setProgressBar?.(2);
  progressWindow = new BrowserWindow({
    parent: parentWindow(),
    modal: !!parentWindow(),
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
