// SSH hosts (docs/notes/desktop-plan.md, PR 4): what every part of the host code shares. The
// system `ssh` is always started with an argument array, never through a local shell, and in batch
// mode: password, passphrase and unknown-host prompts are never answered here (an assisted fix
// opens a terminal for those). The app stores only the alias. Adapted from Railyard's
// electron/ssh-host.cjs, without its relay, Pi and Node.js parts.

const PRODUCT_NAME = 'Tether';
const ALIAS_PATTERN = /^[A-Za-z0-9._@:-]{1,253}$/u;

// Host keys: StrictHostKeyChecking=yes always, whatever ~/.ssh/config says (accept-new or no there
// would let ssh trust an unknown key, or one that changed, without the fingerprint check of the
// host key step), and UpdateHostKeys=no, so ssh adds no key to known_hosts on its own. Command-line
// options win over the config file's. A key is only ever trusted through host-keys.cjs's flow.
// The user's own connection settings must not change what runs or where: RemoteCommand=none (a
// RemoteCommand in the config would refuse every command: "Cannot execute command-line and remote
// command"), and no connection sharing (ControlMaster=no, ControlPath=none): the app's long-lived
// tunnel must never become the master the user's own sessions ride (they'd end when the app
// disconnects), nor ride a master of the user's.
// No agent or X11 forwarding, and no forwardings from ~/.ssh/config, whatever it says: the host
// gets nothing of this computer's. The first SetEnv wins, so this harmless one overrides any in
// ssh_config. (The tunnel, host-tunnel.cjs, has its own options: it needs its one -R forward.)
const SSH_OPTIONS = [
  '-T',
  '-o', 'BatchMode=yes',
  '-o', 'StrictHostKeyChecking=yes',
  '-o', 'UpdateHostKeys=no',
  '-o', 'RemoteCommand=none',
  '-o', 'ControlMaster=no',
  '-o', 'ControlPath=none',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=3',
  '-o', 'ConnectTimeout=20',
  '-o', 'ForwardAgent=no',
  '-o', 'ForwardX11=no',
  '-o', 'ClearAllForwardings=yes',
  '-o', 'SetEnv=TETHER_DESKTOP=1',
];

// ssh gets only what it needs to sign in. SendEnv in ssh_config can only send variables that
// exist, so this computer's credentials (API keys) never reach the host.
const SSH_ENV_NAMES = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'SSH_AUTH_SOCK', 'KRB5CCNAME', 'XDG_RUNTIME_DIR']);
function sshEnv(env) {
  return Object.fromEntries(Object.entries(env ?? {}).filter(([name]) => SSH_ENV_NAMES.has(name)));
}

class HostError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

/** A plain SSH alias or user@host, before ssh runs. A leading "-" would be read as an option. */
function validateAlias(alias) {
  if (typeof alias !== 'string' || !ALIAS_PATTERN.test(alias) || alias.startsWith('-')) {
    throw new HostError('Enter an SSH host alias or user@host, using only letters, digits and . _ @ : -', 'invalid_alias');
  }
  return alias;
}

/** `key=value` lines a host script printed; values cleaned to printable ASCII. `long`: keys allowed up to 4096 characters. */
function parseKeyValues(text, long = []) {
  const result = {};
  for (const line of String(text).split('\n')) {
    const m = /^([A-Za-z]{1,32})=(.*)$/u.exec(line.trim());
    if (!m) continue;
    const max = long.includes(m[1]) ? 4096 : 300;
    if (m[2].length > max) continue;
    result[m[1]] = m[2].replace(/[^\x20-\x7e]/gu, '').trim();
  }
  return result;
}

/** Every `key=value` line for a key that repeats, e.g. each Bun found. */
const lines = (stdout, key, max = 40) =>
  String(stdout)
    .split('\n')
    .map((line) => new RegExp(`^${key}=(.{1,2200})$`, 'u').exec(line.trim())?.[1])
    .filter(Boolean)
    .slice(0, max);

// A remote absolute path its shell takes as one word, unchanged (no quoting needed).
// No "%": systemd would read it as a specifier in the unit's paths.
const REMOTE_PATH = /^\/[A-Za-z0-9_@+=:,./-]{1,1000}$/u;
const remotePath = (p) => typeof p === 'string' && REMOTE_PATH.test(p) && !p.split('/').includes('..');

/** The host key options every ssh the app runs carries (the tunnel and assisted terminals too). */
const HOST_KEY_OPTIONS = ['-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no'];
/** And the connection options: no RemoteCommand, no connection sharing (see SSH_OPTIONS). */
const CONNECTION_OPTIONS = ['-o', 'RemoteCommand=none', '-o', 'ControlMaster=no', '-o', 'ControlPath=none'];

module.exports = { PRODUCT_NAME, HOST_KEY_OPTIONS, CONNECTION_OPTIONS, ALIAS_PATTERN, SSH_OPTIONS, sshEnv, HostError, validateAlias, parseKeyValues, lines, REMOTE_PATH, remotePath };
