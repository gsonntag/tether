// The bundled runtime: a pinned Bun, server/, runner/, shared/ and web/dist, with node_modules
// installed for the target (scripts/build-runtime.mjs). The packaged app carries it in
// Resources/tether-runtime; `runtime.json` there names it:
//   {"id": "<app version>-<content hash>", "version", "bun", "target"}
//
// The local server runs from the bundle (it lives and dies with the app). This Mac's runner runs
// from a copy in the app's data folder (runtime/<id>/), so the launchd agent never points inside an
// app that macOS translocated, or that an update replaced while the runner kept running.

const { execFileSync } = require('node:child_process');
const { cpSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { privateDir } = require('./secrets.cjs');

const COMPLETE = '.complete';
/** What This Mac's runner needs from the runtime. */
const RUNNER_PARTS = ['bun', 'runner', 'shared'];

function readRuntime(root) {
  const meta = JSON.parse(readFileSync(join(root, 'runtime.json'), 'utf8'));
  const ok = (v) => typeof v === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(v);
  if (!ok(meta.id)) throw new Error(`${root}/runtime.json has no usable id`);
  const rt = layout(root, meta.id, join(root, 'bun', 'bun'));
  // What This Mac's runner runs (Bun, runner/, shared/): its own id, so an update that changes only
  // the server or the web app doesn't restart the runner.
  rt.runnerId = ok(meta.runnerId) ? meta.runnerId : meta.id;
  rt.meta = meta;
  return rt;
}

function layout(root, id, bun) {
  return { root, id, bun, server: join(root, 'server'), runner: join(root, 'runner'), web: join(root, 'web', 'dist'), serverHost: join(root, 'server-host.ts'), ptyHost: join(root, 'pty-host.ts') };
}

/**
 * Where the runtime is: TETHER_DESKTOP_RUNTIME, else the app's Resources (packaged), else a built
 * runtime beside the source (desktop/build/runtime-<platform>-<arch>), else the repository itself
 * with the `bun` on PATH (development: `id` "dev", nothing copied).
 */
function findRuntime({ isPackaged, resourcesPath, desktopDir, env = process.env, platform = process.platform, arch = process.arch }) {
  if (env.TETHER_DESKTOP_RUNTIME) return readRuntime(env.TETHER_DESKTOP_RUNTIME);
  if (isPackaged) return readRuntime(join(resourcesPath, 'tether-runtime'));
  const built = join(desktopDir, 'build', `runtime-${platform}-${arch}`);
  if (existsSync(join(built, 'runtime.json'))) return readRuntime(built);
  const repo = join(desktopDir, '..');
  const rt = layout(repo, 'dev', env.TETHER_DESKTOP_BUN || which('bun', env.PATH) || 'bun');
  rt.serverHost = join(desktopDir, 'runtime', 'server-host.ts');
  rt.ptyHost = join(desktopDir, 'runtime', 'pty-host.ts');
  rt.dev = true;
  rt.runnerId = 'dev';
  return rt;
}

/**
 * This Mac's runner's copy of the runtime: runtimesDir/<id>/, made once (copied to a temporary
 * folder, then renamed into place, so a half copy is never used). Development runtimes aren't
 * copied. Older copies are removed, except the newest few and `keep` (the one a running runner uses:
 * its Bun path may be written in harness settings it made).
 */
function installRunnerRuntime(runtime, runtimesDir, { platform = process.platform, keep = [] } = {}) {
  if (runtime.dev) return runtime;
  privateDir(runtimesDir);
  const dest = join(runtimesDir, runtime.runnerId);
  if (!existsSync(join(dest, COMPLETE))) {
    const tmp = `${dest}.tmp-${process.pid}`;
    rmSync(tmp, { recursive: true, force: true });
    privateDir(tmp);
    for (const part of RUNNER_PARTS) cpSync(join(runtime.root, part), join(tmp, part), { recursive: true, verbatimSymlinks: true });
    // An app downloaded from the internet is quarantined, and so is what is copied out of it:
    // launchd would refuse to start a quarantined, unsigned Bun.
    if (platform === 'darwin') {
      try {
        execFileSync('xattr', ['-dr', 'com.apple.quarantine', tmp], { stdio: 'ignore' });
      } catch {}
    }
    // The copy's id is the runner's: the service compares it to decide on a restart.
    writeFileSync(join(tmp, 'runtime.json'), `${JSON.stringify({ ...runtime.meta, id: runtime.runnerId, runnerId: runtime.runnerId, app: runtime.id }, null, 2)}\n`);
    writeFileSync(join(tmp, COMPLETE), `${new Date().toISOString()}\n`);
    rmSync(dest, { recursive: true, force: true });
    renameSync(tmp, dest);
  }
  prune(runtimesDir, [runtime.runnerId, ...keep]);
  return readRuntime(dest);
}

function prune(dir, keep, newest = 2) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return;
  }
  const dated = entries.map((e) => ({ name: e.name, at: mtime(join(dir, e.name)) })).sort((a, b) => b.at - a.at);
  const kept = new Set([...keep.filter(Boolean), ...dated.filter((d) => !d.name.includes('.tmp-')).slice(0, newest).map((d) => d.name)]);
  for (const d of dated) if (!kept.has(d.name)) rmSync(join(dir, d.name), { recursive: true, force: true });
}

/** A command's absolute path on PATH, or undefined. */
function which(cmd, pathVar = '') {
  for (const dir of pathVar.split(':')) {
    if (!dir.startsWith('/')) continue;
    const p = join(dir, cmd);
    try {
      if (statSync(p).isFile()) return p;
    } catch {}
  }
  return undefined;
}

function mtime(p) {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

module.exports = { which, findRuntime, readRuntime, installRunnerRuntime, RUNNER_PARTS };
