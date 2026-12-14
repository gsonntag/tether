// Assisted fixes (adapted from Railyard's electron/host-assist.cjs): when a person has to type a
// secret (a password, a key's passphrase, sudo's password), the host page opens a terminal running
// the exact command, and checks the host again when that command exits (fix-terminal.cjs).
//
// Each command is an argument array built here from validated values only: a host alias that
// passed validateAlias, a plain user name, and file paths that come from ssh's own configuration
// (ssh -G) or the app's. It runs without a shell, and is shown exactly as it will run, quoted the
// way a shell would show it. Commands that run on the host go through `ssh -t <alias> ...`, which
// joins the words for the host's shell, so every word sent there must be a plain one.
//
// The app never types into these terminals and never reads what is typed or printed there: the
// output goes only to the window, and the app is told only the exit code.

const { isAbsolute } = require('node:path');
const { CONNECTION_OPTIONS, HOST_KEY_OPTIONS, HostError, PRODUCT_NAME, SSH_OPTIONS, validateAlias } = require('./host-common.cjs');

/** The fixes a window can ask for, by id. Each is one command below. */
const ASSIST_FIXES = new Set(['copy_ssh_key', 'add_ssh_key', 'create_ssh_key', 'remove_host_key', 'sudo_linger', 'install_git']);
// A word a shell shows without quotes. Also the only words sent to the host's shell.
const PLAIN_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/u;
const USER_OR_ID = /^(?:[A-Za-z_][A-Za-z0-9_.-]{0,31}|\d{1,10})$/u;
// The name ssh looks a host up by in known_hosts: a host name or address, or [host]:port.
const KNOWN_HOSTS_NAME = /^(?:\[[A-Za-z0-9._:-]{1,253}\]:\d{1,5}|[A-Za-z0-9_][A-Za-z0-9._:-]{0,252})$/u;

function validateFix(fix) {
  if (typeof fix !== 'string' || !ASSIST_FIXES.has(fix)) throw new Error('Invalid fix.');
  return fix;
}

/** A word as a shell would show it: as is when it needs no quoting, else in single quotes. */
function shellWord(value) {
  if (PLAIN_WORD.test(value)) return value;
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

const displayCommand = (file, args) => [file, ...args].map(shellWord).join(' ');

/** A local file path from ssh's configuration or the app's: absolute, no control characters. */
function localPath(value, what) {
  if (typeof value !== 'string' || !isAbsolute(value) || value.length > 4096 || /[\0-\x1f\x7f]/u.test(value)) throw new Error(`Invalid ${what}.`);
  return value;
}

function remoteWord(value, pattern, what) {
  if (typeof value !== 'string' || !pattern.test(value) || !PLAIN_WORD.test(value)) throw new Error(`Invalid ${what}.`);
  return value;
}

// The app's own ssh options (StrictHostKeyChecking=yes among them), minus the two a terminal can't
// have: -T (no terminal) and BatchMode=yes (no prompts), since a person may type a password here.
const TERMINAL_SSH_OPTIONS = SSH_OPTIONS.filter((word, i) => word !== '-T' && word !== 'BatchMode=yes' && SSH_OPTIONS[i + 1] !== 'BatchMode=yes');

/** `ssh -t <options> [-F <config>] <alias> <words...>`: a terminal on the host for a command that asks for a secret there. */
function onHost({ alias, configFile }, words) {
  return ['-t', ...TERMINAL_SSH_OPTIONS, ...(configFile ? ['-F', localPath(configFile, 'SSH configuration file')] : []), validateAlias(alias), ...words];
}

/** The package manager command that installs git on a host, from its OS and /etc/os-release's PRETTY_NAME. null when unknown. */
function installGitWords(os, osVersion) {
  if (os === 'Darwin') return ['xcode-select', '--install'];
  if (os !== 'Linux' || typeof osVersion !== 'string') return null;
  if (/\b(?:Ubuntu|Debian|Linux Mint|Pop!_OS|Raspbian|elementary|Kali|Zorin|Devuan)\b/iu.test(osVersion)) return ['sudo', 'apt-get', 'install', 'git'];
  if (/\bAmazon Linux 2\b(?!\d)/iu.test(osVersion)) return ['sudo', 'yum', 'install', 'git'];
  if (/\b(?:Fedora|Red Hat|RHEL|CentOS|Rocky|AlmaLinux|Alma Linux|Oracle Linux|Amazon Linux)\b/iu.test(osVersion)) return ['sudo', 'dnf', 'install', 'git'];
  if (/\b(?:Arch Linux|Manjaro|EndeavourOS)\b/iu.test(osVersion)) return ['sudo', 'pacman', '-S', 'git'];
  if (/\b(?:openSUSE|SUSE)\b/iu.test(osVersion)) return ['sudo', 'zypper', 'install', 'git'];
  if (/\bAlpine\b/iu.test(osVersion)) return ['sudo', 'apk', 'add', 'git'];
  return null;
}

/**
 * The exact command for an assisted fix: { fix, file, args, display } (run `file` with `args`, no
 * shell; show `display`). Throws when a value is not valid.
 *
 * values: alias, configFile (the ssh -F file the app uses, if any), platform (this computer's),
 * knownHostsFile and knownHostsName (from ssh -G), user (the host's `id -un`, or its uid), os and
 * osVersion (from the host check).
 */
function assistedCommand(fix, values) {
  validateFix(fix);
  let file;
  let args;
  switch (fix) {
    // Copies this computer's public key to the host; ssh-copy-id asks for the password once.
    // The host key is trusted by then (the host key step comes first); ssh-copy-id's own ssh must
    // never accept another one.
    case 'copy_ssh_key':
      file = 'ssh-copy-id';
      args = [...HOST_KEY_OPTIONS, ...CONNECTION_OPTIONS, ...(values.configFile ? ['-F', localPath(values.configFile, 'SSH configuration file')] : []), validateAlias(values.alias)];
      break;
    // Loads this computer's keys into the SSH agent; asks for each key's passphrase.
    case 'add_ssh_key':
      file = 'ssh-add';
      args = values.platform === 'darwin' ? ['--apple-use-keychain'] : [];
      break;
    // Makes a key when this computer has none; asks where to save it and for a passphrase.
    case 'create_ssh_key':
      file = 'ssh-keygen';
      args = ['-t', 'ed25519'];
      break;
    // Removes a CHANGED host key from the known_hosts file ssh uses. Only after the warning.
    case 'remove_host_key': {
      const name = values.knownHostsName;
      if (typeof name !== 'string' || !KNOWN_HOSTS_NAME.test(name)) throw new Error('Invalid host name.');
      file = 'ssh-keygen';
      args = [...(values.knownHostsFile ? ['-f', localPath(values.knownHostsFile, 'known_hosts file')] : []), '-R', name];
      break;
    }
    // Linger refused without sudo: sudo on the host asks for the password there.
    case 'sudo_linger':
      file = 'ssh';
      args = onHost(values, ['sudo', 'loginctl', 'enable-linger', remoteWord(values.user, USER_OR_ID, 'user name')]);
      break;
    // git missing on the host: its package manager, with sudo there (or Apple's developer tools).
    case 'install_git': {
      const words = installGitWords(values.os, values.osVersion);
      if (!words) throw new HostError(`${PRODUCT_NAME} doesn't know the package manager on ${values.alias}. Install git there with its package manager, then check again.`, 'git_unknown_os');
      file = 'ssh';
      args = onHost(values, words);
      break;
    }
    default:
      throw new Error('Invalid fix.');
  }
  for (const word of [file, ...args]) {
    if (typeof word !== 'string' || !word || word.length > 4096 || /[\0-\x1f\x7f]/u.test(word)) throw new Error('Invalid command.');
  }
  return { fix, file, args, display: displayCommand(file, args) };
}

/** "Permission denied (publickey,password)." → ['publickey', 'password']. Method names only. */
function authMethods(stderr) {
  const match = /Permission denied \(([a-z0-9@.,-]{1,200})\)/u.exec(String(stderr));
  return match ? match[1].split(',').filter((name) => /^[a-z0-9@.-]{1,40}$/u.test(name)).slice(0, 8) : null;
}

/** ssh -G's identity files, each its own "identityfile <path>" line. */
function identityFiles(text, home) {
  const files = [];
  for (const line of String(text).split('\n')) {
    const match = /^identityfile (.{1,4096})$/u.exec(line.trim());
    if (!match) continue;
    const path = match[1].startsWith('~/') && home ? `${home.replace(/\/+$/u, '')}/${match[1].slice(2)}` : match[1];
    if (isAbsolute(path)) files.push(path);
  }
  return files;
}

/**
 * What to offer for a refused key: { primary, secondary, explain }.
 *   methods: the methods the host listed (null when unknown)
 *   keys: whether this computer has a key file; agent: 'keys' | 'empty' | 'none' (ssh-add -l)
 */
function signInPlan({ methods, keys, agent }) {
  // The host takes no keys at all, or asks for a password or code even after a key (2FA).
  if (methods && !methods.includes('publickey')) return { primary: null, secondary: null, explain: 'no_keys_accepted' };
  if (!keys && agent !== 'keys') return { primary: 'create_ssh_key', secondary: null, explain: null };
  return { primary: 'copy_ssh_key', secondary: agent === 'empty' ? 'add_ssh_key' : null, explain: null };
}

module.exports = { ASSIST_FIXES, validateFix, shellWord, displayCommand, assistedCommand, installGitWords, authMethods, identityFiles, signInPlan, TERMINAL_SSH_OPTIONS };
