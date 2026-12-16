// electron-forge: packages the app (scripts/package.mjs runs it per target, after building the
// runtime). Only the main process's files go in the app archive; the bundled runtime (Bun, server/,
// runner/, shared/, web/dist, node_modules for the target) is copied beside it, outside the archive,
// as Resources/tether-runtime, so Bun can run it and the app can copy the runner out of it.

const { cpSync, existsSync, readdirSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { BUNDLE_ID } = require('./electron/runner-service.cjs');

// The app archive: package.json, the main process (electron/*.cjs, the progress page) and the Bun
// pin SSH hosts get (scripts/bun-release.json, electron/host-bun.cjs). Nothing else.
const ALLOWED = /^(?:$|\/package\.json$|\/electron(?:$|\/[a-z-]+\.cjs$|\/stopping\.html$)|\/scripts(?:$|\/bun-release\.json$))/;

// Electron's UI strings for these languages only: the app's own text is English, and Chromium's
// (context menus, dialogs) falls back to English. Saves ~10 MB on macOS, ~40 MB on Linux.
const KEEP_LOCALES = new Set(['en', 'en_GB', 'en-US', 'en-GB']);

/** Removes Electron's other locales from an extracted Electron (buildPath of packageAfterExtract). */
function pruneLocales(buildPath, platform) {
  const dirs =
    platform === 'darwin'
      ? [join(buildPath, 'Electron.app', 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Resources'), join(buildPath, 'Electron.app', 'Contents', 'Resources')]
      : [join(buildPath, 'locales')];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      // macOS: <locale>[_<gender>].lproj folders; Linux: locales/<locale>.pak. Never the other .pak files (resources.pak, chrome_100_percent.pak).
      const m = platform === 'darwin' ? /^(.+?)(?:_(?:FEMININE|MASCULINE|NEUTER))?\.lproj$/.exec(name) : /^(.+)\.pak$/.exec(name);
      if (m && !KEEP_LOCALES.has(m[1])) rmSync(join(dir, name), { recursive: true, force: true });
    }
  }
}

module.exports = {
  pruneLocales,
  packagerConfig: {
    name: 'Tether',
    // Linux: a lower-case `tether` binary; macOS: Contents/MacOS/Tether. The target, not this machine
    // (scripts/package.mjs says which; a Mac build is often made on Linux).
    executableName: (process.env.TETHER_TARGET_PLATFORM || process.platform) === 'linux' ? 'tether' : 'Tether',
    appBundleId: BUNDLE_ID,
    appCategoryType: 'public.app-category.developer-tools',
    // assets/icon.icns on macOS (assets/icon.png is the 1024-px source for other platforms).
    icon: join(__dirname, 'assets', 'icon'),
    asar: true,
    ignore: (path) => !ALLOWED.test(path) || /\.test\.cjs$/.test(path),
  },
  hooks: {
    packageAfterExtract: async (_config, buildPath, _electronVersion, platform) => pruneLocales(buildPath, platform),
    // buildPath is the app folder inside Resources (Contents/Resources/app on macOS, resources/app on Linux).
    packageAfterCopy: async (_config, buildPath, _electronVersion, platform, arch) => {
      const runtime = process.env.TETHER_RUNTIME_DIR || join(__dirname, 'build', `runtime-${platform}-${arch}`);
      if (!existsSync(join(runtime, 'runtime.json'))) throw new Error(`no runtime for ${platform}-${arch} at ${runtime}: run node scripts/build-runtime.mjs --platform=${platform} --arch=${arch}`);
      cpSync(runtime, join(buildPath, '..', 'tether-runtime'), { recursive: true, verbatimSymlinks: true });
    },
  },
};
