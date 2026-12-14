// Bun for an SSH host that has none new enough (docs/notes/desktop-plan.md, PR 4): the pinned
// release (scripts/bun-release.json, the same pin the app bundles), downloaded by this computer
// once, checked against its SHA-256, and its `bun` binary uploaded to the host, which checks the
// binary's SHA-256 again before using it. The host needs no internet access, curl or unzip.

const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { promisify } = require('node:util');
const { HostError, PRODUCT_NAME } = require('./host-common.cjs');

const execFileP = promisify(execFile);
const RELEASE_FILE = join(__dirname, '..', 'scripts', 'bun-release.json');

function bunRelease(file = RELEASE_FILE) {
  const rel = JSON.parse(readFileSync(file, 'utf8'));
  if (!/^\d+\.\d+\.\d+$/u.test(rel.version) || typeof rel.url !== 'string' || !rel.assets) throw new Error('bun-release.json is not usable');
  return rel;
}

/** The release's target for a host, from its `uname -s` and `uname -m`; null when there is no build. */
function hostTarget(os, arch) {
  const platform = os === 'Linux' ? 'linux' : os === 'Darwin' ? 'darwin' : null;
  const cpu = /^(x86_64|amd64)$/u.test(arch) ? 'x64' : /^(aarch64|arm64)$/u.test(arch) ? 'arm64' : null;
  return platform && cpu ? `${platform}-${cpu}` : null;
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/**
 * The pinned Bun's binary for `target`: { version, binary (Buffer), sha256 }. The zip comes from
 * the first of `cacheDirs` that has a good copy, else is downloaded into the first one.
 */
async function pinnedBun(target, { cacheDirs, release = bunRelease(), fetchImpl = globalThis.fetch } = {}) {
  const asset = release.assets[target];
  if (!asset) throw new HostError(`${PRODUCT_NAME} has no Bun build for ${target}.`, 'bun_platform');
  const names = (dir) => [join(dir, asset.file), join(dir, `bun-${release.version}-${target}`, asset.file)];
  let zip;
  for (const dir of cacheDirs) {
    for (const p of names(dir)) {
      if (zip || !existsSync(p)) continue;
      if (sha256(readFileSync(p)) === asset.sha256) zip = p;
    }
  }
  if (!zip) {
    const dir = cacheDirs[0];
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let res;
    try {
      res = await fetchImpl(release.url + asset.file, { signal: AbortSignal.timeout(5 * 60_000) });
    } catch {
      res = undefined;
    }
    if (!res?.ok) throw new HostError(`${PRODUCT_NAME} could not download Bun ${release.version} for the host. Check this computer's internet connection, then check again.`, 'bun_download');
    const data = Buffer.from(await res.arrayBuffer());
    if (sha256(data) !== asset.sha256) throw new HostError(`The Bun ${release.version} download did not match its checksum, so it wasn't used. Check again to download it once more.`, 'bun_download');
    zip = join(dir, asset.file);
    writeFileSync(`${zip}.part`, data, { mode: 0o600 });
    renameSync(`${zip}.part`, zip);
  }
  // The binary inside: bun-<platform>-<arch>/bun.
  const inner = `${asset.file.replace(/\.zip$/u, '')}/bun`;
  let binary;
  try {
    const { stdout } = await execFileP('unzip', ['-p', zip, inner], { encoding: 'buffer', maxBuffer: 512 * 1024 * 1024 });
    binary = stdout;
  } catch {
    rmSync(zip, { force: true });
    throw new HostError(`${PRODUCT_NAME} could not unpack Bun for the host. Check again to retry.`, 'bun_unpack');
  }
  if (!binary?.length) throw new HostError(`${PRODUCT_NAME} could not unpack Bun for the host. Check again to retry.`, 'bun_unpack');
  return { version: release.version, binary, sha256: sha256(binary) };
}

module.exports = { bunRelease, hostTarget, pinnedBun, RELEASE_FILE };
