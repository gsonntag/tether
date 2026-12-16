// Packages Tether for one or more targets: node scripts/package.mjs [darwin-arm64] [linux-arm64] …
// (default: this machine's). For each: builds the web app (once), the runtime, then runs
// `electron-forge package` into out/Tether-<platform>-<arch>/. A macOS build made on a Mac is then
// signed ad hoc as a whole (no Developer ID yet), so the bundle's seal is valid: Electron's own
// binary comes linker-signed only, which `codesign --verify` refuses and macOS's privacy settings
// can't hold on to. Bun keeps Oven's signature (in Resources it is sealed, not re-signed). A macOS
// build made on Linux is unsigned: on the Mac, `xattr -cr Tether.app && codesign --force --deep -s - Tether.app`.

import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRuntime } from './build-runtime.mjs';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const targets = process.argv.slice(2).filter((a) => !a.startsWith('--'));
if (!targets.length) targets.push(`${process.platform}-${process.arch}`);

if (!process.argv.includes('--no-web')) {
  console.log('building web/');
  execFileSync('bun', ['run', 'build'], { cwd: join(desktop, '..', 'web'), stdio: 'inherit' });
}
for (const t of targets) {
  const [platform, arch] = t.split('-');
  const { out } = await buildRuntime({ platform, arch });
  console.log(`electron-forge package --platform=${platform} --arch=${arch}`);
  execFileSync(join(desktop, 'node_modules', '.bin', 'electron-forge'), ['package', `--platform=${platform}`, `--arch=${arch}`], { cwd: desktop, stdio: 'inherit', env: { ...process.env, TETHER_RUNTIME_DIR: out, TETHER_TARGET_PLATFORM: platform } });
  if (platform === 'darwin' && process.platform === 'darwin') {
    const dir = join(desktop, 'out', `Tether-${platform}-${arch}`);
    const app = join(dir, readdirSync(dir).find((f) => f.endsWith('.app')));
    console.log(`codesign (ad hoc) ${app}`);
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
    execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  }
}
