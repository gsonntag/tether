// SSH hosts in the desktop app (docs/notes/desktop-plan.md, PR 4): the list (hosts.json in the
// app's data folder), each host's setup checklist (host-setup.cjs), its connection (host-tunnel.cjs)
// and the runner on it, which connects back to the local server as `runner-<host>` with its own
// token in runner-tokens.json. The window sees every host through the preload bridge (views only:
// no token, no raw ssh output) and asks for changes there; main.cjs validates every call.
//
// A host that already runs a Tether runner taking more than one app can be joined instead (guest
// mode, docs/notes/desktop-plan.md, "Guest mode", `use: 'guest'`): nothing is installed there, the app adopts
// that runner's id (its token in runner-tokens.json is named after it), writes its own file in the
// runner's upstreams folder and tunnels to its own socket, ~/.tether/run/<instance>.sock. It never
// updates, starts, restarts or removes that runner; Remove deletes only the app's own file and socket.
//
// Quitting the app ends the tunnels only: the runners on hosts keep working and back off. When the
// app opens again, only the hosts set to Always connect connect by themselves; the others wait for
// Connect (on the host's page, or its row's menu in the sidebar).

const { randomBytes } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const os = require('node:os');
const { dirname, join } = require('node:path');
const { HostError, PRODUCT_NAME, validateAlias } = require('./host-common.cjs');
const { SshHost } = require('./ssh-host.cjs');
const { HostTunnel } = require('./host-tunnel.cjs');
const { runSetup, existingRunner } = require('./host-setup.cjs');
const scripts = require('./host-scripts.cjs');
const { bunRelease, pinnedBun } = require('./host-bun.cjs');
const { dropToken, ensureToken, hostTokenName, readJson, writePrivateJson } = require('./secrets.cjs');

const HOST_ID = /^h_[a-f0-9]{8,32}$/u;
/** A join the host's script refused before writing anything (ssh-host.cjs guestError). */
const JOIN_REFUSALS = new Set(['guest_no_discovery', 'guest_moved', 'guest_unsafe_folder', 'guest_folder_changed']);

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

/**
 * `runner-<hostname-slug>`, unique among `taken`. Never `runner-mac-…`: through a cloud web app that
 * prefix is the person's Mac, which starts sessions on hosts without asking (shared/peerLink.ts
 * isMacPeer), and a host keeps its id when it moves there. A host called mac or mac-… is
 * `runner-host-mac…`.
 */
function runnerIdFor(hostname, taken) {
  let slug =
    String(hostname || 'host')
      .toLowerCase()
      .replace(/\..*$/u, '')
      .replace(/[^a-z0-9-]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .slice(0, 32) || 'host';
  if (slug === 'mac' || slug.startsWith('mac-')) slug = `host-${slug}`.slice(0, 32).replace(/-+$/u, '');
  let id = `runner-${slug}`;
  for (let n = 2; taken.has(id) || id === 'runner-local'; n++) id = `runner-${slug}-${n}`;
  return id;
}

/** What the window may see of the runner found on a host (no paths it doesn't need). */
function existingView(f) {
  if (!f || f.state === 'none') return null;
  return { state: f.state, runnerId: f.runnerId ?? null, name: f.name ?? f.runnerId ?? null, service: f.service ?? null, upstreamsDir: f.upstreamsDir ?? null };
}

/** This computer as a guest's label on the host ("Tether on <its name>"): printable, no quotes. */
const guestLabel = () => `Tether on ${String(os.hostname() || 'this computer').replace(/\.local$/u, '').replace(/[^A-Za-z0-9 ._()-]/gu, '').slice(0, 60) || 'this computer'}`;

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
    return (Array.isArray(saved?.hosts) ? saved.hosts : []).map((h) => h?.runnerId).filter((id) => hostTokenName(id));
  }

  save() {
    // A host in a Switch's trial (switchToExisting) is saved as it was until the switch is verified.
    writePrivateJson(this.o.file, { hosts: this.hosts.map((h) => (this.live.get(h.id)?.switchSaved ? { ...h, ...this.live.get(h.id).switchSaved } : h)) });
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

  /** The protocol this app's runner and server speak (shared/protocol.ts PROTOCOL_VERSION), or undefined. */
  appProtocol() {
    if (this.protocol === undefined) {
      try {
        this.protocol = Number(/export const PROTOCOL_VERSION = (\d+)/u.exec(readFileSync(join(this.o.runtime.root, 'shared', 'protocol.ts'), 'utf8'))?.[1]) || null;
      } catch {
        this.protocol = null;
      }
    }
    return this.protocol ?? undefined;
  }

  /** Which host of this app's (or This computer) already uses a runner id, other than `h`. */
  runnerIdTaken(id, h) {
    if (id === 'runner-local') return 'This computer';
    return this.hosts.find((x) => x !== h && x.runnerId === id)?.name;
  }

  /** Where this app's tunnel puts the local server's socket on the host: a guest's own, else ~/.tether/run/app.sock. */
  remoteSocket(h) {
    return h.use === 'guest' ? scripts.guestSocket(h.home, this.instance) : `${h.home}/.tether/run/app.sock`;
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
    const guest = h.use === 'guest';
    return {
      id: h.id,
      alias: h.alias,
      name: h.name,
      runnerId: h.runnerId ?? null,
      /** guest: uses the runner already there; own: this app installed its own; null: not asked yet */
      use: h.use === 'guest' || h.use === 'own' ? h.use : h.setupDone ? 'own' : null,
      /** a guest's runner: its name and the service that runs it */
      guest: guest && h.guest ? { name: h.guest.name ?? h.runnerId, service: h.guest.service ?? null, upstreamsDir: h.guest.upstreamsDir ?? null } : null,
      /** the runner already on the host, as the last check found it (own hosts may switch to it) */
      existing: existingView(l.existing),
      /** connects when the app opens; else only on Connect */
      always: !!h.always,
      setupDone: !!h.setupDone,
      state,
      busy: l.busy ?? null,
      /** the tunnel: stopped, connecting, up, down (retrying) */
      tunnel: l.tunnelState,
      detail: l.detail || '',
      /** why the last try to connect failed, while it keeps trying (cleared once up or stopped) */
      failure: (l.tunnelState === 'connecting' || l.tunnelState === 'down') && l.tunnel?.failure ? l.tunnel.failure : null,
      steps: l.steps,
      os: h.os ?? null,
      osVersion: h.osVersion ?? null,
      arch: h.arch ?? null,
      mode: guest ? null : (h.mode ?? null),
      runtimeId: guest ? null : (h.runtimeId ?? null),
      appRuntimeId: appRuntime ?? null,
      updateAvailable: !guest && !!(h.setupDone && h.runtimeId && appRuntime && h.runtimeId !== appRuntime),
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
    if (h.use === 'guest' && (update || takeOver)) return Promise.reject(new HostError(`Tether on this computer doesn't update or replace the runner on ${h.alias}: it is run by its own service. Update it there.`, 'guest_no_update'));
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
        appProtocol: this.appProtocol(),
        found: (f) => {
          l.existing = f;
        },
        runnerIdTaken: (rid) => this.runnerIdTaken(rid, h),
        // A guest's file in the runner's folder: its own socket, and the token named after the runner's id.
        guestEndpoint: () => this.guestEndpoint(h),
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
        this.patch(h, { setupDone: true, connect: true, ...(h.use ? {} : { use: 'own' }) });
        l.lingerCommand = undefined;
        this.log(`host ${h.alias}: ready`);
      } else if (!this.runnerOf(h) && h.connect === false) {
        this.stopTunnel(h);
      }
      this.changed();
      return result;
    });
  }

  /**
   * The answer to the existing step's question (a host not set up yet): 'guest' uses the runner
   * already there (the one the last check found: its id becomes the host's), 'own' installs a
   * separate one. Kept, so Check again never asks or switches again; then the setup goes on.
   */
  chooseRunner(id, choice) {
    const h = this.host(id);
    if (choice !== 'guest' && choice !== 'own') throw new Error('Invalid choice.');
    if (h.use || h.setupDone) throw new HostError(`${h.alias} is set up already.`, 'chosen');
    if (choice === 'guest') {
      const f = this.liveOf(id).existing;
      if (f?.state !== 'capable' || !scripts.hostRunnerId(f.runnerId)) throw new HostError(`${PRODUCT_NAME} hasn't found a runner it can use on ${h.alias}. Check again.`, 'stale');
      const taken = this.runnerIdTaken(f.runnerId, h);
      if (taken) throw new HostError(`Tether on this computer already uses that runner as ${taken}.`, 'existing_taken');
      this.adopt(h, f);
    } else {
      this.patch(h, { use: 'own' });
    }
    this.log(`host ${h.alias}: ${choice === 'guest' ? `uses the runner already there (${h.runnerId})` : 'gets a separate runner'}`);
    return this.setup(id);
  }

  /** What makes a host a guest of runner `f`: its id, and what Remove and the checks need. */
  guestFields(f) {
    return { use: 'guest', runnerId: f.runnerId, guest: { name: f.name, service: f.service ?? null, upstreamsDir: f.upstreamsDir, configDir: f.configDir ?? null, version: f.version ?? null }, runtimeId: undefined, mode: undefined, bun: undefined };
  }

  /** A host becomes a guest of runner `f`. Its old token goes. */
  adopt(h, f) {
    const old = h.runnerId;
    this.patch(h, this.guestFields(f));
    if (old && old !== f.runnerId) dropToken(this.o.tokensFile, old);
  }

  /** A guest's endpoint file: its own socket, and the token named after the runner's id. */
  guestEndpoint(h) {
    return { socket: scripts.guestSocket(h.home, this.instance), token: ensureToken(this.o.tokensFile, h.runnerId), kind: 'desktop', label: guestLabel(), instance: this.instance };
  }

  /**
   * "Switch to the runner already on this host", for a host this app set up itself. Nothing of this
   * app's own runner there is touched until the runner the check found is verified as this host's:
   * this computer's file written in its folder, the tunnel to it up, and that runner connected here
   * under its own id. Only then is this app's runner stopped and its service removed (its files in
   * ~/.tether stay), and the host saved as a guest. Any failure on the way rolls back: this
   * computer's file there goes, the host stays as it was (its own runner, running again if it had
   * been stopped, and connected again if it was), and the error is thrown and shown on its page.
   * Another computer's install there is left as it is. Resolves once switched and the guest's
   * checklist (Check again) has run.
   */
  async switchToExisting(id) {
    const h = this.host(id);
    let reinstall = false;
    await this.withLock(id, async () => {
      if (h.use === 'guest') throw new HostError(`${h.alias} already uses the runner there.`, 'chosen');
      const l = this.liveOf(id);
      l.busy = 'setup';
      l.error = undefined;
      this.changed();
      const ssh = this.ssh(h);
      l.ssh = ssh;
      const saved = { use: h.use, runnerId: h.runnerId, guest: h.guest, runtimeId: h.runtimeId, mode: h.mode, bun: h.bun };
      let f;
      let trial = false;
      let joining = false;
      let retiring = false;
      try {
        f = existingRunner(await ssh.probe(), this.appProtocol());
        l.existing = f;
        if (f.state !== 'capable') throw new HostError(`${PRODUCT_NAME} hasn't found a runner it can use on ${h.alias} any more. Check again.`, 'stale');
        const taken = this.runnerIdTaken(f.runnerId, h);
        if (taken) throw new HostError(`Tether on this computer already uses that runner as ${taken}.`, 'existing_taken');
        // The trial: the host as a guest in memory only; hosts.json keeps its own setup until verified.
        trial = true;
        l.switchSaved = saved;
        Object.assign(h, this.guestFields(f));
        await ssh.prepareGuestFolder();
        joining = true;
        try {
          await ssh.joinRunner(f, this.guestEndpoint(h), this.instance);
        } catch (e) {
          // Refused before writing anything: there is nothing to take away there.
          if (JOIN_REFUSALS.has(e?.code)) joining = false;
          throw e;
        }
        // The tunnel to this computer's socket there (the own runner's tunnel ends: it runs on), then
        // the runner connected here under its id (the server takes that id only with its token).
        await this.connectNow(h);
        if (!this.runnerOf(h)) throw new HostError(`${f.runnerId} on ${h.alias} didn't connect to this computer.`, 'runner_not_connected');
        retiring = true;
        try {
          await ssh.retireOwnRunner(this.instance);
        } catch (e) {
          // Another computer's install: nothing of this one's runs there, and theirs is left alone.
          if (e?.code !== 'other_instance') throw e;
        }
        l.switchSaved = undefined;
        this.save();
        if (saved.runnerId && saved.runnerId !== f.runnerId && !this.runnerIdTaken(saved.runnerId, h)) dropToken(this.o.tokensFile, saved.runnerId);
        this.log(`host ${h.alias}: switched to the runner already there (${h.runnerId})`);
      } catch (e) {
        const notes = trial ? await this.rollBackSwitch(h, ssh, { saved, f, joining, retiring }) : [];
        reinstall = notes.includes('reinstall');
        const said = notes.filter((n) => n !== 'reinstall');
        l.error = [e?.message ?? String(e), ...said].join(' ');
        this.log(`host ${h.alias}: switch failed, rolled back: ${e?.message ?? e}${said.length ? ` (${said.join(' ')})` : ''}`);
        if (said.length && e instanceof Error) e.message = l.error;
        throw e;
      } finally {
        l.busy = undefined;
        l.ssh = undefined;
        this.changed();
      }
    }).catch(async (e) => {
      // Its own runner couldn't be started again as it was (its service went): today's setup puts it back.
      if (reinstall) {
        await this.setup(id).catch(() => {});
        // The setup cleared the page's error: the switch's is what the person asked about.
        this.liveOf(id).error = e?.message ?? String(e);
        this.changed();
      }
      throw e;
    });
    // Switched and verified: the checklist as a guest (join, connect, harnesses), shown on its page.
    return this.setup(id);
  }

  /**
   * Undoes a switch that failed part way (switchToExisting): this computer's file in the runner's
   * folder goes, the host's own fields come back, the adopted runner's token goes, and its own
   * runner runs (started again if the retire had stopped it) and connects again when it was wanted.
   * Returns what the person should know beyond the error ('reinstall': its service must be set up
   * again, which the caller does once the lock is free).
   */
  async rollBackSwitch(h, ssh, { saved, f, joining, retiring }) {
    const l = this.liveOf(h.id);
    const notes = [`Nothing was switched: ${h.alias} keeps this computer's own runner.`];
    // The tunnel to the guest's socket, if it was started (the own one is left as it is otherwise).
    if (l.tunnel && l.tunnelFor !== `${this.remoteSocket({ ...h, ...saved })}\0${h.alias}`) {
      l.tunnel.stop();
      l.tunnel = undefined;
      l.tunnelFor = undefined;
    }
    if (joining && f?.upstreamsDir && !this.closed) {
      try {
        await ssh.leaveRunner(f.upstreamsDir, this.instance);
      } catch {
        notes.push(`This computer's file may still be in ${f.upstreamsDir} on ${h.alias} (desktop-${this.instance}.json): remove it there.`);
      }
    }
    Object.assign(h, saved);
    l.switchSaved = undefined;
    l.guestError = false;
    this.save();
    if (f?.runnerId && f.runnerId !== saved.runnerId && !this.runnerIdTaken(f.runnerId, h)) dropToken(this.o.tokensFile, f.runnerId);
    if (retiring && !this.closed) {
      let running = false;
      try {
        running = (await ssh.ensureRunning(this.instance)).running;
      } catch {}
      if (!running) notes.push('reinstall');
    }
    if (h.setupDone && h.connect !== false && !this.closed) this.tunnelFor(h).start();
    return notes;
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
    const h = this.host(id);
    if (h.use === 'guest') return Promise.reject(new HostError(`${h.alias} uses the runner already there: there's nothing to take over.`, 'guest_no_update'));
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
    const remoteSocket = this.remoteSocket(h);
    if (l.tunnel && l.tunnelFor === `${remoteSocket}\0${h.alias}`) return l.tunnel;
    l.tunnel?.stop();
    const ssh = this.ssh(h);
    const tunnel = new HostTunnel({
      alias: h.alias,
      remoteSocket,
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
          if (h.use === 'guest') return this.guestEnsure(h, ssh, tunnel);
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
    l.tunnelFor = `${remoteSocket}\0${h.alias}`;
    return tunnel;
  }

  /**
   * A guest's check before each connect, CHECK ONLY: its runner must run and its file be in the
   * runner's folder. Neither is fixed from here: the runner is started by its own service (or the
   * person), and a file someone removed there is put back only by Check again.
   */
  async guestEnsure(h, ssh, tunnel) {
    const l = this.liveOf(h.id);
    const g = { runnerId: h.runnerId, upstreamsDir: h.guest?.upstreamsDir, service: h.guest?.service };
    const r = await ssh.guestCheck(g, this.instance, { clearSocket: true });
    let e;
    const name = h.guest?.name && h.guest.name !== h.runnerId ? `${h.guest.name} (${h.runnerId})` : h.runnerId;
    if (!r.running) {
      e = r.serviceActive
        ? new HostError(`${name} on ${h.alias} runs, but doesn't take another app any more (it was restarted without TETHER_UPSTREAMS_DIR?). On ${h.alias}, add TETHER_UPSTREAMS_DIR=1 to its runner.env and restart it. Tether on this computer never changes or restarts it for you.`, 'guest_not_joinable')
        : new HostError(`${name} on ${h.alias} isn't running. On ${h.alias}, start it (systemctl --user start ${h.guest?.service || 'tether-runner'}); Tether on this computer never starts it for you. It connects again once it runs.`, 'guest_runner_down');
    } else if (!r.joined) {
      e = new HostError(`This computer's file in ${h.guest?.upstreamsDir ?? "the runner's folder"} on ${h.alias} is gone, so its runner doesn't connect here. Check again to put it back.`, 'guest_not_joined');
    }
    if (e) {
      l.error = e.message;
      l.guestError = true;
      this.changed();
      throw e;
    }
    if (l.guestError) {
      l.error = undefined;
      l.guestError = false;
      this.changed();
    }
    return { running: true, started: false };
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
        const secs = Math.round((this.o.runnerWaitMs ?? RUNNER_WAIT_MS) / 1000);
        if (h.use === 'guest') {
          // Not this app's runner: its log is its service's (journalctl), not in ~/.tether.
          const svc = h.guest?.service || 'tether-runner';
          done(reject, new HostError(`${h.guest?.name ?? h.runnerId} on ${h.alias} didn't connect to this computer within ${secs} seconds.${tunnel.detail ? ` ${tunnel.detail}` : ''} It reads its folder every 5 seconds; on ${h.alias}, "journalctl --user -u ${svc}" shows why it didn't.`, 'runner_not_connected'));
          return;
        }
        let log = [];
        try {
          log = await this.ssh(h).runnerLog();
        } catch {}
        const e = new HostError(`The runner on ${h.alias} didn't connect within ${secs} seconds.${tunnel.detail ? ` ${tunnel.detail}` : ''} The end of its log is below.`, 'runner_not_connected');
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
    // Already trying (Retry after a failed try): the next try starts now instead of after its wait.
    const tunnel = this.tunnelFor(h);
    if (!tunnel.wanted) tunnel.start();
    else tunnel.retryNow();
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
        // A guest takes away only its own file and socket: the runner there stays as it is.
        if (!forget && h.home && h.use === 'guest') {
          if (h.guest?.upstreamsDir) await this.ssh(h).leaveRunner(h.guest.upstreamsDir, this.instance);
        } else if (!forget && h.home) await this.ssh(h).removeAll(this.instance);
      } catch (e) {
        l.busy = undefined;
        l.error = e?.message ?? String(e);
        this.changed();
        throw e;
      }
      if (h.runnerId && !this.runnerIdTaken(h.runnerId, h)) dropToken(this.o.tokensFile, h.runnerId);
      this.hosts = this.hosts.filter((x) => x.id !== id);
      this.live.delete(id);
      this.save();
      this.log(`host removed: ${h.alias}${forget ? ' (forgotten only)' : ''}`);
      this.changed();
    });
  }
}

module.exports = { appInstance, existingView, guestLabel, HostManager, validateHostId, runnerIdFor, cleanName, HOST_ID };
