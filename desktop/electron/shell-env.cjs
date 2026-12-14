// The login shell's PATH, for This Mac's runner. launchd starts agents with a minimal PATH
// (/usr/bin:/bin:/usr/sbin:/sbin), and an app opened from the Finder has the same, so `claude`,
// `codex`, `agy`, `opencode`, `tmux` and `git` from Homebrew, npm or ~/.local would not be found.
// As Railyard's relay/shell-env.cjs does (and VS Code): run the user's shell once as an interactive
// login shell, `$SHELL -ilc <script>`, stdin from /dev/null, with a timeout, and read an `env -0`
// dump between two random markers, so nothing the shell's startup files print can fake it.
// Nothing here is logged: the caller learns PATH, and why it fell back when it did.

const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { accessSync, constants, statSync } = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');

const MARKER_NAME = 'TETHER_ENV_MARKER';
const SCRIPT = `printf "%s{" "$${MARKER_NAME}"; env -u ${MARKER_NAME} -0; printf "}%s" "$${MARKER_NAME}"`;
const MAX_OUTPUT = 4 * 1024 * 1024;

const executable = (p) => {
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/** $SHELL, else the user database's shell; null when neither is an executable absolute path. */
function userShell(env = process.env) {
  let db = null;
  try {
    db = os.userInfo().shell;
  } catch {}
  for (const c of [env.SHELL, db]) if (typeof c === 'string' && c.startsWith('/') && executable(c)) return c;
  return null;
}

/** The variables between the markers, or null. */
function parseDump(buf, marker) {
  const open = Buffer.from(`${marker}{`);
  const close = Buffer.from(`}${marker}`);
  const start = buf.indexOf(open);
  const end = buf.lastIndexOf(close);
  if (start < 0 || end < start + open.length) return null;
  const env = {};
  for (const entry of buf.subarray(start + open.length, end).toString('utf8').split('\0')) {
    const eq = entry.indexOf('=');
    if (eq < 1) continue;
    const name = entry.slice(0, eq);
    if (/^[A-Za-z_][A-Za-z0-9_]{0,255}$/.test(name)) env[name] = entry.slice(eq + 1);
  }
  return env;
}

/**
 * Runs the login shell once: { status: 'ok', env } or { status: 'fallback', reason }. Never throws.
 * The shell's whole process group is killed when it's done or times out.
 */
function resolveShellEnv({ env = process.env, home = os.homedir(), shell = userShell(env), timeoutMs = 10_000 } = {}) {
  if (!shell) return Promise.resolve({ status: 'fallback', reason: 'no_shell' });
  const marker = `__TETHER_ENV_${randomBytes(16).toString('hex')}__`;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(shell, ['-ilc', SCRIPT], { cwd: home, env: { ...env, [MARKER_NAME]: marker }, stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    } catch {
      resolve({ status: 'fallback', reason: 'spawn' });
      return;
    }
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
      child.stdout?.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ status: 'fallback', reason: 'timeout' }), timeoutMs);
    child.on('error', () => finish({ status: 'fallback', reason: 'spawn' }));
    child.stdout.on('data', (c) => {
      size += c.length;
      if (size > MAX_OUTPUT) return finish({ status: 'fallback', reason: 'too_large' });
      chunks.push(c);
    });
    child.on('close', () => {
      const parsed = parseDump(Buffer.concat(chunks), marker);
      finish(parsed && Object.keys(parsed).length ? { status: 'ok', env: parsed } : { status: 'fallback', reason: 'no_markers' });
    });
  });
}

/**
 * The runner's PATH: the login shell's when it could be read, else common install places (as
 * deploy/tether-runner.service does on Linux: ~/.bun/bin, ~/.local/bin, ~/.npm-global/bin, then
 * Homebrew and the system). The bundled Bun's folder goes last: the runner itself runs it by full
 * path, so it never shadows a `bun` the user has.
 */
function runnerPath({ shellEnv, home, bunDir, platform = process.platform }) {
  const fallback = [join(home, '.bun', 'bin'), join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'), ...(platform === 'darwin' ? ['/opt/homebrew/bin', '/opt/homebrew/sbin'] : []), '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  const fromShell = shellEnv && shellEnv.status === 'ok' && typeof shellEnv.env.PATH === 'string' ? shellEnv.env.PATH.split(':') : [];
  const parts = fromShell.length ? fromShell : fallback;
  // Absolute folders only, each once; never an empty entry (which would mean the current folder).
  const seen = new Set();
  const out = [];
  for (const p of [...parts, ...(bunDir ? [bunDir] : [])]) {
    if (!p || !p.startsWith('/') || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out.join(':');
}

module.exports = { resolveShellEnv, runnerPath, parseDump, userShell };
