// The local server: the bundled Bun running server/ in local mode (TETHER_LOCAL=1, server/src/local.ts)
// on 127.0.0.1:<port>, through runtime/server-host.ts so it ends when the app does.

const { execFileSync, spawn } = require('node:child_process');
const { closeSync, openSync, readFileSync, renameSync, rmSync, statSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { privateDir, readJson, writePrivateJson } = require('./secrets.cjs');

const HOST_SCRIPT = 'server-host.ts';

/** A log file opened for appending (mode 600), the previous one kept as .1 once it passes `max` bytes. */
function openLog(path, max = 5 * 1024 * 1024) {
  privateDir(dirname(path));
  try {
    if (statSync(path).size > max) renameSync(path, `${path}.1`);
  } catch {}
  return openSync(path, 'a', 0o600);
}

/** The command line of a process, or undefined when it's gone (ps works on macOS and Linux). */
function commandOf(pid) {
  try {
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

async function waitGone(pid, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !alive(pid);
}

/**
 * A server an earlier run of the app left (it crashed, and the server hasn't noticed yet): ended,
 * when the pid file names a live process that is ours (its command runs server-host.ts). Returns
 * whether one was ended.
 */
async function endStaleServer(pidFile) {
  const saved = readJson(pidFile);
  if (!saved || !Number.isInteger(saved.pid)) return false;
  const cmd = commandOf(saved.pid);
  rmSync(pidFile, { force: true });
  if (!cmd || !cmd.includes(HOST_SCRIPT)) return false;
  try {
    process.kill(saved.pid, 'SIGTERM');
  } catch {
    return false;
  }
  if (!(await waitGone(saved.pid, 3000))) {
    try {
      process.kill(saved.pid, 'SIGKILL');
    } catch {}
  }
  return true;
}

/**
 * The server's environment: only what it needs (never a FOLIATION_ISSUER from the app's environment).
 * `cloudFile`: TETHER_LOCAL_CLOUD, the Foliation sign-in's web app token (foliation.cjs writes it; the
 * server's cloud bridge is on only while it holds a valid one).
 */
function serverEnv({ env = process.env, port, key, tokensFile, webDir, socket, cloudFile }) {
  const out = {};
  for (const k of ['HOME', 'USER', 'LOGNAME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL']) if (env[k]) out[k] = env[k];
  // The owner's name the window shows (server/src/local.ts localOwner): Bun reads it from USER.
  if (!out.USER) {
    try {
      out.USER = require('node:os').userInfo().username;
    } catch {}
  }
  // TETHER_LOCAL_SOCKET: the Unix socket SSH hosts' runners reach through `ssh -R` (runners only).
  return { ...out, TETHER_LOCAL: '1', PORT: String(port), TETHER_LOCAL_KEY: key, TETHER_LOCAL_TOKENS: tokensFile, TETHER_WEB_DIR: webDir, ...(socket ? { TETHER_LOCAL_SOCKET: socket } : {}), ...(cloudFile ? { TETHER_LOCAL_CLOUD: cloudFile } : {}) };
}

class LocalServer {
  /**
   * @param {{ runtime: any, port: number, key: string, tokensFile: string, logFile: string, pidFile: string, socket?: string, cloudFile?: string, env?: object, healthTimeoutMs?: number }} o
   */
  constructor(o) {
    this.o = o;
    this.child = undefined;
    this.exited = undefined;
  }

  get url() {
    return `http://127.0.0.1:${this.o.port}`;
  }

  /** Starts it and waits until /api/health answers. Throws, with the end of its log, when it doesn't. */
  async start() {
    const { runtime, port, logFile, pidFile } = this.o;
    const fd = openLog(logFile);
    const child = spawn(runtime.bun, [runtime.serverHost, join(runtime.server, 'src', 'index.ts')], {
      cwd: runtime.server,
      env: serverEnv({ env: this.o.env, port, key: this.o.key, tokensFile: this.o.tokensFile, webDir: runtime.web, socket: this.o.socket, cloudFile: this.o.cloudFile }),
      stdio: ['pipe', fd, fd],
    });
    closeSync(fd);
    this.child = child;
    this.exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    child.once('error', () => {});
    child.stdin.on('error', () => {});
    if (child.pid) writePrivateJson(pidFile, { pid: child.pid, port });
    const deadline = Date.now() + (this.o.healthTimeoutMs ?? 20_000);
    let gone = false;
    this.exited.then(() => (gone = true));
    while (Date.now() < deadline && !gone) {
      try {
        const res = await fetch(`${this.url}/api/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) return;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    await this.stop();
    throw new Error(`The local server didn't start${gone ? '' : ' in time'}.\n${tail(logFile)}`);
  }

  /** Ends it: its stdin closes (server-host.ts leaves), then SIGTERM, then SIGKILL. */
  async stop() {
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    try {
      child.stdin.end();
    } catch {}
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {}
      const done = await Promise.race([this.exited.then(() => true), new Promise((r) => setTimeout(() => r(false), 3000))]);
      if (!done) {
        try {
          child.kill('SIGKILL');
        } catch {}
        await this.exited;
      }
    }
    rmSync(this.o.pidFile, { force: true });
  }

  running() {
    return !!this.child && this.child.exitCode === null && this.child.signalCode === null;
  }
}

function tail(file, lines = 20) {
  try {
    return readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}

module.exports = { LocalServer, endStaleServer, serverEnv, commandOf, alive, waitGone, openLog, tail, HOST_SCRIPT };
