// This Mac's runner (docs/notes/desktop-plan.md, PR 3): a Tether runner that connects to the app's
// local server and is meant to outlive the app, so "Keep running in background" keeps work going.
//
// How it runs:
//   launchd   macOS: a per-user agent, ~/Library/LaunchAgents/<label>.plist
//   systemd   Linux with a user manager: a user unit named tether-desktop-runner-<hash>.service
//   detached  anywhere: a process in a session of its own, its pid kept in service.json (tests,
//             Linux without systemd)
//
// The separation rule: it has its own TETHER_CONFIG_DIR and TETHER_DATA_DIR, its own tmux socket
// (TETHER_TMUX_SOCKET, never "tether") in a private TMUX_TMPDIR, its own service name (never the
// cloud runner's `tether-runner`), and a fixed runner id matching its token's name (runner-local).
//
// It always serves extra upstreams from its own config folder (TETHER_UPSTREAMS_DIR=1, i.e.
// ~/.tether-desktop/config/upstreams.d), empty unless This Mac is on the web app (mac-web.cjs). A
// runner started before that setting gets it at its next restart (an app update restarts it).

const { execFile, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { closeSync, existsSync, lstatSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { promisify } = require('node:util');
const { RUNNER_ID, RUNNER_NAME, TMUX_SOCKET } = require('./paths.cjs');
const { privateDir, readJson, writePrivateJson } = require('./secrets.cjs');
const { alive, commandOf, openLog, waitGone } = require('./local-server.cjs');

const execFileP = promisify(execFile);
/** The launchd label (and the app's bundle id, forge.config.cjs, plus ".runner"). */
const BUNDLE_ID = 'dev.tether.desktop';
const DEFAULT_LABEL = `${BUNDLE_ID}.runner`;
/** Names a desktop runner's service may never have: the cloud runner's. */
const FORBIDDEN_NAMES = new Set(['tether-runner', 'tether-runner.service']);
/** Variables a test (or a later safe mode) passes on to the runner: the fake harness and its knobs. */
const PASS_THROUGH = /^(TETHER_FAKE_[A-Z0-9_]+|TETHER_TEST_[A-Z0-9_]+|TETHER_SAFE_[A-Z0-9_]+)$/;

/** The runner's entry point in a runtime. */
const entryOf = (runtime) => join(runtime.runner, 'src', 'index.ts');

/**
 * The runner's whole environment (nothing else from the app's): who the user is, PATH from the
 * login shell, and every separation setting. Test-only knobs (TETHER_FAKE_*) pass through.
 */
function runnerEnv({ paths, path, env = process.env, home, user, shell, lang }) {
  const out = {
    HOME: home,
    ...(user ? { USER: user, LOGNAME: user } : {}),
    ...(shell ? { SHELL: shell } : {}),
    LANG: lang || env.LANG || 'en_US.UTF-8',
    PATH: path,
    TETHER_DESKTOP_RUNNER: '1',
    TETHER_URL_FILE: paths.urlFile,
    TETHER_RUNNER_ID: RUNNER_ID,
    TETHER_CONFIG_DIR: paths.runnerConfigDir,
    TETHER_DATA_DIR: paths.runnerDataDir,
    TETHER_TMUX_SOCKET: TMUX_SOCKET,
    TMUX_TMPDIR: paths.runnerTmuxDir,
    // Its own upstreams.d (TETHER_CONFIG_DIR/upstreams.d): This Mac on the web app (mac-web.cjs).
    TETHER_UPSTREAMS_DIR: '1',
    // runner.json's "Local" is the app's name for it, not one typed: the web app shows the Mac's own.
    TETHER_DEFAULT_NAME: RUNNER_NAME,
  };
  for (const [k, v] of Object.entries(env)) if (PASS_THROUGH.test(k) && typeof v === 'string') out[k] = v;
  return out;
}

/** The runner's folders, private, and its runner.json with its fixed id and name on first use. */
/** Names the app gave this runner before; one of these (never a name the person chose) becomes today's. */
const OLD_DEFAULT_NAMES = ['This Mac', 'This computer'];

function prepareRunnerHome(paths, name) {
  for (const d of [paths.runnerHome, paths.runnerConfigDir, paths.runnerDataDir, paths.runnerTmuxDir, paths.runnerLogsDir]) privateDir(d);
  const cfg = join(paths.runnerConfigDir, 'runner.json');
  if (!existsSync(cfg)) return writePrivateJson(cfg, { runnerId: RUNNER_ID, name });
  try {
    const now = JSON.parse(readFileSync(cfg, 'utf8'));
    if (OLD_DEFAULT_NAMES.includes(now?.name) && now.name !== name) writePrivateJson(cfg, { ...now, name });
  } catch {}
}

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The launchd agent's plist. No secret goes in it (the token is in the URL file, mode 600). */
function launchdPlist({ label, runtime, env, log }) {
  const vars = Object.entries(env)
    .map(([k, v]) => `\t\t<key>${xml(k)}</key>\n\t\t<string>${xml(v)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${xml(label)}</string>
\t<key>AssociatedBundleIdentifiers</key>
\t<array>
\t\t<string>${xml(BUNDLE_ID)}</string>
\t</array>
\t<key>ProgramArguments</key>
\t<array>
\t\t<string>${xml(runtime.bun)}</string>
\t\t<string>${xml(entryOf(runtime))}</string>
\t</array>
\t<key>WorkingDirectory</key>
\t<string>${xml(runtime.runner)}</string>
\t<key>EnvironmentVariables</key>
\t<dict>
${vars}
\t</dict>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<dict>
\t\t<key>SuccessfulExit</key>
\t\t<false/>
\t</dict>
\t<key>ThrottleInterval</key>
\t<integer>5</integer>
\t<key>ExitTimeOut</key>
\t<integer>20</integer>
\t<key>StandardOutPath</key>
\t<string>${xml(log)}</string>
\t<key>StandardErrorPath</key>
\t<string>${xml(log)}</string>
</dict>
</plist>
`;
}

/** A value for systemd's Environment= and ExecStart=: quoted, with its specifiers and variables escaped. */
const sdQuote = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
/** ExecStart= also expands $VAR, so `$` is doubled there (Environment= gives it no meaning). */
const sdExecQuote = (s) => sdQuote(String(s).replace(/\$/g, '$$$$'));

/** A path setting (WorkingDirectory=, append:): taken as the rest of the line, unquoted; only specifiers escaped. */
const sdPath = (p) => String(p).replace(/%/g, '%%');

function systemdUnit({ runtime, env, log }) {
  return `# Tether desktop app: This computer's runner. Written by the app; removed by "Stop sessions and quit".
[Unit]
Description=Tether desktop runner (This computer)

[Service]
Type=simple
WorkingDirectory=${sdPath(runtime.runner)}
${Object.entries(env)
  .map(([k, v]) => `Environment=${sdQuote(`${k}=${v}`)}`)
  .join('\n')}
ExecStart=${sdExecQuote(runtime.bun)} ${sdExecQuote(entryOf(runtime))}
Restart=on-failure
RestartSec=3
KillMode=mixed
TimeoutStopSec=20
StandardOutput=append:${sdPath(log)}
StandardError=append:${sdPath(log)}
`;
}

/** The systemd unit's name: unique per runner folder, so two installs (or a test) never share one. */
function unitNameFor(runnerHome) {
  return `tether-desktop-runner-${createHash('sha256').update(runnerHome).digest('hex').slice(0, 10)}.service`;
}

function checkName(name) {
  if (FORBIDDEN_NAMES.has(name) || !/^(tether-desktop-|dev\.tether\.desktop)/.test(name)) throw new Error(`refusing the service name ${name}: a desktop runner's must start with tether-desktop- or ${BUNDLE_ID}`);
  return name;
}

class RunnerService {
  /**
   * @param {{ paths: any, mode?: 'launchd'|'systemd'|'detached', platform?: string, home: string, uid?: number,
   *   env?: object, exec?: (cmd: string, args: string[]) => Promise<{ stdout: string }>, log?: (l: string) => void }} o
   */
  constructor(o) {
    this.paths = o.paths;
    this.platform = o.platform ?? process.platform;
    this.home = o.home;
    this.uid = o.uid ?? process.getuid?.() ?? 0;
    const env = o.env ?? process.env;
    this.mode = o.mode ?? RunnerService.defaultMode(this.platform, env);
    this.label = checkName(env.TETHER_DESKTOP_LAUNCHD_LABEL || DEFAULT_LABEL);
    this.unit = checkName(env.TETHER_DESKTOP_SYSTEMD_UNIT || unitNameFor(this.paths.runnerHome));
    this.exec = o.exec ?? ((cmd, args, opts = {}) => execFileP(cmd, args, { encoding: 'utf8', timeout: 30_000, ...opts }));
    this.log = o.log ?? (() => {});
  }

  /** launchd on macOS; on Linux a detached process unless TETHER_DESKTOP_RUNNER_MODE=systemd (dev, tests). */
  static defaultMode(platform, env = process.env) {
    const asked = env.TETHER_DESKTOP_RUNNER_MODE;
    if (asked === 'launchd' || asked === 'systemd' || asked === 'detached') return asked;
    return platform === 'darwin' ? 'launchd' : 'detached';
  }

  get plistPath() {
    return join(this.home, 'Library', 'LaunchAgents', `${this.label}.plist`);
  }

  get unitPath() {
    // Where the user's systemd manager looks (its own XDG_CONFIG_HOME is ~/.config unless set at login).
    return join(this.home, '.config', 'systemd', 'user', this.unit);
  }

  /** What the app last started: { mode, runtimeId, pid?, upstreams? }. */
  saved() {
    return readJson(this.paths.serviceFile) ?? {};
  }

  /** Whether the runner the app last started serves extra upstreams (it was started with TETHER_UPSTREAMS_DIR). */
  servesUpstreams() {
    return this.saved().upstreams === true;
  }

  /**
   * { running, pid?, runtimeId?, loaded? }, plus `unknown` (why) when the service manager couldn't
   * be asked: then `running: false` is not to be trusted (the quit dialog asks instead).
   */
  async status() {
    const saved = this.saved();
    const runtimeId = saved.mode === this.mode ? saved.runtimeId : undefined;
    if (this.mode === 'detached') {
      const pid = saved.pid;
      const ok = Number.isInteger(pid) && alive(pid) && (commandOf(pid) ?? '').includes(saved.entry ?? '\0');
      return ok ? { running: true, pid, runtimeId } : { running: false };
    }
    if (this.mode === 'launchd') {
      let stdout;
      try {
        ({ stdout } = await this.exec('launchctl', ['print', `gui/${this.uid}/${this.label}`]));
      } catch (e) {
        // "Could not find service" (exit 113): not loaded. Anything else: launchd couldn't be asked.
        if (notLoaded(e)) return { running: false };
        return { running: false, unknown: `launchctl print failed: ${errText(e)}` };
      }
      const pid = Number(/^\s*pid = (\d+)/m.exec(stdout)?.[1]);
      const running = /^\s*state = running/m.test(stdout) || pid > 0;
      return { running, ...(pid > 0 ? { pid } : {}), runtimeId, loaded: true };
    }
    let stdout;
    try {
      ({ stdout } = await this.exec('systemctl', ['--user', 'show', '-p', 'ActiveState', '-p', 'MainPID', this.unit]));
    } catch (e) {
      return { running: false, unknown: `systemctl show failed: ${errText(e)}` };
    }
    const state = /^ActiveState=(\S+)$/m.exec(stdout)?.[1];
    if (!state) return { running: false, unknown: 'systemctl show said nothing about the unit' };
    const pid = Number(/^MainPID=(\d+)$/m.exec(stdout)?.[1]);
    if (state === 'active' || state === 'activating' || state === 'reloading' || state === 'deactivating') return { running: true, ...(pid > 0 ? { pid } : {}), runtimeId, state };
    return { running: false, state };
  }

  /**
   * Starts it on `runtime` unless it already runs there. One running on another runtime (the app
   * was updated) is restarted onto this one. Returns what it did: "running", "started", "restarted".
   */
  async ensure(runtime, env) {
    const st = await this.status();
    if (st.running && st.runtimeId === runtime.id) return 'running';
    if (st.running || st.loaded) await this.stopProcess();
    await this.startProcess(runtime, env);
    return st.running ? 'restarted' : 'started';
  }

  async startProcess(runtime, env) {
    privateDir(this.paths.runnerLogsDir);
    const log = this.paths.runnerLog;
    // launchd and systemd append to the log for as long as the runner runs: it is turned over at
    // each start (the previous one kept as runner.log.1), as the detached mode's openLog does.
    rotateLog(log);
    if (this.mode === 'detached') {
      const fd = openLog(log);
      const child = spawn(runtime.bun, [entryOf(runtime)], { cwd: runtime.runner, env, detached: true, stdio: ['ignore', fd, fd] });
      closeSync(fd);
      child.once('error', (e) => this.log(`the runner didn't start: ${e.message}`));
      child.unref();
      writePrivateJson(this.paths.serviceFile, { mode: 'detached', runtimeId: runtime.id, pid: child.pid, entry: entryOf(runtime), ...upstreamsOf(env) });
      return;
    }
    if (this.mode === 'launchd') {
      mkdirSync(join(this.home, 'Library', 'LaunchAgents'), { recursive: true });
      writeFileSync(this.plistPath, launchdPlist({ label: this.label, runtime, env, log }), { mode: 0o644 });
      await this.exec('launchctl', ['bootout', `gui/${this.uid}/${this.label}`]).catch(() => {});
      await this.exec('launchctl', ['bootstrap', `gui/${this.uid}`, this.plistPath]);
      writePrivateJson(this.paths.serviceFile, { mode: 'launchd', runtimeId: runtime.id, label: this.label, ...upstreamsOf(env) });
      return;
    }
    mkdirSync(join(this.unitPath, '..'), { recursive: true });
    writeFileSync(this.unitPath, systemdUnit({ runtime, env, log }), { mode: 0o600 });
    await this.exec('systemctl', ['--user', 'daemon-reload']);
    await this.exec('systemctl', ['--user', 'restart', this.unit]);
    writePrivateJson(this.paths.serviceFile, { mode: 'systemd', runtimeId: runtime.id, unit: this.unit, ...upstreamsOf(env) });
  }

  /**
   * Ends the runner process (its tmux server and the work it holds there survive), and checks it
   * ended: throws, saying why, when the service manager refused or the runner is still there.
   */
  async stopProcess({ timeoutMs = 25_000 } = {}) {
    if (this.mode === 'detached') {
      const saved = this.saved();
      const pid = saved.pid;
      if (!Number.isInteger(pid) || !alive(pid) || !(commandOf(pid) ?? '').includes(saved.entry ?? '\0')) return;
      try {
        process.kill(pid, 'SIGTERM');
      } catch {}
      if (!(await waitGone(pid, Math.min(timeoutMs, 20_000)))) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
        if (!(await waitGone(pid, 2000))) throw new Error(`the runner (pid ${pid}) is still running`);
      }
      return;
    }
    const before = await this.status();
    if (before.unknown) throw new Error(before.unknown);
    if (this.mode === 'launchd') {
      if (!before.loaded) return;
      try {
        await this.exec('launchctl', ['bootout', `gui/${this.uid}/${this.label}`]);
      } catch (e) {
        // Already gone between the two calls is fine; any other refusal is checked below.
        if (!notLoaded(e)) this.log(`launchctl bootout: ${errText(e)}`);
      }
    } else {
      if (!before.running) return;
      try {
        await this.exec('systemctl', ['--user', 'stop', this.unit]);
      } catch (e) {
        this.log(`systemctl stop: ${errText(e)}`);
      }
    }
    // Stopped means: the service manager has it inactive (launchd: not loaded) and its process is gone.
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const st = await this.status();
      const inactive = !st.unknown && !st.running && !st.loaded;
      const gone = !before.pid || !alive(before.pid);
      if (inactive && gone) return;
      if (Date.now() >= deadline) {
        const what = this.mode === 'launchd' ? `the launchd agent ${this.label}` : `the systemd unit ${this.unit}`;
        throw new Error(st.unknown ? `${what} couldn't be checked (${st.unknown})` : !inactive ? `${what} is still ${this.mode === 'launchd' ? 'loaded' : 'active'}` : `its process (pid ${before.pid}) is still running`);
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  /**
   * Ends the desktop runner's own tmux server (its TUIs and shells), after the runner is stopped
   * without stopAll's confirmation. Only its socket (tether-desktop) in its private TMUX_TMPDIR:
   * never the cloud runner's "tether" socket or the shared /tmp. `path`: where tmux is (the
   * runner's PATH). Resolves { ended } or { ended: false, none: true } when no server was running;
   * throws when one may still be running.
   */
  async killTerminals({ path } = {}) {
    const socket = desktopTmuxSocket();
    const dir = this.paths.runnerTmuxDir;
    if (!dir || !dir.startsWith(this.paths.runnerHome)) throw new Error(`refusing TMUX_TMPDIR ${dir}: not the desktop runner's own`);
    const env = { HOME: this.home, PATH: path || process.env.PATH || '/usr/bin:/bin', TMUX_TMPDIR: dir };
    // Where tmux keeps that socket: $TMUX_TMPDIR/tmux-<uid>/<name>.
    const socketPath = join(dir, `tmux-${this.uid}`, socket);
    /** true: it is there (or can't be looked at); false: it positively isn't. */
    const socketThere = () => {
      try {
        lstatSync(socketPath);
        return true;
      } catch (e) {
        return e?.code !== 'ENOENT';
      }
    };
    try {
      await this.exec('tmux', ['-L', socket, 'kill-server'], { env });
      return { ended: true };
    } catch (e) {
      // "Nothing to end" only when that is certain: tmux says no server runs on the socket, or the
      // socket file isn't there. Anything else (tmux not found on this PATH while the socket is
      // there, permission or connection errors) may leave terminals running: a failure, said.
      if (e?.code === 'ENOENT') {
        if (!socketThere()) return { ended: false, none: true };
        throw new Error(`tmux wasn't found on the runner's PATH, and its tmux socket ${socketPath} is there`);
      }
      const text = `${e?.stderr ?? ''} ${e?.message ?? ''}`;
      if (/no server running on /i.test(text)) return { ended: false, none: true };
      if (/error connecting to .*\(No such file or directory\)/i.test(text) && !socketThere()) return { ended: false, none: true };
      throw new Error(`tmux kill-server failed: ${errText(e)}`);
    }
  }

  /**
   * "Stop sessions and quit": the runner ends and isn't started again, not even at the next login
   * (the plist or unit is removed; the app writes it again when it next opens). Throws, keeping the
   * plist or unit and the record, when it couldn't be stopped.
   */
  async stop(o) {
    await this.stopProcess(o);
    if (this.mode === 'launchd') rmSync(this.plistPath, { force: true });
    if (this.mode === 'systemd') {
      rmSync(this.unitPath, { force: true });
      await this.exec('systemctl', ['--user', 'daemon-reload']).catch((e) => this.log(`systemctl daemon-reload: ${errText(e)}`));
    }
    rmSync(this.paths.serviceFile, { force: true });
  }
}

/** service.json's note that the runner serves extra upstreams (the page says when it doesn't yet). */
const upstreamsOf = (env) => (env?.TETHER_UPSTREAMS_DIR && env.TETHER_UPSTREAMS_DIR !== '0' ? { upstreams: true } : {});

/** The log moved to <log>.1 once it passes `max` bytes. */
function rotateLog(path, max = 10 * 1024 * 1024) {
  try {
    if (statSync(path).size > max) renameSync(path, `${path}.1`);
  } catch {}
}

/** The desktop runner's own tmux socket name, checked: never the cloud runner's "tether". */
function desktopTmuxSocket(name = TMUX_SOCKET) {
  if (name === 'tether' || !/^tether-desktop[A-Za-z0-9_-]*$/.test(name)) throw new Error(`refusing tmux socket ${JSON.stringify(name)}: only the desktop runner's own (tether-desktop…) may be ended`);
  return name;
}

/**
 * Starts This Mac's runner without ever stopping the app: { ok: true, did } or { ok: false,
 * message } with what to tell the person (on macOS, a background item turned off in System
 * Settings makes `launchctl bootstrap` fail every time).
 */
async function ensureRunner(svc, runtime, env, log = () => {}) {
  try {
    return { ok: true, did: await svc.ensure(runtime, env) };
  } catch (e) {
    const reason = errText(e);
    log(`the runner didn't start (${svc.mode}): ${reason}`);
    const hint = svc.mode === 'launchd' ? ' Check System Settings › General › Login Items: Tether must be allowed in the background.' : '';
    return { ok: false, reason, message: `${svc.platform === 'darwin' ? 'This Mac' : 'This computer'}'s runner couldn't start: ${reason}.${hint}` };
  }
}

/** launchctl's "not loaded": exit 113 / "Could not find service" (print), 3 / "No such process" (bootout). */
const notLoaded = (e) => e?.code === 113 || /Could not find service|No such process|not find/i.test(`${e?.stderr ?? ''} ${e?.message ?? ''}`);
const errText = (e) => String(e?.stderr || e?.message || e).trim().split('\n')[0];

module.exports = { RunnerService, ensureRunner, runnerEnv, prepareRunnerHome, launchdPlist, systemdUnit, unitNameFor, checkName, sdQuote, sdExecQuote, desktopTmuxSocket, rotateLog, BUNDLE_ID, DEFAULT_LABEL };
