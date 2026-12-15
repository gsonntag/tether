// SSH hosts in the desktop app (docs/notes/desktop-plan.md, PR 4): the list (hosts.json in the
// app's data folder), each host's setup checklist (host-setup.cjs), its connection (host-tunnel.cjs)
// and the runner on it, which connects back to the local server as `runner-<host>` with its own
// token in runner-tokens.json. The window sees every host through the preload bridge (views only:
// no token, no raw ssh output) and asks for changes there; main.cjs validates every call.
//
// Quitting the app ends the tunnels only: the runners on hosts keep working and back off. When the
// app opens again, only the hosts set to Always connect connect by themselves; the others wait for
// Connect (on the host's page, or its row's menu in the sidebar).

const { randomBytes } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { dirname } = require('node:path');
const { HostError, PRODUCT_NAME, validateAlias } = require('./host-common.cjs');
const { SshHost } = require('./ssh-host.cjs');
const { HostTunnel } = require('./host-tunnel.cjs');
const { runSetup } = require('./host-setup.cjs');
const scripts = require('./host-scripts.cjs');
const { bunRelease, pinnedBun } = require('./host-bun.cjs');
const { dropToken, ensureToken, readJson, writePrivateJson } = require('./secrets.cjs');

const HOST_ID = /^h_[a-f0-9]{8,32}$/u;

/**
 * This app's instance id: random, made once and kept in the app's data folder (instance.json,
 * mode 600). A host's ~/.tether/state records which instance set it up, so two computers' Tethers
 * never undo each other there (host-setup.cjs "owner" step).
 */
function appInstance(file) {
  const saved = readJson(file);
  if (saved && scripts.INSTANCE_PATTERN.test(saved.instance ?? '')) return saved.instance;
  const instance = randomBytes(16).toString('hex');
  writePrivateJson(file, { instance });
  return instance;
}
const HARNESS_NAMES = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', opencode: 'OpenCode' };
const NAME_MAX = 60;
/** How long Connect waits for the host's runner to show up at the local server. */
const RUNNER_WAIT_MS = 60_000;

function validateHostId(id) {
  if (typeof id !== 'string' || !HOST_ID.test(id)) throw new Error('Invalid host.');
  return id;
}

/** A host's display name: as typed (one line, ≤ 60), else the alias's host part. */
function cleanName(name, alias) {
  const n = typeof name === 'string' ? name.replace(/[\0-\x1f\x7f]/gu, ' ').trim().slice(0, NAME_MAX) : '';
  return n || alias.replace(/^.*@/u, '');
}

/** `runner-<hostname-slug>`, unique among `taken`. */
function runnerIdFor(hostname, taken) {
  const slug =
    String(hostname || 'host')
      .toLowerCase()
      .replace(/\..*$/u, '')
      .replace(/[^a-z0-9-]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .slice(0, 32) || 'host';
  let id = `runner-${slug}`;
  for (let n = 2; taken.has(id) || id === 'runner-local'; n++) id = `runner-${slug}-${n}`;
  return id;
}

class HostManager extends EventEmitter {
  /**
   * @param {{ file: string, tokensFile: string, localSocket: string, client: any, runtime: any,
   *   cacheDirs: string[], env?: object, log?: (l: string) => void, sshPath?: string, keyscanPath?: string,
   *   tunnelBackoff?: number[], runnerWaitMs?: number }} o
   */
  constructor(o) {
    super();
    this.o = o;
    this.env = o.env ?? process.env;
    this.log = o.log ?? (() => {});
    this.instance = o.instance ?? appInstance(`${dirname(o.file)}/instance.json`);
    const saved = readJson(o.file);
    /** @type {any[]} */
    this.hosts = Array.isArray(saved?.hosts) ? saved.hosts.filter((h) => h && HOST_ID.test(h.id) && typeof h.alias === 'string') : [];
    // Hosts saved before Always connect: as they connected at launch until now (connected when the
    // app last closed, with Reconnect automatically on). Saved with the next change.
    // `connect` (wanted connected) is for this run: at launch, what Always connect says.
    for (const h of this.hosts) {
      if (typeof h.always !== 'boolean') h.always = h.auto !== false && h.connect !== false;
      h.connect = h.always;
    }
    /** id → { steps, busy, scan, lingerCommand, error, tunnel, tunnelState, detail, ssh } (not saved) */
    this.live = new Map();
    this.locks = new Map();
    this.runtimeCache = undefined;
    this.release = undefined;
    this.closed = false;
    o.client?.on('runners', () => this.changed());
  }

  /** The token names hosts.json keeps (prepareTokens keeps these). */
  static tokenNames(file) {
    const saved = readJson(file);
    return (Array.isArray(saved?.hosts) ? saved.hosts : []).map((h) => h?.runnerId).filter((id) => typeof id === 'string' && scripts.RUNNER_ID_PATTERN.test(id));
  }

  save() {
    writePrivateJson(this.o.file, { hosts: this.hosts });
  }

  host(id) {
    validateHostId(id);
    const h = this.hosts.find((x) => x.id === id);
    if (!h) throw new Error('That host is not in the list any more.');
    return h;
  }

  liveOf(id) {
    let l = this.live.get(id);
    if (!l) this.live.set(id, (l = { steps: [], busy: undefined, tunnelState: 'stopped', detail: '' }));
    return l;
  }

  patch(h, values) {
    Object.assign(h, values);
    this.save();
  }

  /** The runner on a host as the local server knows it (online), or undefined. */
  runnerOf(h) {
    return h.runnerId ? this.o.client?.runners?.get(h.runnerId) : undefined;
  }

  /** The runtime the app installs on hosts: its id and (lazily) the archive. */
  runtimeInfo() {
    if (!this.runtimeCache) {
      const archive = scripts.runtimeArchive(this.o.runtime.root);
      // By what hosts run (runner/ and shared/ sources), not the app's target: the same sources make
      // the same id on every host, whatever this computer is.
      const id = `${this.o.runtime.dev ? 'dev' : (this.o.runtime.meta?.version ?? 'app')}-${archive.contentHash.slice(0, 12)}`;
      this.runtimeCache = { id, archive };
    }
    return this.runtimeCache;
  }

  bunVersion() {
    this.release ??= bunRelease();
    return this.release.version;
  }

  // ---- views ---------------------------------------------------------------------------------

  view(h) {
    const l = this.liveOf(h.id);
    const runner = this.runnerOf(h);
    let state;
    if (l.busy === 'remove') state = 'removing';
    else if (l.busy) state = 'setting_up';
    else if (runner) state = 'connected';
    else if (!h.setupDone || l.steps.some((s) => s.status === 'failed' || s.status === 'action')) state = 'attention';
    else if (l.tunnelState === 'connecting' || l.tunnelState === 'up') state = 'connecting';
    else if (l.tunnelState === 'down') state = 'reconnecting';
    else state = 'disconnected';
    let appRuntime;
    try {
      appRuntime = this.runtimeCache?.id;
    } catch {}
    return {
      id: h.id,
      alias: h.alias,
      name: h.name,
      runnerId: h.runnerId ?? null,
      /** connects when the app opens; else only on Connect */
      always: !!h.always,
      setupDone: !!h.setupDone,
      state,
      busy: l.busy ?? null,
      /** the tunnel: stopped, connecting, up, down (retrying) */
      tunnel: l.tunnelState,
      detail: l.detail || '',
      steps: l.steps,
      os: h.os ?? null,
      osVersion: h.osVersion ?? null,
      arch: h.arch ?? null,
      mode: h.mode ?? null,
      runtimeId: h.runtimeId ?? null,
      appRuntimeId: appRuntime ?? null,
      updateAvailable: !!(h.setupDone && h.runtimeId && appRuntime && h.runtimeId !== appRuntime),
      hostKey: l.scan ? { hostname: l.scan.hostname, port: l.scan.port, keys: l.scan.keys.map((k) => ({ name: k.name, type: k.type, fingerprint: k.fingerprint })) } : null,
      error: l.error ?? null,
    };
  }

  list() {
    return this.hosts.map((h) => this.view(h));
  }

  changed() {
    if (this.closed) return;
    clearTimeout(this.changeTimer);
    // Several changes at once (a setup's progress) reach the window as one.
    this.changeTimer = setTimeout(() => this.emit('changed', this.list()), 30);
  }

  // ---- one operation at a time per host --------------------------------------------------------

  withLock(id, fn) {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const mine = run.catch(() => {});
    this.locks.set(id, mine);
    mine.then(() => {
      if (this.locks.get(id) === mine) this.locks.delete(id);
    });
    return run;
  }

  ssh(h) {
    return new SshHost({ alias: h.alias, env: this.env, configFile: this.env.TETHER_DESKTOP_SSH_CONFIG || undefined, ...(this.o.sshPath ? { sshPath: this.o.sshPath } : {}), ...(this.o.keyscanPath ? { keyscanPath: this.o.keyscanPath } : {}) });
  }

  // ---- adding, setting up, updating ------------------------------------------------------------

  /** Adds a host and starts its setup. Returns its view. */
  add(alias, name) {
    validateAlias(alias);
    if (this.hosts.some((h) => h.alias === alias)) throw new HostError(`${alias} is already in the list.`, 'duplicate');
    const h = { id: `h_${randomBytes(8).toString('hex')}`, alias, name: cleanName(name, alias), always: false, connect: true, setupDone: false, addedAt: Date.now() };
    this.hosts.push(h);
    this.save();
    this.log(`host added: ${alias}`);
    void this.setup(h.id).catch(() => {});
    this.changed();
    return this.view(h);
  }

  rename(id, name) {
    const h = this.host(id);
    this.patch(h, { name: cleanName(name, h.alias) });
    this.changed();
  }

  /**
   * The whole checklist, fixing what it can: reach, host key, sign-in, platform, git, Bun, the
   * runner's files, linger, its service, then connect and check its harnesses. `update`: install
   * the app's runner even on a host already set up, and restart it there. `takeOver`: this run is
   * the person's Take over (only this run: a later Check again never takes over by itself).
   */
  setup(id, { update = false, takeOver = false } = {}) {
    const h = this.host(id);
    return this.withLock(id, async () => {
      if (this.closed) return;
      const l = this.liveOf(id);
      l.busy = update ? 'update' : 'setup';
      l.error = undefined;
      this.changed();
      const ssh = this.ssh(h);
      l.ssh = ssh;
      // An update leaves the tunnel up: the service step restarts the runner (only once ownership is
      // confirmed there, on the host), and the new runner dials the same socket.
      const ctx = {
        ssh,
        alias: h.alias,
        host: h,
        update,
        instance: this.instance,
        takeOver,
        checksOnly: false,
        log: this.log,
        bunVersion: this.bunVersion(),
        lingerRefused: l.lingerCommand,
        runtimeId: this.runtimeInfo().id,
        archive: () => this.runtimeInfo().archive,
        pinnedBun: (target) => pinnedBun(target, { cacheDirs: this.o.cacheDirs }),
        record: (values) => {
          if (values.hostname && !h.runnerId) values.runnerId = runnerIdFor(values.hostname, new Set(this.hosts.map((x) => x.runnerId).filter(Boolean)));
          this.patch(h, values);
        },
        endpoint: () => ({ socket: `${h.home}/.tether/run/app.sock`, token: ensureToken(this.o.tokensFile, h.runnerId) }),
        runnerEnv: (v) =>
          scripts.runnerEnvFor({
            home: h.home,
            runnerId: h.runnerId,
            path: scripts.runnerPathFor(v.loginPath, h.home, dirname(ctx.bun)),
            extra: Object.fromEntries(Object.entries(this.env).filter(([k]) => /^TETHER_(FAKE|TEST)_/u.test(k))),
          }),
        connect: () => this.connectNow(h),
        harnesses: () => this.harnesses(h),
      };
      let result;
      try {
        result = await runSetup(ctx, {
          onProgress: (steps) => {
            l.steps = steps;
            this.changed();
          },
          stopIfCancelled: () => {
            if (ssh.cancelled || this.closed) throw new HostError('Cancelled.', 'cancelled');
          },
        });
      } catch (e) {
        if (e?.code !== 'cancelled') {
          l.error = e?.message ?? String(e);
          this.log(`host ${h.alias}: setup failed unexpectedly: ${e?.stack ?? e}`);
        }
        result = { ok: false };
      } finally {
        l.busy = undefined;
        l.ssh = undefined;
      }
      if (result.ok) {
        this.patch(h, { setupDone: true, connect: true });
        l.lingerCommand = undefined;
        this.log(`host ${h.alias}: ready`);
      } else if (!this.runnerOf(h) && h.connect === false) {
        this.stopTunnel(h);
      }
      this.changed();
      return result;
    });
  }

  /** Checks again (after a fix, or Check again): the whole setup, fixing what it can. */
  check(id) {
    return this.setup(id);
  }

  update(id) {
    return this.setup(id, { update: true });
  }

  // ---- one-click fixes -----------------------------------------------------------------------

  /** Fetches the host's key for the person to compare; kept until they trust it or not. */
  async scanHostKey(id) {
    const h = this.host(id);
    const l = this.liveOf(id);
    const scan = await this.ssh(h).scanHostKey();
    l.scan = scan.trusted ? undefined : scan;
    this.changed();
    if (scan.trusted) void this.setup(id).catch(() => {});
    return this.view(h).hostKey;
  }

  /**
   * Trusts the key the window showed: `fingerprints` must be exactly the scan's (so a key the
   * person never saw is never trusted), then checks the host again.
   */
  async acceptHostKey(id, fingerprints) {
    const h = this.host(id);
    const l = this.liveOf(id);
    const scan = l.scan;
    if (!scan || !Array.isArray(fingerprints) || fingerprints.length !== scan.keys.length || scan.keys.some((k, i) => k.fingerprint !== fingerprints[i])) {
      throw new HostError("That isn't the host key shown. Check its key again.", 'host_key_mismatch');
    }
    try {
      await this.ssh(h).acceptHostKey(scan);
    } finally {
      l.scan = undefined;
      this.changed();
    }
    void this.setup(id).catch(() => {});
  }

  rejectHostKey(id) {
    this.liveOf(validateHostId(id)).scan = undefined;
    this.changed();
  }

  /** Take over: this computer's Tether installs its runner on a host another computer's set up. */
  takeOver(id) {
    this.host(id);
    return this.setup(id, { takeOver: true });
  }

  /** loginctl enable-linger without sudo; refused: the checklist offers the sudo command in a terminal. */
  async enableLinger(id) {
    const h = this.host(id);
    const l = this.liveOf(id);
    const r = await this.ssh(h).enableLinger();
    l.lingerCommand = r.enabled ? undefined : (r.command ?? undefined);
    if (!r.enabled && !r.command) throw new HostError(`${h.alias} refused to keep your processes after logout, and ${PRODUCT_NAME} can't show a command for it. Ask its administrator to run "loginctl enable-linger" for your user.`, 'linger_refused');
    void this.setup(id).catch(() => {});
    return { enabled: r.enabled };
  }

  /** The command for an assisted fix (fix-terminal.cjs opens it), from the host's recorded facts. */
  async assistedCommand(id, fix) {
    const h = this.host(id);
    const l = this.liveOf(id);
    if (fix === 'sudo_linger') {
      if (!l.lingerCommand) throw new HostError('Check the host again first.', 'stale');
      const user = /enable-linger (\S+)$/u.exec(l.lingerCommand)?.[1];
      return this.ssh(h).assistedCommand('sudo_linger', { user });
    }
    return this.ssh(h).assistedCommand(fix, { os: h.os, osVersion: h.osVersion });
  }

  /** An assisted fix's terminal ended: check the host again. */
  afterAssist(id) {
    void this.setup(id).catch(() => {});
  }

  // ---- connecting ----------------------------------------------------------------------------

  tunnelFor(h) {
    const l = this.liveOf(h.id);
    if (l.tunnel && l.tunnelFor === `${h.home}\0${h.alias}`) return l.tunnel;
    l.tunnel?.stop();
    const ssh = this.ssh(h);
    const tunnel = new HostTunnel({
      alias: h.alias,
      remoteSocket: `${h.home}/.tether/run/app.sock`,
      localSocket: this.o.localSocket,
      env: this.env,
      configFile: this.env.TETHER_DESKTOP_SSH_CONFIG || undefined,
      ...(this.o.sshPath ? { sshPath: this.o.sshPath } : {}),
      ...(this.o.tunnelBackoff ? { backoff: this.o.tunnelBackoff } : {}),
      log: this.log,
      // Before each start: the runner runs there (started again after a reboot) and no stale socket
      // is in the way. Under the host's lock (so it never runs while Remove or an update does),
      // except during a setup, which holds the lock itself and starts the tunnel in its connect step.
      // Another computer's install stops the tunnel: nothing of its is touched.
      beforeStart: async () => {
        const ensure = async () => {
          try {
            return await ssh.ensureRunning(this.instance, { clearSocket: true });
          } catch (e) {
            if (e?.code === 'other_instance') {
              tunnel.stop();
              l.error = e.message;
              this.changed();
            }
            throw e;
          }
        };
        if (l.busy === 'setup' || l.busy === 'update') return ensure();
        return this.withLock(h.id, async () => {
          if (!tunnel.wanted || !this.hosts.includes(h) || this.closed) throw new HostError('Cancelled.', 'cancelled');
          return ensure();
        });
      },
    });
    // A dropped connection keeps trying (with backoff) until Disconnect, Always connect or not.
    tunnel.on('state', (state, detail) => {
      l.tunnelState = state;
      l.detail = detail;
      this.changed();
    });
    l.tunnel = tunnel;
    l.tunnelFor = `${h.home}\0${h.alias}`;
    return tunnel;
  }

  stopTunnel(h) {
    this.liveOf(h.id).tunnel?.stop();
  }

  /** Starts the tunnel and waits until the host's runner is at the local server. */
  async connectNow(h) {
    if (!h.home || !h.runnerId) throw new HostError(`${PRODUCT_NAME} doesn't know ${h.alias}'s home folder yet. Check again.`, 'not_set_up');
    const tunnel = this.tunnelFor(h);
    tunnel.start();
    if (this.runnerOf(h)) return;
    await new Promise((resolve, reject) => {
      const done = (fn, v) => {
        clearTimeout(timer);
        this.o.client?.off('runners', on);
        fn(v);
      };
      const on = () => {
        if (this.runnerOf(h)) done(resolve);
      };
      const timer = setTimeout(async () => {
        let log = [];
        try {
          log = await this.ssh(h).runnerLog();
        } catch {}
        const e = new HostError(`The runner on ${h.alias} didn't connect within ${Math.round((this.o.runnerWaitMs ?? RUNNER_WAIT_MS) / 1000)} seconds.${tunnel.detail ? ` ${tunnel.detail}` : ''} The end of its log is below.`, 'runner_not_connected');
        e.log = log;
        done(reject, e);
      }, this.o.runnerWaitMs ?? RUNNER_WAIT_MS);
      this.o.client?.on('runners', on);
      on();
    });
  }

  /** Connect: a host set up already connects; one that isn't runs its setup (which connects at the end). */
  async connect(id) {
    const h = this.host(id);
    this.patch(h, { connect: true });
    if (!h.setupDone) return this.setup(id);
    this.tunnelFor(h).start();
    this.changed();
  }

  /**
   * Disconnect: the tunnel ends; the runner there keeps working and reconnects when Connect is
   * pressed (or, with Always connect, when the app next opens).
   */
  disconnect(id) {
    const h = this.host(id);
    this.patch(h, { connect: false });
    this.stopTunnel(h);
    this.changed();
  }

  /** Always connect: on connects now (a host set up and not connected) and whenever the app opens. */
  setAlways(id, on) {
    const h = this.host(id);
    this.patch(h, { always: !!on });
    if (on && h.setupDone && !this.liveOf(id).busy && this.liveOf(id).tunnelState === 'stopped' && !this.runnerOf(h)) void this.connect(id).catch(() => {});
    this.changed();
  }

  /** At launch: the hosts set to Always connect connect; the rest wait for Connect. */
  startAll() {
    for (const h of this.hosts) {
      if (h.setupDone && h.always) this.tunnelFor(h).start();
    }
    this.changed();
  }

  /** Quitting: the tunnels end, the runners on hosts keep working. */
  shutdown() {
    this.closed = true;
    clearTimeout(this.changeTimer);
    for (const l of this.live.values()) {
      l.ssh?.cancel();
      l.tunnel?.stop();
    }
  }

  /** The harnesses the host's runner found, with versions and sign-in state, for the last step. */
  async harnesses(h) {
    let runner = this.runnerOf(h);
    for (let i = 0; !runner?.harnesses && i < 20; i++) {
      await new Promise((r) => setTimeout(r, 250));
      runner = this.runnerOf(h);
    }
    const list = [];
    const links = [];
    for (const hi of runner?.harnesses ?? []) {
      const label = HARNESS_NAMES[hi.id] ?? hi.id;
      let state = '';
      try {
        const st = await this.o.client.rpc(h.runnerId, 'harnessLoginStatus', { harness: hi.id }, 8000);
        if (st?.state === 'signedIn') state = 'signed in';
        else if (st?.state === 'signedOut') {
          state = 'not signed in';
          links.push({ label: `Sign in to ${label}…`, runnerId: h.runnerId, harness: hi.id });
        }
      } catch {}
      list.push([label, hi.version, state].filter(Boolean).join(' '));
    }
    return { list, links };
  }

  // ---- removing ------------------------------------------------------------------------------

  /**
   * Remove: stops the runner there and removes ~/.tether and its service, then forgets the host and
   * its token. `forget`: only forget it here (the host can't be reached).
   */
  remove(id, { forget = false } = {}) {
    const h = this.host(id);
    return this.withLock(id, async () => {
      const l = this.liveOf(id);
      l.busy = 'remove';
      this.changed();
      try {
        this.stopTunnel(h);
        if (!forget && h.home) await this.ssh(h).removeAll(this.instance);
      } catch (e) {
        l.busy = undefined;
        l.error = e?.message ?? String(e);
        this.changed();
        throw e;
      }
      if (h.runnerId) dropToken(this.o.tokensFile, h.runnerId);
      this.hosts = this.hosts.filter((x) => x.id !== id);
      this.live.delete(id);
      this.save();
      this.log(`host removed: ${h.alias}${forget ? ' (forgotten only)' : ''}`);
      this.changed();
    });
  }
}

module.exports = { appInstance, HostManager, validateHostId, runnerIdFor, cleanName, HOST_ID };
