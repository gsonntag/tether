// Where the desktop app keeps things (docs/notes/desktop-plan.md, PR 3).
//
// The app's data folder (Electron's userData: ~/Library/Application Support/Tether on macOS):
// the fixed port, the token file the local server reads, the server's log, and the runtime copied
// out of the app bundle for This Mac's runner (runtime/<id>/).
//
// The runner's own folder is SHORT on purpose (~/.tether-desktop): Unix socket paths must fit in
// 104 bytes on macOS (103 usable), and the runner puts sockets under its data folder (a private
// Codex or OpenCode host) and tmux puts its socket under TMUX_TMPDIR. A folder under
// ~/Library/Application Support would leave too little room. Every folder here belongs to the
// desktop runner alone, never to another runner on the same machine (the plan's separation rule).

const { join } = require('node:path');

/** The runner id This Mac's runner claims, which is also its token's name (server/src/local.ts). */
const RUNNER_ID = 'runner-local';
/**
 * This Mac's runner's name at home, as the sidebar, Home and other computers' sessions show it. On the
 * web app it has the Mac's own name (mac-web.cjs): the runner is told this one is the app's, not typed.
 */
const RUNNER_NAME = 'Local';
/** This Mac's runner's tmux socket name: never "tether" (the cloud runner's default). */
const TMUX_SOCKET = 'tether-desktop';

function desktopPaths({ userData, home, env = process.env }) {
  const runnerHome = env.TETHER_DESKTOP_HOME || join(home, '.tether-desktop');
  const runnerConfigDir = join(runnerHome, 'config');
  return {
    userData,
    portFile: join(userData, 'port.json'),
    tokensFile: join(userData, 'runner-tokens.json'),
    serverPidFile: join(userData, 'server.pid'),
    logsDir: join(userData, 'logs'),
    serverLog: join(userData, 'logs', 'server.log'),
    runtimesDir: join(userData, 'runtime'),
    runnerHome,
    runnerConfigDir,
    runnerDataDir: join(runnerHome, 'data'),
    runnerTmuxDir: join(runnerHome, 'tmux'),
    runnerLogsDir: join(runnerHome, 'logs'),
    runnerLog: join(runnerHome, 'logs', 'runner.log'),
    /** TETHER_URL_FILE: where the runner dials, read before every dial (runner/src/core/endpoint.ts) */
    urlFile: join(runnerConfigDir, 'endpoint.json'),
    /** what the app last started (mode, runtime, pid for a detached runner) */
    serviceFile: join(runnerHome, 'service.json'),
    /**
     * The local server's Unix socket (TETHER_LOCAL_SOCKET): SSH hosts' runners reach it through
     * `ssh -R`. In the runner's short folder (no spaces, few bytes), in a folder only its owner may enter.
     */
    serverSocket: join(runnerHome, 'run', 'app.sock'),
    /** SSH hosts (hosts.cjs): the list, and the Bun downloads they get */
    hostsFile: join(userData, 'hosts.json'),
    downloadsDir: join(userData, 'downloads'),
    /**
     * Foliation sign-in (foliation.cjs): the bridge's web app token, mode 600, read by the local
     * server (TETHER_LOCAL_CLOUD, server/src/cloudBridge.ts). The login itself is foliation.bin
     * (encrypted), next to it.
     */
    cloudFile: join(userData, 'cloud.json'),
    /**
     * The runner's extra upstreams (TETHER_UPSTREAMS_DIR=1 means <config>/upstreams.d): This Mac on
     * the web app is its cloud.json there (mac-web.cjs), read by the runner every 5 s.
     */
    runnerUpstreamsDir: join(runnerConfigDir, 'upstreams.d'),
  };
}

module.exports = { desktopPaths, RUNNER_ID, RUNNER_NAME, TMUX_SOCKET };
