// What runs on an SSH host (docs/notes/desktop-plan.md, PR 4). Every script here is sent on stdin
// to `sh -s -- <args>`, and every value put in one is checked first (paths are plain words, ids
// and versions a fixed alphabet), so nothing a host or a person typed can change what runs. Secrets
// (the runner's token) never go in a script or an argument: only on stdin, into a mode 600 file.
//
// On the host everything lives in ~/.tether (mode 700), apart from any other Tether runner there
// (a cloud runner keeps ~/.config/tether and its own service `tether-runner`):
//
//   ~/.tether/bun/<version>/bun       Bun, when the host had none new enough (pinned, SHA-256 checked)
//   ~/.tether/runtime/<id>/           runner/ and shared/ as siblings, node_modules installed there
//   ~/.tether/config/                 TETHER_CONFIG_DIR: runner.json, endpoint.json (TETHER_URL_FILE, mode 600)
//   ~/.tether/data/                   TETHER_DATA_DIR
//   ~/.tether/tmux/                   TMUX_TMPDIR (700), with the tmux socket `tether-desktop`
//   ~/.tether/run/app.sock            where the app's `ssh -R` puts the local server's socket (run/ is 700)
//   ~/.tether/logs/                   runner.log, install.log
//   ~/.tether/runner.env, runner.sh   the runner's environment and start script
//   ~/.tether/state                   what the app installed: runtime=, bun=, mode=, runnerId=
//
// The runner runs as a systemd user service (tether-desktop-runner.service) where the host has a
// user manager, a launchd agent (dev.tether.desktop.host-runner) on macOS, else a detached process.
//
// Guest mode (docs/notes/desktop-plan.md, "Guest mode"): when the host already runs a Tether runner that takes
// more than one app (TETHER_UPSTREAMS_DIR; it says so in ~/.local/state/tether/runners/<id>.json),
// the app installs nothing. It only writes its own endpoint file in that runner's folder and has its
// own socket, both named after this app's instance id:
//
//   <upstreamsDir>/desktop-<instance>.json   {"socket", "token", "kind": "desktop", "label", "instance"}, mode 600
//   ~/.tether/run/<instance>.sock            where this app's `ssh -R` puts the local server's socket
//
// Nothing here ever starts, stops, restarts, updates or removes that runner, its service or any other
// file of its: the guest scripts (joinScript, leaveScript, guestCheckScript) have no systemctl,
// launchctl or kill in them (a test checks the text), and the probe only reads.

const { createHash } = require('node:crypto');
const { readdirSync, readFileSync, statSync } = require('node:fs');
const { join, relative } = require('node:path');
const { gzipSync } = require('node:zlib');
const { remotePath } = require('./host-common.cjs');

const UNIT = 'tether-desktop-runner.service';
const LABEL = 'dev.tether.desktop.host-runner';
const TMUX_SOCKET = 'tether-desktop';
const ID_PATTERN = /^[A-Za-z0-9._-]{1,80}$/u;
const RUNNER_ID_PATTERN = /^runner-[a-z0-9-]{1,40}$/u;
const VERSION_PATTERN = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/u;
const SHA_PATTERN = /^[0-9a-f]{64}$/u;
/** This app's instance id (hosts.cjs, kept in the app's data folder): which computer set a host up. */
const INSTANCE_PATTERN = /^[0-9a-f]{16,64}$/u;
/**
 * A runner id the app may adopt on a host (guest mode): the runner's own id, which names its token in
 * runner-tokens.json, so the server's rule for local token names (server/src/local.ts
 * localRunnerName): starting with a letter or digit (no `.`, `..`, leading dot or dash); never `app`,
 * `runner`, or This Mac's `runner-local`.
 */
const HOST_RUNNER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u;
const RESERVED_RUNNER_IDS = new Set(['app', 'runner', 'runner-local']);
/** A systemd unit or launchd label a runner says it runs under (runner/src/discovery.ts serviceName). */
const SERVICE_PATTERN = /^[A-Za-z0-9@._-]{1,80}$/u;
/** Where a runner that takes more than one app says so (runner/src/discovery.ts), under the host's home. */
const DISCOVERY_DIR = '.local/state/tether/runners';
/** The cloud runner's usual service (deploy/tether-runner.service): only ever read here, never changed. */
const CLOUD_UNIT = 'tether-runner.service';
const MODES = new Set(['systemd', 'launchd', 'detached']);

// Directories ssh's non-interactive PATH often misses.
const EXTRA_PATH = '$HOME/.bun/bin:$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/bin:/opt/homebrew/bin:/usr/local/bin';

// The host check, read-only: prints key=value lines, nothing from the user's own files. The login
// shell's PATH is read between markers (its startup files may print), with a time limit.
const PROBE_SCRIPT = `
PATH="$PATH:${EXTRA_PATH}"; export PATH
os=$(uname -s 2>/dev/null); echo "os=$os"
echo "arch=$(uname -m 2>/dev/null)"
if [ "$os" = Darwin ]; then echo "osVersion=macOS $(sw_vers -productVersion 2>/dev/null)";
elif [ -r /etc/os-release ]; then echo "osVersion=$(. /etc/os-release && echo "$PRETTY_NAME")"; fi
if [ "$os" = Linux ] && ldd --version 2>&1 | grep -qi musl; then echo "libc=musl"; fi
echo "home=$HOME"
echo "uid=$(id -u 2>/dev/null)"
echo "user=$(id -un 2>/dev/null)"
echo "hostname=$(hostname 2>/dev/null || uname -n 2>/dev/null)"
echo "shell=$SHELL"
if command -v git >/dev/null 2>&1; then echo "git=$(git --version 2>/dev/null | head -n 1)"; else echo "git="; fi
if command -v tmux >/dev/null 2>&1; then echo "tmux=$(tmux -V 2>/dev/null | head -n 1)"; else echo "tmux="; fi
for b in "$(command -v bun 2>/dev/null)" "$HOME/.bun/bin/bun" /opt/homebrew/bin/bun /usr/local/bin/bun "$HOME"/.tether/bun/*/bun; do
  [ -n "$b" ] && [ -x "$b" ] && [ ! -d "$b" ] && echo "bunFound=$("$b" --version 2>/dev/null | head -n 1) $b"
done
if command -v sha256sum >/dev/null 2>&1; then echo "sha=sha256sum"; elif command -v shasum >/dev/null 2>&1; then echo "sha=shasum"; elif command -v openssl >/dev/null 2>&1; then echo "sha=openssl"; else echo "sha="; fi
command -v tar >/dev/null 2>&1 && echo "tar=yes"
d="$HOME/.tether"
if [ -L "$d" ]; then echo "tetherDir=link"
elif [ -d "$d" ]; then set -f; set -- $(ls -ldn "$d" 2>/dev/null); echo "tetherDir=$1"; echo "tetherOwner=$3"; set +f
elif [ -e "$d" ]; then echo "tetherDir=other"
else echo "tetherDir=missing"; fi
if [ -r "$d/state" ]; then
  while IFS='=' read -r k v; do
    case "$k" in runtime) echo "installedRuntime=$v";; bun) echo "installedBun=$v";; mode) echo "installedMode=$v";; runnerId) echo "installedRunnerId=$v";; instance) echo "installedInstance=$v";; esac
  done < "$d/state"
fi
# Whether this app's runner takes more than one app (TETHER_UPSTREAMS_DIR in its runner.env: a host
# moved to Foliation, whose cloud file is in ~/.tether/config/upstreams.d). Read only.
[ -f "$d/runner.env" ] && [ ! -L "$d/runner.env" ] && grep -q '^TETHER_UPSTREAMS_DIR=' "$d/runner.env" 2>/dev/null && echo "installedUpstreams=yes"
for r in "$d"/runtime/*/.complete; do [ -f "$r" ] && echo "runtimeReady=$(basename "$(dirname "$r")")"; done
# Runners already here that take more than one app (runner/src/discovery.ts): one line per file of
# this account, "alive" when its pid runs a runner. Read only (kill -0 sends no signal).
for f in "$HOME"/${DISCOVERY_DIR}/*.json; do
  [ -f "$f" ] && [ ! -L "$f" ] || continue
  [ "$(ls -ldn "$f" 2>/dev/null | awk '{print $3}')" = "$(id -u)" ] || continue
  pid=$(sed -n 's/^ *"pid": *\\([0-9][0-9]*\\).*/\\1/p' "$f" 2>/dev/null | head -n 1)
  alive=no
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then case "$(ps -o args= -p "$pid" 2>/dev/null)" in *index.ts*) alive=yes;; esac; fi
  echo "runnerFile=$alive $(head -c 2000 "$f" 2>/dev/null | tr -d '\\n\\r')"
done
# A runner from before that (no discovery file, or TETHER_UPSTREAMS_DIR not set): the cloud runner's
# usual config folder and service (deploy/tether-runner.service).
c="$HOME/.config/tether"
if [ -f "$c/runner.json" ] && [ ! -L "$c/runner.json" ]; then echo "legacyConfig=yes"; echo "legacyId=$(sed -n 's/.*"runnerId": *"\\([^"]*\\)".*/\\1/p' "$c/runner.json" 2>/dev/null | head -n 1)"; fi
[ -f "$c/runner.env" ] && echo "legacyEnv=yes"
if command -v systemctl >/dev/null 2>&1 && systemctl --user is-active --quiet ${CLOUD_UNIT} 2>/dev/null; then echo "legacyUnit=active"
elif [ -f "$HOME/.config/systemd/user/${CLOUD_UNIT}" ]; then echo "legacyUnit=installed"; fi
if [ "$os" = Linux ]; then
  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then echo "systemdUser=yes"; fi
  if command -v loginctl >/dev/null 2>&1; then
    echo "logind=yes"
    echo "killUserProcesses=$(busctl get-property org.freedesktop.login1 /org/freedesktop/login1 org.freedesktop.login1.Manager KillUserProcesses 2>/dev/null)"
    echo "linger=$(loginctl show-user "$(id -u)" --property=Linger --value 2>/dev/null)"
  fi
fi
lp=$( (command -v timeout >/dev/null 2>&1 && timeout 10 "\${SHELL:-/bin/sh}" -lc 'printf "__TETHER_PATH__%s__TETHER_PATH__" "$PATH"' || "\${SHELL:-/bin/sh}" -lc 'printf "__TETHER_PATH__%s__TETHER_PATH__" "$PATH"') </dev/null 2>/dev/null | tr -d '\\n' | sed -n 's/.*__TETHER_PATH__\\(.*\\)__TETHER_PATH__.*/\\1/p')
echo "loginPath=$lp"
`;

const q = (s) => `'${String(s).replace(/'/gu, "'\\''")}'`;

/** Checks a value before it goes in a script; throws on anything else. */
function check(what, value, ok) {
  if (!ok) throw new Error(`invalid ${what}: ${String(value).slice(0, 80)}`);
  return value;
}
const checkHome = (home) => check('home folder', home, remotePath(home) && home !== '/');
const checkId = (id) => check('runtime id', id, typeof id === 'string' && ID_PATTERN.test(id) && !id.startsWith('.'));
const checkRunnerId = (id) => check('runner id', id, typeof id === 'string' && RUNNER_ID_PATTERN.test(id));
const checkVersion = (v) => check('version', v, typeof v === 'string' && VERSION_PATTERN.test(v));
const checkSha = (s) => check('SHA-256', s, typeof s === 'string' && SHA_PATTERN.test(s));
const checkMode = (m) => check('service mode', m, MODES.has(m));
const checkBun = (p) => check('Bun path', p, remotePath(p) && p.endsWith('/bun'));
const checkInstance = (i) => check('instance id', i, typeof i === 'string' && INSTANCE_PATTERN.test(i));
/** A runner id a guest adopts (HOST_RUNNER_ID_PATTERN, not reserved). */
const hostRunnerId = (id) => typeof id === 'string' && HOST_RUNNER_ID_PATTERN.test(id) && !RESERVED_RUNNER_IDS.has(id);
const checkHostRunnerId = (id) => check('runner id', id, hostRunnerId(id));
/** A guest's instance: its upstream file's name, desktop-<instance>, must fit the runner's 64 characters. */
const checkGuestInstance = (i) => check('instance id', i, typeof i === 'string' && INSTANCE_PATTERN.test(i) && i.length <= 56);
const checkUpstreamsDir = (d) => check('upstreams folder', d, remotePath(d) && d !== '/');
const checkService = (s) => check('service', s, typeof s === 'string' && SERVICE_PATTERN.test(s));

/**
 * The ownership check, READ-ONLY and first in every script that changes anything there: it creates,
 * chmods and writes nothing. ~/.tether (when there) and its state file must not be links; when the
 * state names another computer's Tether (instance=), the script stops with result=other, so nothing
 * of that computer's is changed. `takeOver`: this invocation is the person's Take over (an install
 * only), which may replace it. A state from before instance ids counts as this app's.
 */
function ownerCheck(instance, { takeOver = false } = {}) {
  checkInstance(instance);
  return `T="$HOME/.tether"
if [ -L "$T" ] || { [ -e "$T" ] && [ ! -d "$T" ]; }; then echo "result=unsafe"; echo "unsafeDir=~/.tether"; exit 0; fi
if [ -L "$T/state" ] || { [ -e "$T/state" ] && { [ ! -f "$T/state" ] || [ ! -r "$T/state" ]; }; }; then echo "result=unsafe"; echo "unsafeDir=~/.tether/state"; exit 0; fi
inst=$(sed -n 's/^instance=//p' "$T/state" 2>/dev/null | head -n 1)
if [ -n "$inst" ] && [ "$inst" != "${instance}" ] && [ "${takeOver ? 1 : 0}" != 1 ]; then echo "result=other"; exit 0; fi`;
}

/** Whether pid $pid is this app's runner: its command runs a runtime's runner under ~/.tether. Sets $ours. */
const OURS = `ours=no
if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
  case "$(ps -o args= -p "$pid" 2>/dev/null)" in *"$T/runtime/"*"/runner/src/index.ts"*) ours=yes;; esac
fi`;

/** The host's PATH for the runner: the login shell's entries that are plain absolute folders, then the usual extras. */
function runnerPathFor(loginPath, home, bunDir) {
  const out = [];
  const seen = new Set();
  const extra = ['.bun/bin', '.local/bin', '.npm-global/bin', 'bin'].map((p) => `${home}/${p}`);
  for (const p of [...String(loginPath || '').split(':'), ...extra, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', bunDir]) {
    if (!p || !remotePath(p) || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out.join(':');
}

const SHA_CMD = `
case "$sha" in
  sha256sum) actual=$(sha256sum "$1" 2>/dev/null | cut -d' ' -f1);;
  shasum) actual=$(shasum -a 256 "$1" 2>/dev/null | cut -d' ' -f1);;
  *) actual=$(openssl dgst -sha256 "$1" 2>/dev/null | sed 's/.*= *//');;
esac`;
const shaFunction = `sha=
if command -v sha256sum >/dev/null 2>&1; then sha=sha256sum; elif command -v shasum >/dev/null 2>&1; then sha=shasum; fi
sha256() {${SHA_CMD}
  printf '%s' "$actual"
}`;

/** The folders the app uses under ~/.tether (the runner's config, data and tmux folders among them). */
const TETHER_DIRS = ['bun', 'runtime', 'config', 'data', 'tmux', 'run', 'logs'];

/**
 * ~/.tether and each folder the app uses in it, checked BEFORE anything is changed, written or
 * removed there: each must be a real folder (never a symbolic link, which chmod, rm and > would
 * follow; never a file) owned by this account, else the script stops with
 *   result=unsafe   unsafeDir=<path>   (a link or not a folder)
 *   result=foreign  unsafeDir=<path>   (another user's)
 * Missing ones are made, and all are closed to other users (700). Defines $T. Fails closed.
 */
function prepareDirs(dirs) {
  return `
umask 077
T="$HOME/.tether"
tether_dir() {
  p="$HOME/$1"
  if [ -L "$p" ] || { [ -e "$p" ] && [ ! -d "$p" ]; }; then echo "result=unsafe"; echo "unsafeDir=~/$1"; exit 0; fi
  [ -d "$p" ] || mkdir "$p" 2>/dev/null || { echo "result=failed"; echo "unsafeDir=~/$1"; exit 0; }
  if [ -L "$p" ] || [ ! -d "$p" ]; then echo "result=unsafe"; echo "unsafeDir=~/$1"; exit 0; fi
  if [ "$(ls -ldn "$p" | awk '{print $3}')" != "$(id -u)" ]; then echo "result=foreign"; echo "unsafeDir=~/$1"; exit 0; fi
  chmod 700 "$p"
}
tether_dir .tether
for d in ${dirs.join(' ')}; do tether_dir ".tether/$d"; done
`;
}
const PREPARE = prepareDirs(TETHER_DIRS);
/** A guest's folders: only ~/.tether and ~/.tether/run (its socket), with the same checks. */
const GUEST_PREPARE = prepareDirs(['run']);

/** `sh -s -- <version>`: receives Bun on stdin into ~/.tether/bun/<version>/bun.partial. */
// The version's folder must be a real folder; the upload is written with noclobber (set -C) after
// removing any old one, so it never follows a link. (prepareFolder checked ~/.tether/bun just before.)
const bunUploadCommand = (version) => `sh -c 'umask 077 && d="$HOME/.tether/bun/$1" && { [ ! -L "$d" ] || exit 3; } && { [ -d "$d" ] || mkdir "$d"; } && [ ! -L "$d" ] && rm -f "$d/bun.partial" && set -C && cat > "$d/bun.partial"' tether-upload ${checkVersion(version)}`;

/** `sh -s -- <version> <sha256>`: checks the uploaded Bun and puts it in place. */
function bunFinalizeScript(instance, { takeOver = false } = {}) {
  return `${ownerCheck(instance, { takeOver })}
${PREPARE}
version=$1; expected=$2
d="$T/bun/$version"; p="$d/bun.partial"
${shaFunction}
if [ -z "$sha" ] && ! command -v openssl >/dev/null 2>&1; then rm -f "$p"; echo "result=nosha"; exit 0; fi
actual=$(sha256 "$p")
if [ "$actual" != "$expected" ]; then rm -f "$p"; echo "result=checksum"; exit 0; fi
chmod 700 "$p" && mv -f "$p" "$d/bun" || { echo "result=failed"; exit 0; }
got=$("$d/bun" --version 2>/dev/null | head -n 1)
if [ "$got" != "$version" ]; then echo "result=wontrun"; echo "got=$got"; exit 0; fi
echo "result=ok"; echo "bun=$d/bun"
`;
}

/** Receives the runtime archive on stdin into ~/.tether/runtime/<id>.tar.gz.partial. */
const runtimeUploadCommand = (id) => `sh -c 'umask 077 && r="$HOME/.tether/runtime" && [ -d "$r" ] && [ ! -L "$r" ] && rm -f "$r/$1.tar.gz.partial" && set -C && cat > "$r/$1.tar.gz.partial"' tether-upload ${checkId(id)}`;

/**
 * `sh -s -- <id> <sha256> <bun>`: checks the archive, unpacks it to runtime/<id>.tmp, runs
 * `bun install --frozen-lockfile` in runner/ there, then renames it into place with a .complete
 * marker, so a half install is never used. A failed install prints the end of its log.
 */
function runtimeFinalizeScript(instance, { takeOver = false } = {}) {
  return `${ownerCheck(instance, { takeOver })}
${PREPARE}
id=$1; expected=$2; bun=$3
R="$T/runtime"; a="$R/$id.tar.gz.partial"; tmp="$R/$id.tmp"
${shaFunction}
actual=$(sha256 "$a")
if [ "$actual" != "$expected" ]; then rm -f "$a"; echo "result=checksum"; exit 0; fi
rm -rf "$tmp" && mkdir -p "$tmp" && tar -xzf "$a" -C "$tmp" 2>/dev/null || { rm -rf "$tmp" "$a"; echo "result=unpack"; exit 0; }
rm -f "$a"
log="$T/logs/install.log"
echo "== $(date) bun install for $id" >> "$log"
if ! (cd "$tmp/runner" && "$bun" install --frozen-lockfile --production) >> "$log" 2>&1; then
  echo "result=install"; tail -n 15 "$log" | sed 's/^/log=/'; rm -rf "$tmp"; exit 0
fi
date > "$tmp/.complete"
rm -rf "$R/$id" && mv "$tmp" "$R/$id" || { echo "result=failed"; exit 0; }
# Older runtimes go, except the one the state file names (it may still run until the restart).
cur=$(sed -n 's/^runtime=//p' "$T/state" 2>/dev/null | head -n 1)
for old in "$R"/*; do
  n=$(basename "$old")
  [ "$n" = "$id" ] || [ "$n" = "$cur" ] || rm -rf "$old"
done
echo "result=ok"
`;
}

/**
 * Writes endpoint.json (the runner's TETHER_URL_FILE, with its token), sent as this script on
 * stdin (never in an argument): after the folder checks, into a new mode 600 file made by mktemp
 * (O_EXCL: never through a link), then renamed over the old one (a rename replaces a link, never
 * follows it). Atomic: the runner never reads half a file.
 */
function endpointScript(endpoint, instance) {
  const json = JSON.stringify(endpoint);
  if (/[\0-\x1f\x7f']/u.test(json)) throw new Error('invalid endpoint');
  return `${ownerCheck(instance)}
${PREPARE}
e="$T/config/endpoint.json"
if [ -d "$e" ] && [ ! -L "$e" ]; then echo "result=unsafe"; echo "unsafeDir=~/.tether/config/endpoint.json"; exit 0; fi
tmp=$(mktemp "$T/config/endpoint.XXXXXX") || { echo "result=failed"; exit 0; }
printf '%s\n' '${json}' > "$tmp" && chmod 600 "$tmp" && mv -f "$tmp" "$e" || { rm -f "$tmp"; echo "result=failed"; exit 0; }
echo "result=ok"
`;
}

/**
 * The runner's environment on the host (runner.env): the separation rule, and test knobs. No secret.
 * `upstreams`: it takes more than one app (TETHER_UPSTREAMS_DIR=1, ~/.tether/config/upstreams.d),
 * for a host moved to Foliation (its cloud.json there); kept once a host has it.
 */
function runnerEnvFor({ home, runnerId, path, upstreams = false, extra = {} }) {
  checkHome(home);
  checkRunnerId(runnerId);
  const T = `${home}/.tether`;
  const env = {
    HOME: home,
    PATH: path,
    LANG: 'C.UTF-8',
    TETHER_DESKTOP_RUNNER: '1',
    TETHER_URL_FILE: `${T}/config/endpoint.json`,
    TETHER_RUNNER_ID: runnerId,
    TETHER_CONFIG_DIR: `${T}/config`,
    TETHER_DATA_DIR: `${T}/data`,
    TETHER_TMUX_SOCKET: TMUX_SOCKET,
    TMUX_TMPDIR: `${T}/tmux`,
    ...(upstreams ? { TETHER_UPSTREAMS_DIR: '1' } : {}),
  };
  for (const [k, v] of Object.entries(extra)) {
    if (/^TETHER_(FAKE|TEST)_[A-Z0-9_]{1,40}$/u.test(k) && typeof v === 'string' && /^[A-Za-z0-9_.,:/=@+-]{0,200}$/u.test(v)) env[k] = v;
  }
  return env;
}

/**
 * `sh -s -- <mode>`: writes runner.env, runner.sh, runner.json (first time), the state file and the
 * service definition, then (re)starts the runner. Prints result=ok, or result=failed with the end
 * of its log. Every value is checked; the env values are single-quoted.
 */
function installServiceScript({ home, runtimeId, bun, mode, runnerId, name, env, instance, takeOver = false }) {
  checkHome(home);
  checkInstance(instance);
  checkId(runtimeId);
  checkBun(bun);
  checkMode(mode);
  checkRunnerId(runnerId);
  const T = `${home}/.tether`;
  const envText = Object.entries(env)
    .map(([k, v]) => {
      if (!/^[A-Z][A-Z0-9_]{0,63}$/u.test(k) || /[\0-\x1f\x7f]/u.test(v)) throw new Error(`invalid variable ${k}`);
      return `${k}=${q(v)}`;
    })
    .join('\n');
  const runnerJson = JSON.stringify({ runnerId, name: String(name || '').replace(/[^\x20-\x7e]/gu, '').slice(0, 60) || runnerId });
  const delim = `TETHER_EOF_${createHash('sha256').update(envText + runnerJson).digest('hex').slice(0, 16)}`;
  // Ownership again, right before any write or restart: another computer may have taken the host
  // over since this setup's probe. Only a Take over (this invocation) replaces another's install.
  return `${ownerCheck(instance, { takeOver })}
${PREPARE}
mode=$1
cat > "$T/runner.env" <<'${delim}'
${envText}
${delim}
chmod 600 "$T/runner.env"
cat > "$T/runner.sh" <<'${delim}'
#!/bin/sh
# Tether desktop app: this host's runner. Written by the Tether app (Update runner rewrites it).
set -a
. "${T}/runner.env"
set +a
# Its folders must still be real folders of this account (never links): else it doesn't start.
for d in "${T}" "${T}/tmux" "${T}/run" "${T}/config" "${T}/data"; do
  if [ -L "$d" ] || [ ! -d "$d" ] || [ "$(ls -ldn "$d" | awk '{print $3}')" != "$(id -u)" ]; then echo "tether: $d is not a folder of this account; not starting" >&2; exit 1; fi
done
chmod 700 "${T}/tmux" "${T}/run"
(umask 077; rm -f "${T}/runner.pid"; set -C; echo $$ > "${T}/runner.pid")
cd "${T}/runtime/${runtimeId}/runner" || exit 1
# By its absolute path, so the app knows its own runner from any other process (host-scripts.cjs OURS).
exec "${bun}" "${T}/runtime/${runtimeId}/runner/src/index.ts"
${delim}
chmod 700 "$T/runner.sh"
[ -f "$T/config/runner.json" ] || { printf '%s\\n' ${q(runnerJson)} > "$T/config/runner.json"; chmod 600 "$T/config/runner.json"; }
printf 'runtime=%s\\nbun=%s\\nmode=%s\\nrunnerId=%s\\ninstance=%s\\n' ${q(runtimeId)} ${q(bun)} "$mode" ${q(runnerId)} ${q(instance)} > "$T/state"
${stopScript()}
log="$T/logs/runner.log"
case "$mode" in
systemd)
  u="$HOME/.config/systemd/user"; mkdir -p "$u"
  cat > "$u/${UNIT}" <<'${delim}'
# Tether desktop app: this host's runner. Written by the Tether app; "Remove host" removes it.
[Unit]
Description=Tether desktop runner

[Service]
Type=simple
ExecStart=/bin/sh ${T}/runner.sh
Restart=always
RestartSec=3
KillMode=mixed
TimeoutStopSec=20
StandardOutput=append:${T}/logs/runner.log
StandardError=append:${T}/logs/runner.log

[Install]
WantedBy=default.target
${delim}
  systemctl --user daemon-reload && systemctl --user enable ${UNIT} >/dev/null 2>&1 && systemctl --user restart ${UNIT} || { echo "result=failed"; exit 0; }
  ;;
launchd)
  a="$HOME/Library/LaunchAgents"; mkdir -p "$a"
  cat > "$a/${LABEL}.plist" <<'${delim}'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LABEL}</string>
	<key>ProgramArguments</key>
	<array>
		<string>/bin/sh</string>
		<string>${T}/runner.sh</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>StandardOutPath</key>
	<string>${T}/logs/runner.log</string>
	<key>StandardErrorPath</key>
	<string>${T}/logs/runner.log</string>
</dict>
</plist>
${delim}
  launchctl bootstrap "gui/$(id -u)" "$a/${LABEL}.plist" 2>/dev/null || launchctl bootstrap "user/$(id -u)" "$a/${LABEL}.plist" || { echo "result=failed"; exit 0; }
  ;;
detached)
  if command -v setsid >/dev/null 2>&1; then nohup setsid /bin/sh "$T/runner.sh" >> "$log" 2>&1 < /dev/null &
  else nohup /bin/sh "$T/runner.sh" >> "$log" 2>&1 < /dev/null & fi
  ;;
esac
sleep 2
${statusScript()}
if [ "$running" = yes ]; then echo "result=ok"; else echo "result=failed"; tail -n 20 "$log" 2>/dev/null | sed 's/^/log=/'; fi
`;
}

/** Sets $running (yes/no) for the mode in $mode. */
function statusScript() {
  return `running=no
case "$mode" in
systemd) systemctl --user is-active --quiet ${UNIT} 2>/dev/null && running=yes;;
launchd) launchctl print "gui/$(id -u)/${LABEL}" 2>/dev/null | grep -q 'state = running' && running=yes
  [ "$running" = yes ] || { launchctl print "user/$(id -u)/${LABEL}" 2>/dev/null | grep -q 'state = running' && running=yes; };;
*) pid=$(cat "$T/runner.pid" 2>/dev/null)
  ${OURS.replace(/\n/gu, '\n  ')}
  running=$ours;;
esac`;
}

/** Stops the runner however it was started (the state file's mode, else every way), leaving its definition. */
function stopScript() {
  return `old=$(sed -n 's/^mode=//p' "$T/state" 2>/dev/null | head -n 1)
if command -v systemctl >/dev/null 2>&1; then systemctl --user stop ${UNIT} >/dev/null 2>&1; fi
if [ "$(uname -s)" = Darwin ]; then launchctl bootout "gui/$(id -u)/${LABEL}" >/dev/null 2>&1; launchctl bootout "user/$(id -u)/${LABEL}" >/dev/null 2>&1; fi
pid=$(cat "$T/runner.pid" 2>/dev/null)
${OURS}
if [ "$ours" = yes ]; then
  kill -TERM "$pid" 2>/dev/null; i=0
  while kill -0 "$pid" 2>/dev/null && [ $i -lt 40 ]; do sleep 0.5; i=$((i+1)); done
  kill -KILL "$pid" 2>/dev/null
fi`;
}

/**
 * Is the runner running? Starts it when it isn't (the host rebooted, a detached runner died).
 * `clear`: removes a stale tunnel socket. Not when another computer's Tether set the host up
 * (result=other, checked before anything is made or changed).
 */
function ensureScript(instance, { clear = false } = {}) {
  return `${ownerCheck(instance)}
[ -f "$T/state" ] || { echo "result=missing"; exit 0; }
${PREPARE}
mode=$(sed -n 's/^mode=//p' "$T/state" | head -n 1)
${statusScript()}
if [ "$running" != yes ]; then
  log="$T/logs/runner.log"
  case "$mode" in
  systemd) systemctl --user start ${UNIT} >/dev/null 2>&1;;
  launchd) launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/${LABEL}.plist" >/dev/null 2>&1 || launchctl bootstrap "user/$(id -u)" "$HOME/Library/LaunchAgents/${LABEL}.plist" >/dev/null 2>&1;;
  *) if command -v setsid >/dev/null 2>&1; then nohup setsid /bin/sh "$T/runner.sh" >> "$log" 2>&1 < /dev/null &
     else nohup /bin/sh "$T/runner.sh" >> "$log" 2>&1 < /dev/null & fi;;
  esac
  sleep 1
  ${statusScript().replace(/\n/gu, '\n  ')}
  echo "started=yes"
fi
echo "running=$running"
${clear ? `# Only before the app starts its tunnel: no tunnel of this app is up then, so a socket left there
# is stale, and sshd would refuse to bind over it. (A setup check leaves a live one alone.)
[ -S "$T/run/app.sock" ] && rm -f "$T/run/app.sock"` : ''}
echo "result=ok"
`;
}

/** What the app makes in ~/.tether: these go on Remove, and nothing else there. */
const APP_ENTRIES = [...TETHER_DIRS, 'runner.env', 'runner.sh', 'state', 'runner.pid'];

/**
 * Stops the runner and removes what the app put on the host: its service definition (systemd unit,
 * LaunchAgent), its tmux server, and its own entries in ~/.tether (APP_ENTRIES), never anything else
 * there; ~/.tether itself only if that leaves it empty. The service definition goes even when
 * ~/.tether is already gone. Then checks all of it is gone: result=ok, or result=failed with each
 * leftover. Not when another computer's Tether set the host up (result=other, before any change).
 */
function removeScript(instance) {
  return `${ownerCheck(instance)}
${stopScript()}
u="$HOME/.config/systemd/user/${UNIT}"
w="$HOME/.config/systemd/user/default.target.wants/${UNIT}"
a="$HOME/Library/LaunchAgents/${LABEL}.plist"
if command -v systemctl >/dev/null 2>&1; then systemctl --user disable ${UNIT} >/dev/null 2>&1; fi
# Also the enablement link, which disable leaves when the user manager can't be reached.
rm -f "$u" "$w" "$a" 2>/dev/null
if command -v systemctl >/dev/null 2>&1; then systemctl --user daemon-reload >/dev/null 2>&1; fi
left=no
for f in "$u" "$w" "$a"; do
  if [ -e "$f" ] || [ -L "$f" ]; then echo "left=$(echo "$f" | sed "s|^$HOME|~|")"; left=yes; fi
done
if [ -d "$T" ]; then
  # The runner's own tmux server (its private socket), and the terminals in it.
  [ -d "$T/tmux" ] && [ ! -L "$T/tmux" ] && command -v tmux >/dev/null 2>&1 && TMUX_TMPDIR="$T/tmux" tmux -L ${TMUX_SOCKET} kill-server >/dev/null 2>&1
  # rm never follows a link it removes, nor one inside a folder it removes.
  for e in ${APP_ENTRIES.join(' ')}; do rm -rf "$T/$e" 2>/dev/null; done
  for e in ${APP_ENTRIES.join(' ')}; do
    if [ -e "$T/$e" ] || [ -L "$T/$e" ]; then echo "left=~/.tether/$e"; left=yes; fi
  done
fi
[ "$left" = yes ] && { echo "result=failed"; exit 0; }
[ -d "$T" ] && rmdir "$T" 2>/dev/null
echo "result=ok"
`;
}

// ---- guest mode: the runner already on the host ---------------------------------------------

/** A guest's endpoint file's name in the runner's upstreams folder. */
const guestFileName = (instance) => `desktop-${checkGuestInstance(instance)}.json`;
/** A guest's socket on the host: its own, per app instance, so several computers never share one. */
const guestSocket = (home, instance) => `${checkHome(home)}/.tether/run/${checkGuestInstance(instance)}.sock`;

/** Is $pid a runner (the discovery file's pid, alive and running an index.ts)? Sets $alive. Sends no signal. */
const ALIVE = `alive=no
if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then case "$(ps -o args= -p "$pid" 2>/dev/null)" in *index.ts*) alive=yes;; esac; fi`;

/**
 * With $U set, the runner's upstreams folder, resolved once: $R is its real path (`cd -P`, so a
 * linked folder above it is followed once, here, and never again). Every folder from / down to $R
 * must be a real folder owned by root or this account and not writable by group or others (a
 * root-owned sticky folder such as /tmp excepted: others can't rename or remove what's in it; and
 * group-writable only through this account's private group), and $R itself this account's with
 * mode 700 (any mode with $any_mode). $U itself may not be a link (the runner refuses one too).
 * Else the script stops: result=upstreams_unsafe with why=link|owner|mode|parent. Read only.
 */
const UPSTREAMS_RESOLVE = `me=$(id -u)
unsafe() { echo "result=upstreams_unsafe"; echo "why=$1"; [ -n "$2" ] && echo "mode=$2"; exit 0; }
if [ -L "$U" ] || [ ! -d "$U" ]; then unsafe link; fi
R=$(cd -P -- "$U" 2>/dev/null && pwd -P) || unsafe link
case "$R" in /*) ;; *) unsafe link;; esac
# This account's own group (a user private group: named after it, nobody else in it), whose
# write bit lets nobody else in (umask 002 systems make folders that way).
mygid=$(id -g); private=
if [ "$(id -gn 2>/dev/null)" = "$(id -un 2>/dev/null)" ] && command -v getent >/dev/null 2>&1; then
  case "$(getent group "$mygid" 2>/dev/null | cut -d: -f4)" in ""|"$(id -un)") private=yes;; esac
  [ -n "$(getent passwd 2>/dev/null | awk -F: -v g="$mygid" -v u="$(id -un)" '$4 == g && $1 != u' | head -n 1)" ] && private=
fi
# One folder on the way: a real folder, root's or this account's, that nobody else may change.
above() {
  if [ -L "$1" ] || [ ! -d "$1" ]; then unsafe parent; fi
  set -- $(ls -ldn "$1" 2>/dev/null)
  if [ "$3" != "$me" ] && [ "$3" != 0 ]; then unsafe parent; fi
  case "$1" in ?????????[tT]*) [ "$3" = 0 ] && return 0;; esac
  case "$1" in ????????w*) unsafe parent;; esac
  case "$1" in ?????w*) [ -n "$private" ] && [ "$4" = "$mygid" ] || unsafe parent;; esac
}
# The folder itself: this account's, and (unless $any_mode) mode 700.
own_folder() {
  if [ -L "$1" ] || [ ! -d "$1" ]; then unsafe link; fi
  set -- $(ls -ldn "$1" 2>/dev/null)
  if [ "$3" != "$me" ]; then unsafe owner; fi
  [ -n "$any_mode" ] && return 0
  case "$1" in drwx------|drwx------.|drwx------@|drwx------+) ;; *) unsafe mode "$1";; esac
}
# Every folder from / to $R's parent, then $R.
chain() {
  rest=\${R#/}; c=
  above /
  while [ -n "$rest" ]; do
    part=\${rest%%/*}
    case "$rest" in */*) rest=\${rest#*/};; *) rest=;; esac
    c="$c/$part"
    [ -n "$rest" ] && above "$c"
  done
  own_folder "$R"
}
chain`;

/**
 * Into the folder checked by UPSTREAMS_RESOLVE, to work there by relative names only: \`cd -P $R\`,
 * then \`here\`: the folder this shell is in must be $R (pwd -P, the same inode) and $R must still
 * pass the checks. Called again right before a rename: if the folder was moved or replaced
 * meanwhile, the script stops (result=upstreams_unsafe, why=changed) after running $cleanup.
 */
const UPSTREAMS_ENTER = `cd -P -- "$R" 2>/dev/null || unsafe changed
cleanup=:
here() {
  if [ "$(pwd -P 2>/dev/null)" != "$R" ]; then eval "$cleanup"; unsafe changed; fi
  case "$(chain)" in *result=*) eval "$cleanup"; unsafe changed;; esac
  set -- $(ls -ldin . 2>/dev/null); a=$1
  set -- $(ls -ldin "$R" 2>/dev/null)
  [ -n "$a" ] && [ "$a" = "$1" ] || { eval "$cleanup"; unsafe changed; }
}
here`;

/**
 * With $id and $U set: the runner's discovery file must still be there and name $U as its
 * upstreams folder, and $U must pass UPSTREAMS_RESOLVE, else the script stops (result=nodiscovery,
 * notnamed, upstreams_unsafe with why=link|owner|mode|parent). Read only.
 */
const UPSTREAMS_CHECK = `set -f
d="$HOME/${DISCOVERY_DIR}/$id.json"
if [ -L "$d" ] || [ ! -f "$d" ]; then echo "result=nodiscovery"; exit 0; fi
named=$(sed -n 's/^ *"upstreamsDir": *"\\([^"]*\\)".*/\\1/p' "$d" 2>/dev/null | head -n 1)
if [ "$named" != "$U" ]; then echo "result=notnamed"; exit 0; fi
${UPSTREAMS_RESOLVE}`;

/**
 * `sh -s -- <runner id> <upstreams folder>`: joins the runner already on the host. After the checks
 * (UPSTREAMS_CHECK for the runner's folder, read only, then GUEST_PREPARE for ~/.tether/run), it
 * goes into that folder (UPSTREAMS_ENTER) and, by relative names only, writes this app's endpoint
 * file through mktemp (O_EXCL, never through a link; its name doesn't end in .json, so the runner
 * skips it), chmod 600, checks the folder again and renames it into place. A folder moved or
 * replaced meanwhile gets nothing (the temp file goes; why=changed). The token travels in this
 * script on stdin only. Writes nothing else in the runner's folders.
 */
function joinScript({ instance, endpoint }) {
  const name = guestFileName(instance);
  const json = JSON.stringify(endpoint);
  if (/[\0-\x1f\x7f']/u.test(json)) throw new Error('invalid endpoint');
  return `id=$1; U=$2
${UPSTREAMS_CHECK}
${GUEST_PREPARE}
set -f
${UPSTREAMS_ENTER}
if [ -d "./${name}" ] && [ ! -L "./${name}" ]; then unsafe file; fi
tmp=$(mktemp "./${name.replace(/\.json$/u, '')}.tmp.XXXXXX") || { echo "result=failed"; exit 0; }
cleanup='rm -f "$tmp"'
printf '%s\\n' '${json}' > "$tmp" && chmod 600 "$tmp" || { rm -f "$tmp"; echo "result=failed"; exit 0; }
here
# A link at the name (to a folder, say) would take the file elsewhere: it goes first.
if [ -L "./${name}" ]; then rm -f "./${name}"; fi
mv -f "$tmp" "./${name}" || { rm -f "$tmp"; echo "result=failed"; exit 0; }
echo "result=ok"
`;
}

/**
 * `sh -s -- <runner id> <upstreams folder> <service or ->`: the guest's check before each connect,
 * CHECK ONLY: whether the runner runs (its discovery file's pid), whether this app's file is still
 * in its folder, and whether its service is active. Starts nothing. `clear`: removes this app's own
 * stale socket (only before its tunnel starts, when none of its tunnels is up).
 */
function guestCheckScript(instance, { clear = false } = {}) {
  const name = guestFileName(instance);
  return `id=$1; U=$2; svc=$3
set -f
d="$HOME/${DISCOVERY_DIR}/$id.json"
pid=
if [ -f "$d" ] && [ ! -L "$d" ]; then echo "discovery=yes"; pid=$(sed -n 's/^ *"pid": *\\([0-9][0-9]*\\).*/\\1/p' "$d" 2>/dev/null | head -n 1); fi
${ALIVE}
echo "running=$alive"
if [ -f "$U/${name}" ] && [ ! -L "$U/${name}" ]; then echo "joined=yes"; fi
if [ "$svc" != - ] && command -v systemctl >/dev/null 2>&1 && systemctl --user is-active --quiet "$svc" 2>/dev/null; then echo "serviceActive=yes"; fi
${clear ? `R="$HOME/.tether/run"
if [ -d "$R" ] && [ ! -L "$R" ] && [ -S "$R/${checkGuestInstance(instance)}.sock" ]; then rm -f "$R/${instance}.sock"; fi` : ''}
echo "result=ok"
`;
}

/**
 * `sh -s -- <upstreams folder>`: Remove for a guest. Deletes this app's endpoint file (and a temp
 * file of its own a failed join may have left) from the runner's folder and its own socket; then
 * ~/.tether/run and ~/.tether, only if empty and no install of the app's own is there (a state
 * file). Never anything else: the runner, its service and its other files stay as they are, and it
 * stops dialing at its next folder scan. A folder that is a link or someone else's is left alone
 * (result=upstreams_unsafe). Prints result=ok, or result=failed with what's left.
 */
function leaveScript(instance) {
  const name = guestFileName(instance);
  const sock = `${checkGuestInstance(instance)}.sock`;
  return `U=$1
left=no
set -f
if [ -e "$U" ] || [ -L "$U" ]; then
  # Its file goes even from a folder others may read (taking the token away is the point).
  any_mode=yes
${UPSTREAMS_RESOLVE}
${UPSTREAMS_ENTER}
  set +f
  rm -f "./${name}" "./${name.replace(/\.json$/u, '')}".tmp.* 2>/dev/null
  if [ -e "./${name}" ] || [ -L "./${name}" ]; then echo "left=$U/${name}"; left=yes; fi
fi
set +f
T="$HOME/.tether"; R="$T/run"
if [ -d "$R" ] && [ ! -L "$R" ]; then
  rm -f "$R/${sock}" 2>/dev/null
  if [ -e "$R/${sock}" ] || [ -L "$R/${sock}" ]; then echo "left=~/.tether/run/${sock}"; left=yes; fi
  [ -e "$T/state" ] || rmdir "$R" 2>/dev/null
fi
[ -d "$T" ] && [ ! -L "$T" ] && [ ! -e "$T/state" ] && rmdir "$T" 2>/dev/null
[ "$left" = yes ] && { echo "result=failed"; exit 0; }
echo "result=ok"
`;
}

/**
 * Switching a host this app set up (own mode) to the runner already there: stops THIS APP's runner
 * and removes its service definition (the same as Remove does), but keeps every file in ~/.tether
 * (its settings, keys and data stay for you, or a merge). Only when this computer's Tether set it up
 * (result=other otherwise, before any change); result=ok with none=yes when nothing is installed.
 */
function retireOwnScript(instance) {
  return `${ownerCheck(instance)}
[ -f "$T/state" ] || { echo "none=yes"; echo "result=ok"; exit 0; }
${stopScript()}
# Its own tmux server (the private socket) and the terminals and agent TUIs in it: they outlive the
# runner by design, so after a Switch nothing would manage them.
[ -d "$T/tmux" ] && [ ! -L "$T/tmux" ] && command -v tmux >/dev/null 2>&1 && TMUX_TMPDIR="$T/tmux" tmux -L ${TMUX_SOCKET} kill-server >/dev/null 2>&1
u="$HOME/.config/systemd/user/${UNIT}"
w="$HOME/.config/systemd/user/default.target.wants/${UNIT}"
a="$HOME/Library/LaunchAgents/${LABEL}.plist"
if command -v systemctl >/dev/null 2>&1; then systemctl --user disable ${UNIT} >/dev/null 2>&1; fi
rm -f "$u" "$w" "$a" "$T/runner.pid" 2>/dev/null
if command -v systemctl >/dev/null 2>&1; then systemctl --user daemon-reload >/dev/null 2>&1; fi
for f in "$u" "$w" "$a"; do
  if [ -e "$f" ] || [ -L "$f" ]; then echo "left=$(echo "$f" | sed "s|^$HOME|~|")"; echo "result=failed"; exit 0; fi
done
echo "result=ok"
`;
}

// ---- own mode on Foliation: this app's runner also dials the web app ---------------------------

/** The web app's file in this app's runner's upstreams folder on a host (beside the Mac's own name for it). */
const CLOUD_FILE = 'cloud.json';
/** That folder: TETHER_UPSTREAMS_DIR=1 under the runner's TETHER_CONFIG_DIR. */
const ownUpstreamsDir = (home) => `${checkHome(home)}/.tether/config/upstreams.d`;

/**
 * `sh -s -- <runner id> <upstreams folder>`: puts the web app's file (a Foliation service token named
 * after the runner's id) in THIS APP's runner's upstreams folder, for an own-mode host moved to
 * Foliation. Only when this computer's Tether set the host up (ownerCheck, read only, first), and only
 * once that runner says it takes more than one app (UPSTREAMS_CHECK: its discovery file names that
 * folder, and every folder on the way is safe). Then, by relative names only: mktemp (O_EXCL; its name
 * doesn't end in .json, so the runner skips it), chmod 600, the folder checked again, renamed into
 * place. The token travels in this script on stdin only. Starts, stops and restarts nothing: the
 * runner reads its folder every 5 s.
 */
function cloudUpstreamScript({ instance, endpoint }) {
  const json = JSON.stringify(endpoint);
  if (/[\0-\x1f\x7f']/u.test(json)) throw new Error('invalid endpoint');
  const stem = CLOUD_FILE.replace(/\.json$/u, '');
  return `${ownerCheck(instance)}
[ -f "$T/state" ] || { echo "result=missing"; exit 0; }
id=$1; U=$2
${UPSTREAMS_CHECK}
set -f
${UPSTREAMS_ENTER}
if [ -d "./${CLOUD_FILE}" ] && [ ! -L "./${CLOUD_FILE}" ]; then unsafe file; fi
tmp=$(mktemp "./${stem}.tmp.XXXXXX") || { echo "result=failed"; exit 0; }
cleanup='rm -f "$tmp"'
printf '%s\\n' '${json}' > "$tmp" && chmod 600 "$tmp" || { rm -f "$tmp"; echo "result=failed"; exit 0; }
here
if [ -L "./${CLOUD_FILE}" ]; then rm -f "./${CLOUD_FILE}"; fi
mv -f "$tmp" "./${CLOUD_FILE}" || { rm -f "$tmp"; echo "result=failed"; exit 0; }
echo "result=ok"
`;
}

/**
 * `sh -s -- <upstreams folder>`: takes an own-mode host off the web app: the web app's file (and a
 * temp file of its own a failed write may have left) goes from this app's runner's folder. Only when
 * this computer's Tether set the host up. The runner leaves the web app at its next folder scan;
 * nothing is started, stopped or restarted. result=ok (also when the file or folder is gone already),
 * or result=failed with what's left.
 */
function cloudLeaveScript(instance) {
  const stem = CLOUD_FILE.replace(/\.json$/u, '');
  return `${ownerCheck(instance)}
U=$1
set -f
if [ -e "$U" ] || [ -L "$U" ]; then
  # Its file goes even from a folder others may read (taking the token away is the point).
  any_mode=yes
${UPSTREAMS_RESOLVE}
${UPSTREAMS_ENTER}
  set +f
  rm -f "./${CLOUD_FILE}" "./${stem}".tmp.* 2>/dev/null
  if [ -e "./${CLOUD_FILE}" ] || [ -L "./${CLOUD_FILE}" ]; then echo "left=$U/${CLOUD_FILE}"; echo "result=failed"; exit 0; fi
fi
echo "result=ok"
`;
}

/** `sh -s`: the runner's log's end. */
const LOG_SCRIPT = `tail -n 30 "$HOME/.tether/logs/runner.log" 2>/dev/null | sed 's/^/log=/'`;

/** Asks logind, without a password prompt, to keep the user's processes after logout (Railyard's). */
const LINGER_SCRIPT = `
echo "user=$(id -un 2>/dev/null)"
echo "uid=$(id -u 2>/dev/null)"
loginctl --no-ask-password enable-linger </dev/null >/dev/null 2>&1; echo "code=$?"
echo "linger=$(loginctl show-user "$(id -u)" --property=Linger --value 2>/dev/null)"
`;

// ---- the runtime archive ------------------------------------------------------------------

/** Whether a runtime path is left out of the upload: node_modules, tests, fixtures (as scripts/build-runtime.mjs). */
function leftOut(rel) {
  const parts = rel.split('/');
  if (parts.some((p) => p === 'node_modules' || p === 'fixtures' || p === 'testdata' || p === '__snapshots__' || p.startsWith('.'))) return true;
  const base = parts.at(-1);
  return /\.test\.tsx?$/u.test(base) || base === 'testSink.ts';
}

/** The files the host gets, as [relative path, absolute path]: runner/ (sources and package files) and shared/. */
function runtimeFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const abs = join(dir, e.name);
      const rel = relative(root, abs);
      if (leftOut(rel)) continue;
      if (e.isDirectory()) walk(abs);
      else if (e.isFile()) out.push([rel, abs]);
    }
  };
  for (const f of ['package.json', 'bun.lock', 'tsconfig.json']) {
    const abs = join(root, 'runner', f);
    try {
      if (statSync(abs).isFile()) out.push([`runner/${f}`, abs]);
    } catch {}
  }
  walk(join(root, 'runner', 'src'));
  walk(join(root, 'shared'));
  return out.filter(([rel]) => rel !== 'shared/bun.lock');
}

/** One ustar header (a long path is split into prefix and name). */
function tarHeader(path, size, mode, mtime) {
  const h = Buffer.alloc(512);
  let name = path;
  let prefix = '';
  if (Buffer.byteLength(path) > 100) {
    const cut = path.lastIndexOf('/', 155);
    if (cut <= 0 || Buffer.byteLength(path.slice(cut + 1)) > 100) throw new Error(`path too long for the archive: ${path}`);
    prefix = path.slice(0, cut);
    name = path.slice(cut + 1);
  }
  const put = (s, off, len) => h.write(s, off, len, 'utf8');
  const oct = (n, len) => `${n.toString(8).padStart(len - 1, '0')}\0`;
  put(name, 0, 100);
  put(oct(mode, 8), 100, 8);
  put(oct(0, 8), 108, 8);
  put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12);
  put(oct(mtime, 12), 136, 12);
  h.fill(' ', 148, 156);
  put('0', 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  put(prefix, 345, 155);
  let sum = 0;
  for (const b of h) sum += b;
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return h;
}

// A fixed time for every file, so the same sources make the same archive (and the same id).
const ARCHIVE_MTIME = 1_767_225_600; // 2026-01-01

/** The runtime upload: a gzipped tar of runtimeFiles, its SHA-256, and a content hash. Deterministic. */
function runtimeArchive(root) {
  const parts = [];
  const h = createHash('sha256');
  for (const [rel, abs] of runtimeFiles(root)) {
    const data = readFileSync(abs);
    h.update(rel).update('\0').update(data).update('\0');
    parts.push(tarHeader(rel, data.length, 0o644, ARCHIVE_MTIME), data);
    if (data.length % 512) parts.push(Buffer.alloc(512 - (data.length % 512)));
  }
  parts.push(Buffer.alloc(1024));
  const tar = gzipSync(Buffer.concat(parts), { level: 9 });
  return { data: tar, sha256: createHash('sha256').update(tar).digest('hex'), contentHash: h.digest('hex'), files: parts.length };
}

module.exports = {
  joinScript, leaveScript, guestCheckScript, retireOwnScript, guestFileName, guestSocket, GUEST_PREPARE, UPSTREAMS_CHECK, prepareDirs,
  cloudUpstreamScript, cloudLeaveScript, ownUpstreamsDir, CLOUD_FILE,
  hostRunnerId, checkHostRunnerId, checkGuestInstance, checkUpstreamsDir, checkService, HOST_RUNNER_ID_PATTERN, SERVICE_PATTERN, DISCOVERY_DIR, CLOUD_UNIT,
  UNIT, LABEL, TMUX_SOCKET, TETHER_DIRS, APP_ENTRIES, INSTANCE_PATTERN, checkInstance, PROBE_SCRIPT, PREPARE, ownerCheck, endpointScript, ensureScript, removeScript, LOG_SCRIPT, LINGER_SCRIPT,
  bunUploadCommand, bunFinalizeScript, runtimeUploadCommand, runtimeFinalizeScript, installServiceScript, runnerEnvFor, runnerPathFor,
  runtimeFiles, runtimeArchive, tarHeader, leftOut, checkHome, checkId, checkRunnerId, checkVersion, checkSha, checkMode, checkBun,
  ID_PATTERN, RUNNER_ID_PATTERN, VERSION_PATTERN,
};
