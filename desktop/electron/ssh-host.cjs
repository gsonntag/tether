// One SSH host, reached through the system `ssh` (docs/notes/desktop-plan.md, PR 4), so the user's
// ~/.ssh/config, keys, agent and known_hosts apply. Adapted from Railyard's electron/ssh-host.cjs:
// the run() helper, ssh failure messages, the host key check and trust, and sign-in help. What it
// installs is Tether's runner (host-scripts.cjs), not Railyard's relay, Pi or Node.js.

const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const os = require('node:os');
const keys = require('./host-keys.cjs');
const assist = require('./host-assist.cjs');
const { HostError, PRODUCT_NAME, SSH_OPTIONS, lines, parseKeyValues, remotePath, sshEnv, validateAlias } = require('./host-common.cjs');
const scripts = require('./host-scripts.cjs');

const CHECK_TIMEOUT_MS = 45_000;
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
const INSTALL_TIMEOUT_MS = 15 * 60_000;

/** ssh's arguments: `extra` first (they win over the app's and ssh_config's), then the alias and the command. */
function sshArgs(alias, remoteCommand, configFile, extra = []) {
  return [...extra, ...SSH_OPTIONS, ...(configFile ? ['-F', configFile] : []), '--', validateAlias(alias), remoteCommand];
}

const hostKeyChanged = (alias) =>
  new HostError(`WARNING: ${alias}'s host key has CHANGED since this computer last connected. This can mean someone is intercepting the connection. It can also mean ${alias} was reinstalled or its key was replaced. ${PRODUCT_NAME} never accepts a changed host key. Only if you know why it changed, remove the old key (the command below), then check again to compare the new key's fingerprint.`, 'host_key_changed');

/** An ssh failure as a message that says what to do. Raw ssh output is never shown. */
function sshFailure(alias, stderr) {
  const text = String(stderr);
  const problem = keys.hostKeyProblem(text);
  if (problem === 'changed') return hostKeyChanged(alias);
  if (problem === 'unknown') return new HostError(`${alias}'s host key is not trusted on this computer yet. Check its fingerprint and trust it, or run "ssh ${alias}" once in a terminal to check and accept it, then check again.`, 'host_key');
  if (/Permission denied|Too many authentication failures|no matching host key type/iu.test(text)) {
    const error = new HostError(`${alias} did not accept ${PRODUCT_NAME}'s SSH sign-in. ${PRODUCT_NAME} signs in with your SSH keys and agent only, never a password or a code.`, 'auth');
    error.methods = assist.authMethods(text);
    return error;
  }
  return new HostError(`${PRODUCT_NAME} could not reach ${alias}. Check the host name and your network, and that "ssh ${alias}" works in a terminal, then check again.`, 'unreachable');
}

/** Another computer's Tether set this host up: nothing of its is changed until this one takes over. */
const otherInstance = (alias) =>
  new HostError(`${alias} was set up by Tether on another computer, which still uses it. Nothing there is changed from here until you take over: then this computer installs its runner there and the other one can no longer connect.`, 'other_instance');

/**
 * One probe line about a runner already on the host: "<alive> <its discovery file's JSON>"
 * (runner/src/discovery.ts). Every field is checked: what isn't usable is left out, and a file
 * without a usable runner id or upstreams folder is no runner at all (null).
 */
function parseDiscovery(line) {
  const at = line.indexOf(' ');
  if (at < 0) return null;
  let d;
  try {
    d = JSON.parse(line.slice(at + 1));
  } catch {
    return null;
  }
  if (!d || typeof d !== 'object' || !scripts.hostRunnerId(d.runnerId) || !remotePath(d.upstreamsDir) || d.multiHome !== 1) return null;
  const name = typeof d.name === 'string' ? d.name.replace(/[^\x20-\x7e]/gu, '').trim().slice(0, 60) : '';
  return {
    runnerId: d.runnerId,
    name: name || d.runnerId,
    alive: line.slice(0, at) === 'yes',
    protocol: Number.isInteger(d.protocol) ? d.protocol : null,
    version: typeof d.version === 'string' && /^[0-9A-Za-z.+-]{1,40}$/u.test(d.version) ? d.version : null,
    upstreamsDir: d.upstreamsDir,
    configDir: remotePath(d.configDir) ? d.configDir : null,
    service: typeof d.service === 'string' && scripts.SERVICE_PATTERN.test(d.service) ? d.service : null,
    desktop: d.desktop === true,
  };
}

/** Bun's version as [major, minor, patch], or null. */
const bunVersion = (v) => {
  const m = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/u.exec(String(v).trim());
  return m ? m.slice(1).map(Number) : null;
};
const atLeast = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
};

class SshHost {
  /**
   * @param {{ alias: string, sshPath?: string, keyscanPath?: string, configFile?: string, env?: object }} o
   * configFile: an `ssh -F` file (TETHER_DESKTOP_SSH_CONFIG, tests only); else ssh's own configuration.
   */
  constructor({ alias, sshPath = 'ssh', keyscanPath = 'ssh-keyscan', configFile = process.env.TETHER_DESKTOP_SSH_CONFIG || undefined, env = process.env }) {
    this.alias = validateAlias(alias);
    this.sshPath = sshPath;
    this.keyscanPath = keyscanPath;
    this.configFile = configFile;
    this.env = env;
    this.runs = new Set();
    this.cancelled = false;
  }

  /**
   * Runs one remote command with `input` on stdin: { code, stdout, truncated }. ssh's own failure
   * (exit 255) is thrown as a HostError. Each run's ssh is tracked so cancel() stops it.
   */
  run(remoteCommand, input = '', timeout = CHECK_TIMEOUT_MS, maxStdout = 262_144) {
    if (this.cancelled) return Promise.reject(new HostError('Cancelled.', 'cancelled'));
    return new Promise((resolve, reject) => {
      const child = spawn(this.sshPath, sshArgs(this.alias, remoteCommand, this.configFile), { stdio: ['pipe', 'pipe', 'pipe'], env: sshEnv(this.env) });
      this.runs.add(child);
      const chunks = [];
      let size = 0;
      let truncated = false;
      let stderr = '';
      let done = false;
      const finish = (fn, v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.runs.delete(child);
        fn(v);
      };
      child.stop = () => {
        child.kill('SIGTERM');
        finish(reject, new HostError('Cancelled.', 'cancelled'));
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(reject, new HostError(`${this.alias} did not answer in time. Check that "ssh ${this.alias}" works in a terminal, then check again.`, 'timeout'));
      }, timeout);
      child.stdout.on('data', (c) => {
        if (size + c.length > maxStdout) {
          truncated = true;
          c = c.subarray(0, Math.max(0, maxStdout - size));
        }
        size += c.length;
        if (c.length) chunks.push(c);
      });
      child.stderr.on('data', (c) => {
        if (stderr.length < 65_536) stderr += c;
      });
      child.on('error', () => finish(reject, new HostError(`${PRODUCT_NAME} could not run ssh. Install OpenSSH on this computer, then check again.`, 'no_ssh')));
      child.on('close', (code) => {
        if (code === 255) finish(reject, sshFailure(this.alias, stderr));
        else finish(resolve, { code, stdout: Buffer.concat(chunks).toString('utf8'), truncated, stderr });
      });
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    });
  }

  /** A script on stdin to `sh -s -- <args>` (each arg already checked), its key=value output parsed. */
  async script(text, args = [], timeout = CHECK_TIMEOUT_MS, long = []) {
    const { stdout, code } = await this.run(`sh -s${args.length ? ` -- ${args.join(' ')}` : ''}`, text, timeout);
    return { ...parseKeyValues(stdout, long), _stdout: stdout, _code: code };
  }

  cancel() {
    this.cancelled = true;
    for (const child of [...this.runs]) child.stop?.();
  }

  // ---- the host check ------------------------------------------------------------------------

  /** The read-only host check: OS, CPU, home, git, every Bun found, ~/.tether's state, logind. */
  async probe() {
    const { stdout } = await this.run('sh -s', scripts.PROBE_SCRIPT, CHECK_TIMEOUT_MS);
    const values = parseKeyValues(stdout, ['loginPath']);
    values.runtimesReady = lines(stdout, 'runtimeReady').filter((r) => scripts.ID_PATTERN.test(r));
    values.bunFound = lines(stdout, 'bunFound')
      .map((l) => {
        const at = l.indexOf(' ');
        return at > 0 ? { version: l.slice(0, at), path: l.slice(at + 1) } : null;
      })
      .filter((b) => b && bunVersion(b.version) && remotePath(b.path) && b.path.endsWith('/bun'));
    values.runnersFound = lines(stdout, 'runnerFile', 16).map(parseDiscovery).filter(Boolean);
    return values;
  }

  /** A Bun on the host at least `min` (the pinned version), preferring the app's own, then the newest. */
  static pickBun(values, min) {
    const want = bunVersion(min);
    const ok = (values.bunFound ?? []).filter((b) => atLeast(bunVersion(b.version), want));
    ok.sort((a, b) => {
      const own = (x) => (x.path.includes('/.tether/bun/') ? 1 : 0);
      if (own(a) !== own(b)) return own(b) - own(a);
      return atLeast(bunVersion(a.version), bunVersion(b.version)) ? -1 : 1;
    });
    return ok[0] ?? null;
  }

  // ---- host keys (host-keys.cjs) -------------------------------------------------------------

  /** A local program with an argument array: { code, stdout, stderr }. Output is only parsed, never shown. */
  runLocal(command, args, timeout = CHECK_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: sshEnv(this.env) });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new HostError(`${this.alias} did not answer in time. Check that "ssh ${this.alias}" works in a terminal, then check again.`, 'timeout'));
      }, timeout);
      child.stdout.on('data', (c) => {
        if (stdout.length < 262_144) stdout += c;
      });
      child.stderr.on('data', (c) => {
        if (stderr.length < 262_144) stderr += c;
      });
      child.on('error', () => {
        clearTimeout(timer);
        reject(new HostError(`${PRODUCT_NAME} could not run ${command}. Install OpenSSH on this computer, then check again.`, 'no_ssh'));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  }

  sshOnce(extra) {
    return this.runLocal(this.sshPath, sshArgs(this.alias, 'true', this.configFile, extra));
  }

  /** What ssh's configuration says about this alias (ssh -G). */
  async sshConfig() {
    const { code, stdout } = await this.runLocal(this.sshPath, ['-G', ...(this.configFile ? ['-F', this.configFile] : []), '--', this.alias]);
    const config = keys.parseSshConfig(stdout);
    if (code !== 0 || !keys.HOSTNAME_PATTERN.test(config.hostname) || !config.port) {
      throw new HostError(`${PRODUCT_NAME} could not read the SSH settings for ${this.alias}. Check that "ssh ${this.alias}" works in a terminal, then check again.`, 'host_key_scan');
    }
    return config;
  }

  /** The forwardings the user's ssh config sets up for this alias (ssh -G): the tunnel can't drop them (host-tunnel.cjs). */
  async configForwards() {
    const { code, stdout } = await this.runLocal(this.sshPath, ['-G', ...(this.configFile ? ['-F', this.configFile] : []), '--', this.alias]);
    if (code !== 0) return [];
    return [...new Set(String(stdout).split('\n').map((l) => /^(localforward|remoteforward|dynamicforward) /u.exec(l.trim())?.[1]).filter(Boolean))];
  }

  /** 'trusted' (sign-in may still fail), 'unknown' or 'changed'. Throws when the host can't be reached. */
  async hostKeyState() {
    const { code, stderr } = await this.sshOnce([]);
    if (code !== 255) return 'trusted';
    const problem = keys.hostKeyProblem(stderr);
    if (problem) return problem;
    const failure = sshFailure(this.alias, stderr);
    if (failure.code === 'auth') return 'trusted';
    throw failure;
  }

  /** An UNKNOWN host key, fetched with ssh-keyscan for the person to compare: { hostname, port, keys } or { trusted: true }. */
  async scanHostKey() {
    const state = await this.hostKeyState();
    if (state === 'trusted') return { trusted: true };
    if (state === 'changed') throw hostKeyChanged(this.alias);
    const config = await this.sshConfig();
    if (config.proxy) throw new HostError(`${PRODUCT_NAME} can't fetch ${this.alias}'s host key itself: ssh reaches it through a jump host or proxy. Run "ssh ${this.alias}" once in a terminal to check and accept the key, then check again.`, 'host_key_proxy');
    const { stdout } = await this.runLocal(this.keyscanPath, ['-T', String(keys.SCAN_TIMEOUT_S), '-p', String(config.port), '--', config.hostname], (keys.SCAN_TIMEOUT_S + 5) * 1000);
    const found = keys.parseKeyscan(stdout);
    if (!found.length) throw new HostError(`${PRODUCT_NAME} could not fetch ${this.alias}'s host key from ${config.hostname} port ${config.port}. Check the host name and your network, then check again.`, 'host_key_scan');
    return { hostname: config.hostname, port: config.port, keys: found };
  }

  /**
   * Trusts a host key the person accepted after seeing `scan`'s fingerprints (Railyard's way): one
   * connection with StrictHostKeyChecking=yes against a private temporary known_hosts holding exactly
   * those keys; only when it verified one of them is that one key added to the known_hosts file ssh uses.
   */
  async acceptHostKey(scan) {
    const state = await this.hostKeyState();
    if (state === 'changed') throw hostKeyChanged(this.alias);
    if (state === 'trusted') return { already: true };
    const mismatch = () => new HostError(`${this.alias} now presents a host key that is not the one ${PRODUCT_NAME} showed you, so nothing was trusted. This can mean someone is intercepting the connection. Check again to fetch and compare its key.`, 'host_key_mismatch');
    const config = await this.sshConfig();
    const file = keys.userKnownHostsFile(config);
    if (!file) throw new HostError(`${PRODUCT_NAME} can't tell which known_hosts file ssh uses for ${this.alias}, so nothing was trusted. Run "ssh ${this.alias}" once in a terminal to check and accept the key.`, 'host_key_file');
    const check = keys.checkKnownHosts(scan.keys);
    let verified;
    try {
      const { code, stderr } = await this.sshOnce(['-v', '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${check.file}`, '-o', 'GlobalKnownHostsFile=/dev/null', '-o', `HostKeyAlias=${keys.CHECK_ALIAS}`, '-o', 'CheckHostIP=no', '-o', 'UpdateHostKeys=no']);
      if (code === 255 && keys.hostKeyProblem(stderr)) throw mismatch();
      if (code === 255 && sshFailure(this.alias, stderr).code !== 'auth') throw sshFailure(this.alias, stderr);
      const used = keys.serverKeyFingerprint(stderr);
      verified = used && scan.keys.find((k) => k.fingerprint === used.fingerprint);
      if (!verified) throw mismatch();
    } finally {
      check.remove();
    }
    try {
      keys.appendKnownHost(file, keys.knownHostsLine(keys.knownHostsName(config), verified, config.hashKnownHosts));
    } catch {
      throw new HostError(`${PRODUCT_NAME} checked ${this.alias}'s host key but could not add it to ${file}. Check that file's permissions, then check again.`, 'host_key_file');
    }
    return { type: verified.type, fingerprint: verified.fingerprint };
  }

  // ---- sign-in and assisted fixes (host-assist.cjs) ------------------------------------------

  /** The exact command for an assisted fix, from validated values only. */
  async assistedCommand(fix, extra = {}) {
    const values = { ...extra, alias: this.alias, configFile: this.configFile ?? null, platform: process.platform };
    if (fix === 'remove_host_key') Object.assign(values, keys.removeKeyValues(await this.sshConfig(), this.env?.HOME || undefined));
    return assist.assistedCommand(fix, values);
  }

  /** What to offer when the host refused the key: ssh-copy-id, ssh-add, ssh-keygen, or an explanation. Reads file names and `ssh-add -l`'s exit code only. */
  async signInHelp(methods) {
    const home = this.env?.HOME || os.homedir();
    let files = [];
    try {
      const { code, stdout } = await this.runLocal(this.sshPath, ['-G', ...(this.configFile ? ['-F', this.configFile] : []), '--', this.alias]);
      if (code === 0) files = assist.identityFiles(stdout, home);
    } catch {}
    if (!files.length) files = ['id_rsa', 'id_ecdsa', 'id_ecdsa_sk', 'id_ed25519', 'id_ed25519_sk'].map((n) => `${home}/.ssh/${n}`);
    const has = files.some((f) => existsSync(`${f}.pub`) || existsSync(f));
    let agent = 'none';
    try {
      const { code } = await this.runLocal('ssh-add', ['-l'], 10_000);
      agent = code === 0 ? 'keys' : code === 1 ? 'empty' : 'none';
    } catch {}
    const plan = assist.signInPlan({ methods: methods ?? null, keys: has, agent });
    const command = async (fix) => (fix ? (await this.assistedCommand(fix).catch(() => null))?.display ?? null : null);
    return { ...plan, agent, command: await command(plan.primary), secondaryCommand: await command(plan.secondary) };
  }

  // ---- installing and running the runner (host-scripts.cjs) ----------------------------------

  /**
   * A script's answer when its folder checks (host-scripts.cjs PREPARE) refused: a HostError naming
   * the folder. Nothing was changed there.
   */
  folderError(r) {
    const dir = /^~\/\.tether[A-Za-z0-9._/-]{0,80}$/u.test(r.unsafeDir ?? '') ? r.unsafeDir : '~/.tether';
    if (r.result === 'unsafe' && dir === '~/.tether/state') return new HostError(`~/.tether/state on ${this.alias} is a link, not a plain file, or can't be read, so ${PRODUCT_NAME} can't tell which computer set the host up and changes nothing there. Fix or remove it there (ls -l ~/.tether/state), then check again.`, 'tether_state');
    if (r.result === 'unsafe') return new HostError(`${dir} on ${this.alias} is a link or a file, not a folder, so ${PRODUCT_NAME} won't use it or change anything through it. Move it out of the way there (it may have been put there to redirect ${PRODUCT_NAME}'s files), then check again.`, 'tether_not_folder');
    if (r.result === 'foreign') return new HostError(`${dir} on ${this.alias} belongs to another user, which can mean someone tampered with it, so ${PRODUCT_NAME} won't change it. Check who owns it (ls -ld ${dir}) and have it removed, then check again.`, 'foreign_folder');
    if (r.result === 'other') return otherInstance(this.alias);
    if (r.result === 'failed' && r.unsafeDir) return new HostError(`${PRODUCT_NAME} could not make ${dir} on ${this.alias}. Check that your home folder there is writable, then check again.`, 'tether_folder');
    return null;
  }

  /** A script that starts with the folder checks: its answer, or the folder's HostError. */
  async checkedScript(text, args = [], timeout, long = []) {
    const r = await this.script(text, args, timeout, long);
    const e = this.folderError(r);
    if (e) throw e;
    return r;
  }

  /** ~/.tether and its folders, private, each a real folder of this account. Throws a HostError naming the problem. */
  async prepareFolder(instance, { takeOver = false } = {}) {
    const r = await this.checkedScript(`${scripts.ownerCheck(instance, { takeOver })}\n${scripts.PREPARE}\necho "result=ok"\n`);
    if (r.result !== 'ok') throw new HostError(`${PRODUCT_NAME} could not make ~/.tether on ${this.alias}. Check that your home folder there is writable, then check again.`, 'tether_folder');
  }

  /** Uploads the pinned Bun (`binary`, a Buffer, and its SHA-256) to ~/.tether/bun/<version>/bun. Returns its path. */
  async installBun(version, binary, sha256, instance, { takeOver = false } = {}) {
    await this.prepareFolder(instance, { takeOver });
    const up = await this.run(scripts.bunUploadCommand(version), binary, UPLOAD_TIMEOUT_MS);
    if (up.code !== 0) throw new HostError(`${PRODUCT_NAME} could not copy Bun to ${this.alias}. Check that your home folder there is writable and has room, then check again.`, 'bun_install');
    const r = await this.checkedScript(scripts.bunFinalizeScript(instance, { takeOver }), [scripts.checkVersion(version), scripts.checkSha(sha256)], CHECK_TIMEOUT_MS);
    if (r.result === 'checksum') throw new HostError(`Bun's copy on ${this.alias} did not match its checksum, so it was deleted. Check again to copy it once more.`, 'bun_checksum');
    if (r.result === 'nosha') throw new HostError(`${this.alias} has no sha256sum, shasum or openssl, so ${PRODUCT_NAME} can't check what it copies there. Install one of them, then check again.`, 'no_sha');
    if (r.result === 'wontrun') throw new HostError(`Bun ${version} was copied to ${this.alias} but doesn't run there. Install Bun ${version} or newer there yourself (https://bun.sh), then check again.`, 'bun_wont_run');
    if (r.result !== 'ok' || !r.bun) throw new HostError(`${PRODUCT_NAME} could not install Bun on ${this.alias}. Check again to retry.`, 'bun_install');
    return r.bun;
  }

  /** Uploads the runtime archive and installs its packages there with the host's Bun. */
  async installRuntime(id, archive, bun, instance, { takeOver = false } = {}) {
    await this.prepareFolder(instance, { takeOver });
    const up = await this.run(scripts.runtimeUploadCommand(id), archive.data, UPLOAD_TIMEOUT_MS);
    if (up.code !== 0) throw new HostError(`${PRODUCT_NAME} could not copy the runner to ${this.alias}. Check that your home folder there is writable and has room, then check again.`, 'upload');
    const r = await this.checkedScript(scripts.runtimeFinalizeScript(instance, { takeOver }), [scripts.checkId(id), scripts.checkSha(archive.sha256), scripts.checkBun(bun)], INSTALL_TIMEOUT_MS, ['log']);
    if (r.result === 'checksum') throw new HostError(`The runner's copy on ${this.alias} did not match its checksum, so it was deleted. Check again to copy it once more.`, 'upload_checksum');
    if (r.result === 'unpack') throw new HostError(`${PRODUCT_NAME} could not unpack the runner on ${this.alias} (tar). Check again to retry.`, 'unpack');
    if (r.result === 'install') {
      const e = new HostError(`"bun install" for the runner failed on ${this.alias}. It needs to reach the npm registry from there. The end of its log is below; ~/.tether/logs/install.log there has all of it.`, 'bun_install_packages');
      e.log = lines(r._stdout, 'log', 15);
      throw e;
    }
    if (r.result !== 'ok') throw new HostError(`${PRODUCT_NAME} could not install the runner on ${this.alias}. Check again to retry.`, 'install');
  }

  /** Writes the runner's endpoint file (its token): the token travels in the script on stdin only. */
  async writeEndpoint(endpoint, instance) {
    const r = await this.checkedScript(scripts.endpointScript(endpoint, instance));
    if (r.result !== 'ok') throw new HostError(`${PRODUCT_NAME} could not write the runner's settings on ${this.alias}. Check that your home folder there is writable, then check again.`, 'endpoint');
  }

  /** Installs the service definition and (re)starts the runner. */
  async installService(o) {
    const r = await this.checkedScript(scripts.installServiceScript(o), [scripts.checkMode(o.mode)], 90_000, ['log']);
    if (r.result !== 'ok') {
      const e = new HostError(`The runner didn't start on ${this.alias}. The end of its log is below; ~/.tether/logs/runner.log there has all of it.`, 'service');
      e.log = lines(r._stdout, 'log', 20);
      throw e;
    }
  }

  /** Starts the runner when it isn't running: { running, started }. `clearSocket`: before a tunnel starts, remove a stale socket. */
  async ensureRunning(instance, { clearSocket = false } = {}) {
    const r = await this.checkedScript(scripts.ensureScript(instance, { clear: clearSocket }), [], 60_000);
    if (r.result === 'missing') throw new HostError(`The runner isn't installed on ${this.alias} any more. Check again to set it up.`, 'not_installed');
    return { running: r.running === 'yes', started: r.started === 'yes' };
  }

  // ---- guest mode: the runner already on the host (host-scripts.cjs) -------------------------

  /** A guest script's refusal about the runner's folder or discovery file, as a HostError; null when it didn't refuse. */
  guestError(r, found = {}) {
    const dir = found.upstreamsDir ?? 'its upstreams folder';
    if (r.result === 'nodiscovery') return new HostError(`The runner on ${this.alias} doesn't say it takes more than one app any more (its file in ~/.local/state/tether/runners is gone): it stopped, or was restarted without TETHER_UPSTREAMS_DIR. Nothing was written. Check again.`, 'guest_no_discovery');
    if (r.result === 'notnamed') return new HostError(`The runner on ${this.alias} now names another folder for its apps than the one ${PRODUCT_NAME} checked, so nothing was written. Check again.`, 'guest_moved');
    if (r.result === 'upstreams_unsafe') {
      if (r.why === 'changed') return new HostError(`${dir} on ${this.alias} was moved or replaced while ${PRODUCT_NAME} was working in it, so nothing was changed there. Check again.`, 'guest_folder_changed');
      if (r.why === 'parent') return new HostError(`A folder above ${dir} on ${this.alias} can be changed by another user (it is theirs, or others may write to it), so ${PRODUCT_NAME} won't put this computer's token there. Every folder on its way must be yours or root's and writable only by you. Fix it there, then check again.`, 'guest_unsafe_folder');
      const why = r.why === 'link' ? 'is a link or not a folder' : r.why === 'owner' ? 'belongs to another user' : r.why === 'file' ? `has a folder where ${PRODUCT_NAME}'s file goes` : `can be read by others (${/^[dlrwxsStT.@+-]{10,12}$/u.test(r.mode ?? '') ? r.mode : 'not 700'})`;
      return new HostError(`${dir} on ${this.alias} ${why}, so ${PRODUCT_NAME} won't put this computer's token there. It must be a folder of yours with mode 700 (chmod 700 ${dir}; the runner closes a folder of yours itself at its next scan). Fix it there, then check again.`, 'guest_unsafe_folder');
    }
    return null;
  }

  /** ~/.tether and ~/.tether/run only (a guest's socket goes there), with the same folder checks. */
  async prepareGuestFolder() {
    const r = await this.checkedScript(`${scripts.GUEST_PREPARE}\necho "result=ok"\n`);
    if (r.result !== 'ok') throw new HostError(`${PRODUCT_NAME} could not make ~/.tether/run on ${this.alias}. Check that your home folder there is writable, then check again.`, 'tether_folder');
  }

  /**
   * Joins the runner already on the host: this app's endpoint file (its token, on stdin only) in
   * the runner's upstreams folder, after checking that folder (host-scripts.cjs joinScript).
   */
  async joinRunner(found, endpoint, instance) {
    const r = await this.checkedScript(scripts.joinScript({ instance, endpoint }), [scripts.checkHostRunnerId(found.runnerId), scripts.checkUpstreamsDir(found.upstreamsDir)]);
    const e = this.guestError(r, found);
    if (e) throw e;
    if (r.result !== 'ok') throw new HostError(`${PRODUCT_NAME} could not write its file in ${found.upstreamsDir} on ${this.alias}. Check that the folder is writable, then check again.`, 'guest_join');
  }

  /** CHECK ONLY, before each connect: { running, joined, serviceActive }. Starts nothing. `clearSocket`: remove this app's stale socket. */
  async guestCheck(guest, instance, { clearSocket = false } = {}) {
    const r = await this.checkedScript(scripts.guestCheckScript(instance, { clear: clearSocket }), [scripts.checkHostRunnerId(guest.runnerId), scripts.checkUpstreamsDir(guest.upstreamsDir), guest.service ? scripts.checkService(guest.service) : '-']);
    return { running: r.running === 'yes', joined: r.joined === 'yes', discovery: r.discovery === 'yes', serviceActive: r.serviceActive === 'yes' };
  }

  /** Remove for a guest: only this app's file in the runner's folder and its own socket go. */
  async leaveRunner(upstreamsDir, instance) {
    const r = await this.script(scripts.leaveScript(instance), [scripts.checkUpstreamsDir(upstreamsDir)]);
    const e = this.guestError(r, { upstreamsDir });
    if (e) throw e;
    if (r.result !== 'ok') {
      const left = lines(r._stdout, 'left', 4);
      throw new HostError(`${PRODUCT_NAME} could not remove its file from ${this.alias}${left.length ? ` (${left.join(', ')} is still there)` : ''}. The host stays in the list: check again, or remove it there yourself, then remove the host again.`, 'remove');
    }
  }

  /** Switching to the runner already there: stops this app's own runner and removes its service; its files stay. */
  async retireOwnRunner(instance) {
    const r = await this.checkedScript(scripts.retireOwnScript(instance), [], 90_000);
    if (r.result !== 'ok') {
      const left = lines(r._stdout, 'left', 4);
      throw new HostError(`${PRODUCT_NAME} could not stop its own runner on ${this.alias}${left.length ? ` (${left.join(', ')} is still there)` : ''}. Nothing was switched: check again.`, 'retire');
    }
    return { none: r.none === 'yes' };
  }

  // ---- own mode on Foliation (host-scripts.cjs cloudUpstreamScript) -------------------------

  /**
   * Puts the web app's file (`endpoint`: {url, token, kind: "cloud", label}; the token on stdin only)
   * in this app's runner's upstreams folder, once that runner says it takes more than one app.
   */
  async writeCloudUpstream(runnerId, upstreamsDir, endpoint, instance) {
    const r = await this.checkedScript(scripts.cloudUpstreamScript({ instance, endpoint }), [scripts.checkHostRunnerId(runnerId), scripts.checkUpstreamsDir(upstreamsDir)]);
    if (r.result === 'missing') throw new HostError(`The runner isn't installed on ${this.alias} any more. Check again to set it up.`, 'not_installed');
    if (r.result === 'nodiscovery' || r.result === 'notnamed') throw new HostError(`The runner on ${this.alias} doesn't say it takes more than one app in ${upstreamsDir} (its file in ~/.local/state/tether/runners): it didn't restart with TETHER_UPSTREAMS_DIR. Nothing was written. Check again, then move it again.`, 'web_not_ready');
    const e = this.guestError(r, { upstreamsDir });
    if (e) throw e;
    if (r.result !== 'ok') throw new HostError(`${PRODUCT_NAME} could not write the web app's file in ${upstreamsDir} on ${this.alias}. Check that the folder is writable, then try again.`, 'web_write');
  }

  /** Takes an own-mode host off the web app: the web app's file goes from its runner's folder (nothing restarts). */
  async removeCloudUpstream(upstreamsDir, instance) {
    const r = await this.checkedScript(scripts.cloudLeaveScript(instance), [scripts.checkUpstreamsDir(upstreamsDir)]);
    const e = this.guestError(r, { upstreamsDir });
    if (e) throw e;
    if (r.result !== 'ok') {
      const left = lines(r._stdout, 'left', 2);
      throw new HostError(`${PRODUCT_NAME} could not remove the web app's file from ${this.alias}${left.length ? ` (${left.join(', ')} is still there)` : ''}. Remove it there yourself, then try again.`, 'web_remove');
    }
  }

  async runnerLog() {
    const { stdout } = await this.run('sh -s', scripts.LOG_SCRIPT);
    return lines(stdout, 'log', 30);
  }

  /** Stops the runner and removes ~/.tether and the service definition. */
  /**
   * Stops the runner and removes the app's own entries in ~/.tether (nothing else there) and its
   * service definition. Throws, naming what's left, when they aren't all gone.
   */
  async removeAll(instance) {
    const r = await this.checkedScript(scripts.removeScript(instance), [], 90_000);
    if (r.result !== 'ok') {
      const left = lines(r._stdout, 'left', 12);
      throw new HostError(`${PRODUCT_NAME} could not remove its files from ${this.alias}${left.length ? ` (${left.join(', ')} are still there)` : ''}. The host stays in the list: check again, or remove them there yourself, then remove the host again.`, 'remove');
    }
  }

  /** Asks logind to keep processes after logout, without sudo: { enabled } or { enabled: false, user, command }. */
  async enableLinger() {
    const r = await this.script(scripts.LINGER_SCRIPT);
    if (r.linger === 'yes') return { enabled: true };
    const user = keys.lingerUser(r);
    let command = null;
    try {
      command = user ? (await this.assistedCommand('sudo_linger', { user })).display : null;
    } catch {}
    return { enabled: false, user, command };
  }
}

module.exports = { SshHost, parseDiscovery, sshArgs, sshFailure, bunVersion, atLeast, CHECK_TIMEOUT_MS };
