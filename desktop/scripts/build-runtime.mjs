// Builds the runtime the desktop app bundles, for one target:
//   node scripts/build-runtime.mjs [--platform=darwin|linux] [--arch=arm64|x64]
// into desktop/build/runtime-<platform>-<arch>/ (see electron/runtime.cjs for the layout):
//   bun/bun          the pinned Bun (scripts/bun-release.json), its download checked by SHA-256
//   server/, runner/ sources and package files, with node_modules for the target:
//                    `bun install --production --frozen-lockfile --os=<os> --cpu=<cpu>`
//   shared/          the shared sources
//   web/dist/        the web build (run `bun run build` in web/ first; scripts/package.mjs does)
//   server-host.ts   desktop/runtime/server-host.ts
//   pty-host.ts      desktop/runtime/pty-host.ts (assisted fixes' terminals, electron/fix-terminal.cjs)
//   runtime.json     { id, version, bun, target }
// Tests, fixtures and dev-only scripts are left out.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const repo = join(desktop, '..');

export function parseTarget(argv = process.argv.slice(2)) {
  const arg = (name, def) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? def;
  const platform = arg('platform', process.platform);
  const arch = arg('arch', process.arch);
  if (!['darwin', 'linux'].includes(platform) || !['arm64', 'x64'].includes(arch)) throw new Error(`unsupported target ${platform}-${arch}`);
  return { platform, arch };
}

const sha256File = (file) =>
  new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });

/** The pinned Bun for the target: downloaded once into its own folder, checked every time. */
export async function fetchBun({ platform, arch }) {
  const rel = JSON.parse(readFileSync(join(desktop, 'scripts', 'bun-release.json'), 'utf8'));
  const asset = rel.assets[`${platform}-${arch}`];
  if (!asset) throw new Error(`no pinned Bun for ${platform}-${arch}`);
  const dir = join(desktop, 'build', 'downloads', `bun-${rel.version}-${platform}-${arch}`);
  const zip = join(dir, asset.file);
  if (!existsSync(zip)) {
    mkdirSync(dir, { recursive: true });
    console.log(`downloading ${asset.file} (Bun ${rel.version})`);
    const res = await fetch(rel.url + asset.file);
    if (!res.ok) throw new Error(`downloading ${asset.file}: HTTP ${res.status}`);
    writeFileSync(`${zip}.part`, Buffer.from(await res.arrayBuffer()));
    const got = await sha256File(`${zip}.part`);
    if (got !== asset.sha256) {
      rmSync(`${zip}.part`, { force: true });
      throw new Error(`${asset.file}: SHA-256 ${got}, expected ${asset.sha256}`);
    }
    execFileSync('mv', [`${zip}.part`, zip]);
  }
  const got = await sha256File(zip);
  if (got !== asset.sha256) throw new Error(`${zip}: SHA-256 ${got}, expected ${asset.sha256} (delete it to download again)`);
  const out = join(dir, 'x');
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out);
  execFileSync('unzip', ['-q', '-o', zip, '-d', out]);
  const bun = join(out, asset.file.replace(/\.zip$/, ''), 'bun');
  if (!existsSync(bun)) throw new Error(`${asset.file} has no bun inside`);
  return { bun, version: rel.version, sha256: asset.sha256 };
}

/** Whether a source path is left out of the runtime: tests, fixtures, test data, node_modules. */
export function leftOut(rel) {
  const parts = rel.split('/');
  if (parts.some((p) => p === 'node_modules' || p === 'fixtures' || p === 'testdata' || p === '__snapshots__')) return true;
  const base = parts.at(-1);
  return /\.test\.tsx?$/.test(base) || base === 'testSink.ts';
}

function copyTree(from, to) {
  cpSync(from, to, { recursive: true, filter: (src) => !leftOut(relative(from, src) || '.') });
}

/** Every file under `dir` (outside node_modules) into the hash, by path and content. */
function hashTree(h, dir, base = dir) {
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = join(dir, e.name);
    if (e.name === 'node_modules') continue;
    if (e.isDirectory()) hashTree(h, p, base);
    else if (e.isFile()) {
      h.update(relative(base, p));
      h.update(readFileSync(p));
    }
  }
}

export async function buildRuntime(target) {
  const { platform, arch } = target;
  const web = join(repo, 'web', 'dist');
  if (!existsSync(join(web, 'index.html'))) throw new Error('web/dist is missing: run `bun run build` in web/ first');
  const out = join(desktop, 'build', `runtime-${platform}-${arch}`);
  const bun = await fetchBun(target);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, 'bun'), { recursive: true });
  cpSync(bun.bun, join(out, 'bun', 'bun'));
  chmodSync(join(out, 'bun', 'bun'), 0o755);
  for (const pkg of ['server', 'runner']) {
    mkdirSync(join(out, pkg));
    for (const f of ['package.json', 'bun.lock', 'tsconfig.json']) cpSync(join(repo, pkg, f), join(out, pkg, f));
    copyTree(join(repo, pkg, 'src'), join(out, pkg, 'src'));
  }
  copyTree(join(repo, 'shared'), join(out, 'shared'));
  rmSync(join(out, 'shared', 'bun.lock'), { force: true });
  cpSync(web, join(out, 'web', 'dist'), { recursive: true });
  cpSync(join(desktop, 'runtime', 'server-host.ts'), join(out, 'server-host.ts'));
  cpSync(join(desktop, 'runtime', 'pty-host.ts'), join(out, 'pty-host.ts'));
  // The hash covers what the runtime runs (sources, lockfiles, Bun, target); node_modules follow from the lockfiles.
  const h = createHash('sha256');
  h.update(`${platform}-${arch}\0${bun.sha256}\0`);
  hashTree(h, out);
  const version = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8')).version;
  const id = `${version}-${h.digest('hex').slice(0, 12)}`;
  // This Mac's runner's part alone (Bun, runner/, shared/): a server- or web-only update keeps it running.
  const r = createHash('sha256');
  r.update(`${platform}-${arch}\0${bun.sha256}\0`);
  for (const part of ['runner', 'shared']) hashTree(r, join(out, part), out);
  const runnerId = `runner-${r.digest('hex').slice(0, 12)}`;
  // node_modules for the target (the host's Bun installs; --os/--cpu pick the target's optional packages).
  for (const pkg of ['server', 'runner']) {
    console.log(`bun install for ${pkg} (${platform}-${arch})`);
    execFileSync('bun', ['install', '--production', '--frozen-lockfile', '--omit=optional', `--os=${platform}`, `--cpu=${arch}`], { cwd: join(out, pkg), stdio: 'inherit' });
  }
  for (const pkg of ['server', 'runner']) prune(join(out, pkg, 'node_modules'));
  writeFileSync(join(out, 'runtime.json'), `${JSON.stringify({ id, runnerId, version, bun: bun.version, target: `${platform}-${arch}` }, null, 2)}\n`);
  console.log(`runtime ${id} (runner ${runnerId}) in ${out} (${size(out)})`);
  return { out, id };
}

/**
 * Drops what the runtime never loads from node_modules:
 * - the Claude Code binary the Agent SDK bundles (@anthropic-ai/claude-agent-sdk-<platform>, ~270 MB
 *   for each libc): the runner always passes pathToClaudeCodeExecutable (the installed `claude`, see
 *   runner/src/adapters/claude/bin.ts) and leaves Claude off without one, so the SDK never falls back to it;
 * - type declarations, source maps and Markdown other than licences (Bun runs the JavaScript; ~20 MB).
 */
export function prune(dir) {
  if (!existsSync(dir)) return;
  const scope = join(dir, '@anthropic-ai');
  for (const name of existsSync(scope) ? readdirSync(scope) : []) if (name.startsWith('claude-agent-sdk-')) rmSync(join(scope, name), { recursive: true, force: true });
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && prunable(e.name)) rmSync(p);
    }
  };
  walk(dir);
}

/** A file in node_modules that nothing runs: declarations, source maps, Markdown (licences and notices stay). */
export const prunable = (name) => /\.(?:d\.[cm]?ts|map|md|markdown)$/i.test(name) && !/^(?:licen[cs]e|notice|copying)/i.test(name);

function size(dir) {
  let n = 0;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) n += statSync(p).size;
    }
  };
  walk(dir);
  return `${Math.round(n / 1e6)} MB`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  buildRuntime(parseTarget()).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
