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
//
// Signed in with Foliation (docs/notes/foliation-signin.md §4.2, §5), a guest host can be reached
// through the web app instead (`via`, "Connect through"): its runner is already on the web app, so
// nothing changes on the host. Its SSH tunnel stays off; this app's file in the runner's folder stays,
// for the fallback. 'foliation': when the web app hasn't listed it for FALLBACK_MS (Foliation down, or
// the runner's link to it), the tunnel connects; once the web app has listed it for RECOVER_MS straight,
// the tunnel ends again (SSH is preferred while both are up: the local server shows it from here).
// 'foliation-only' never tunnels. Its Always connect is kept (`alwaysBefore`) and comes back with SSH,
// or when the person signs out of Foliation. Runners on the web app that aren't hosts here show by
// themselves (the cloud bridge); the person can hide them (`hiddenCloud`).
//
// A host this app set up itself (own mode) moves too, with the person's click (moveOwn, §5 "Own mode,
// no other runner"): its runner gets TETHER_UPSTREAMS_DIR=1 (an Update-runner restart, only when nothing
// runs there), a Foliation service token named exactly after its runner id (host-web.cjs; a host whose
// id can't be one, `runner-mac-…` above all, gets a new id first), and that token in
// ~/.tether/config/upstreams.d/cloud.json (on stdin, never an argument). Once the web app lists it and
// its runner over SSH says it is connected there, the tunnel goes off as for a guest. Any failure
// rolls back: the file goes, the token is revoked, the tunnel stays. Take off the web app does the same
// later. A host that also runs the web app's tether-runner (two runners) is never moved by the app: its
// page guides the person through README "Moving a host to one runner" in assisted terminals
// (host-assist.cjs MOVE_SCRIPTS), each shown first and run only on Enter, after a confirm.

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
const { MOVE_FIXES, MOVE_SCRIPTS } = require('./host-assist.cjs');
const { webTokenName } = require('./host-web.cjs');
const { busySessions } = require('./quit.cjs');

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
/** "Connect through": SSH only (as before Foliation), Foliation falling back to SSH, Foliation only. */
const VIAS = new Set(['ssh', 'foliation', 'foliation-only']);
/** A host reached through Foliation that the web app hasn't listed this long connects over SSH. */
const FALLBACK_MS = 30_000;
/** ...and goes back to Foliation once the web app has listed it this long without a break. */
const RECOVER_MS = 120_000;
/** A runner id as the wire takes it (shared/wire.ts isId), for the hidden list. */
const RUNNER_ID = /^[^\0-\x1f\x7f]{1,128}$/u;
const HIDDEN_MAX = 200;
const viaOf = (h) => (VIAS.has(h.via) ? h.via : 'ssh');
/** How long a move to Foliation waits for the web app to list the host's runner (and the runner to say so). */
const MOVE_WAIT_MS = 60_000;
/** A confirm for a step of the guided move counts this long (the terminal opens right after it). */
const CONFIRM_MS = 120_000;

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

/**
 * A new id for an own-mode host whose id can't name its web app token (host-web.cjs webTokenName):
 * `runner-mac-…` (the person's Mac's prefix on the web app; from before runnerIdFor refused it) becomes
 * `runner-host-mac-…`, and one too long for Foliation's 40 characters is cut. Unique among `taken`.
 */
function webRunnerIdFor(old, taken) {
  let slug = String(old || '').replace(/^runner-/u, '').replace(/[^a-z0-9-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'host';
  if (slug === 'mac' || slug.startsWith('mac-')) slug = `host-${slug}`;
  for (let n = 1; ; n++) {
    const suffix = n > 1 ? `-${n}` : '';
    const id = `runner-${slug.slice(0, 33 - suffix.length).replace(/-+$/u, '') || 'host'}${suffix}`;
    if (!taken.has(id) && webTokenName(id)) return id;
  }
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
   *   tunnelBackoff?: number[], runnerWaitMs?: number, now?: () => number, fallbackMs?: number, recoverMs?: number }} o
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
      if (h.via !== undefined && (!VIAS.has(h.via) || h.via === 'ssh')) delete h.via;
      // Reached through Foliation: no tunnel at launch (the fallback starts one when it must).
      h.connect = h.via ? false : h.always;
    }
    /** runner ids on the web app the person hid here (not hosts) */
    this.hiddenCloud = new Set((Array.isArray(saved?.hiddenCloud) ? saved.hiddenCloud : []).filter((id) => typeof id === 'string' && RUNNER_ID.test(id) && !this.hosts.some((h) => h.runnerId === id)).slice(0, HIDDEN_MAX));
    this.now = o.now ?? Date.now;
    /** the local server's link to the web app (its `cloud` frame), for what the pages say */
    this.link = undefined;
    /** the web app's host (the `cloud` frame's): what a host's runner must say it is connected to */
    this.linkHost = undefined;
    /** id → { steps, busy, scan, lingerCommand, error, tunnel, tunnelState, detail, ssh } (not saved) */
    this.live = new Map();
    this.locks = new Map();
    this.runtimeCache = undefined;
    this.release = undefined;
    this.closed = false;
    o.client?.on('runners', () => {
      this.evaluatePaths();
      this.changed();
    });
    o.client?.on('cloud', (state, host) => {
      this.link = state;
      this.linkHost = host;
      this.evaluatePaths();
      this.changed();
    });
  }

  /** The token names hosts.json keeps (prepareTokens keeps these). */
  static tokenNames(file) {
    const saved = readJson(file);
    return (Array.isArray(saved?.hosts) ? saved.hosts : []).map((h) => h?.runnerId).filter((id) => hostTokenName(id));
  }

  save() {
    // A host in a Switch's trial (switchToExisting) is saved as it was until the switch is verified.
    // A runner id that became a host's (joined, switched) is never hidden.
    let pruned = false;
    for (const h of this.hosts) if (h.runnerId && this.hiddenCloud?.delete(h.runnerId)) pruned = true;
    if (pruned) queueMicrotask(() => this.emit('hidden', this.cloudHidden()));
    const hosts = this.hosts.map((h) => (this.live.get(h.id)?.switchSaved ? { ...h, ...this.live.get(h.id).switchSaved } : h));
    writePrivateJson(this.o.file, { hosts, ...(this.hiddenCloud.size ? { hiddenCloud: [...this.hiddenCloud] } : {}) });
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

  /** The runner on a host connected to the local server (over SSH), or undefined. Never one reached through the web app. */
  runnerOf(h) {
    const r = h.runnerId ? this.o.client?.runners?.get(h.runnerId) : undefined;
    return r && r.via !== 'cloud' ? r : undefined;
  }

  /** Whether the web app on Foliation lists the host's runner now (the cloud bridge: shown from there, or here and there). */
  onWebApp(h) {
    const r = h.runnerId ? this.o.client?.runners?.get(h.runnerId) : undefined;
    return !!r && (r.via === 'cloud' || r.alsoVia === 'cloud');
  }

  /**
   * Whether the host's own runner, reached over SSH, says it is connected to this web app (its hello's
   * `upstreams`: a cloud one labelled with the web app's host). A runner id alone proves nothing: any
   * runner on the web app could carry the same one, and only the one over SSH is surely the host's.
   */
  vouched(h) {
    const r = this.runnerOf(h);
    const host = this.linkHost;
    return !!r && !!host && Array.isArray(r.upstreams) && r.upstreams.some((u) => u?.kind === 'cloud' && u.connected === true && u.label === host);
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
    const via = viaOf(h);
    const web = this.onWebApp(h);
    const throughWeb = via !== 'ssh' && web && !runner;
    let state;
    if (l.busy === 'remove') state = 'removing';
    else if (l.busy) state = 'setting_up';
    else if (runner || throughWeb) state = 'connected';
    else if (!h.setupDone || l.steps.some((s) => s.status === 'failed' || s.status === 'action')) state = 'attention';
    else if (l.tunnelState === 'connecting' || l.tunnelState === 'up') state = 'connecting';
    else if (l.tunnelState === 'down') state = 'reconnecting';
    // Through Foliation, waiting for the web app to list it (or for the fallback's tunnel).
    else if (via !== 'ssh') state = 'connecting';
    else state = 'disconnected';
    // Foliation only, and the web app hasn't listed it for a while: why, while it keeps waiting.
    const webFailure =
      via === 'foliation-only' && !runner && !web && h.setupDone && l.downSince !== undefined && this.now() - l.downSince >= (this.o.fallbackMs ?? FALLBACK_MS)
        ? this.link === 'connected'
          ? `The web app doesn't list ${h.runnerId} now: its runner isn't connected to Foliation. Connect through is set to Foliation only, so Tether doesn't use SSH.`
          : `Foliation can't be reached from this Mac. Connect through is set to Foliation only, so Tether doesn't use SSH.`
        : null;
    let appRuntime;
    try {
      appRuntime = this.runtimeCache?.id;
    } catch {}
    const guest = h.use === 'guest';
    const updateAvailable = !guest && !!(h.setupDone && h.runtimeId && appRuntime && h.runtimeId !== appRuntime);
    // Own mode with the web app's tether-runner beside it (the last check found it): the guided move.
    const twoRunners = !guest && !!h.setupDone && !!l.existing && l.existing.state !== 'none';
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
      /** connects when the app opens; else only on Connect (SSH only; through Foliation it comes back with SSH) */
      always: !!h.always,
      /** Connect through: ssh (only), foliation (falling back to SSH), foliation-only */
      via,
      /** through Foliation: Always connect as it comes back with SSH */
      alwaysBefore: via !== 'ssh' && typeof h.alwaysBefore === 'boolean' ? h.alwaysBefore : null,
      /** how it is reached now: ssh (its runner is here), foliation (through the web app), or null (neither) */
      path: runner ? 'ssh' : throughWeb ? 'foliation' : null,
      /** through Foliation, but over SSH now: the web app hasn't listed it for a while */
      fallback: via === 'foliation' && !!l.fallback,
      /** the web app on Foliation lists its runner now */
      onWebApp: web,
      /** ...and its runner, over SSH, says it is connected to that web app: the same runner (a move needs it) */
      webAppChecked: web && this.vouched(h),
      /** the local server's link to the web app (null: never signed in this run) */
      link: this.link ?? null,
      setupDone: !!h.setupDone,
      state,
      busy: l.busy ?? null,
      /** the tunnel: stopped, connecting, up, down (retrying) */
      tunnel: l.tunnelState,
      detail: l.detail || '',
      /** why the last try to connect failed, while it keeps trying (cleared once up or stopped) */
      failure: webFailure ?? ((l.tunnelState === 'connecting' || l.tunnelState === 'down') && l.tunnel?.failure ? l.tunnel.failure : null),
      steps: l.steps,
      os: h.os ?? null,
      osVersion: h.osVersion ?? null,
      arch: h.arch ?? null,
      mode: guest ? null : (h.mode ?? null),
      runtimeId: guest ? null : (h.runtimeId ?? null),
      appRuntimeId: appRuntime ?? null,
      updateAvailable,
      /** own mode on the web app (moveOwn): its token's name, expiry and the web app's host; no secret */
      web: !guest && h.web ? { name: h.web.name, expiresAt: h.web.expiresAt ?? null, label: h.web.label ?? null } : null,
      /** signed in to Foliation now (a moved host's token can be revoked only then) */
      signedIn: !!this.o.web?.signedIn?.(),
      /** taken off the web app, but its token (its runner id's name) still waits to be revoked: valid until then */
      webTokenLeft: !guest && !h.web && (h.webLeft ?? h.runnerId) && (this.o.web?.unrevoked?.() ?? []).includes(h.webLeft ?? h.runnerId) ? (h.webLeft ?? h.runnerId) : null,
      /** own mode, also running the web app's runner: moved only through the guided steps */
      twoRunners,
      /** own mode, not on the web app: what Move to Foliation would do there (update first, restart, a new id) */
      ownMove:
        !guest && h.setupDone && !h.web && !twoRunners
          ? { update: updateAvailable, restart: !h.upstreams || !webTokenName(h.runnerId), newId: webTokenName(h.runnerId) ? null : webRunnerIdFor(h.runnerId, new Set(this.hosts.filter((x) => x !== h).map((x) => x.runnerId).filter(Boolean))) }
          : null,
      /** the guided move to one runner: each step's script (shown before it runs), how each ended, whether work runs */
      oneRunner: twoRunners || h.oneRunner ? { done: { ...(h.oneRunner?.done ?? {}) }, idle: l.idle ?? null, commands: MOVE_SCRIPTS, switched: guest } : null,
      /** what a move to Foliation is doing now */
      moveNote: l.moveNote ?? null,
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
  setup(id, { update = false, takeOver = false, beforeRestart } = {}) {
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
        // A host moved to Foliation keeps TETHER_UPSTREAMS_DIR (its cloud file); one asked to (moveOwn) gets it.
        upstreams: (v) => !!h.upstreams || v.installedUpstreams === 'yes',
        runnerEnv: (v) =>
          scripts.runnerEnvFor({
            home: h.home,
            runnerId: h.runnerId,
            upstreams: ctx.upstreams(v),
            path: scripts.runnerPathFor(v.loginPath, h.home, dirname(ctx.bun)),
            extra: Object.fromEntries(Object.entries(this.env).filter(([k]) => /^TETHER_(FAKE|TEST)_/u.test(k))),
          }),
        connect: () => this.connectNow(h),
        harnesses: () => this.harnesses(h),
        ...(beforeRestart ? { beforeRestart } : {}),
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
        // Through Foliation the check's tunnel ends again (unless the fallback wants it): the check
        // only proved the SSH way still works.
        this.patch(h, { setupDone: true, connect: viaOf(h) === 'ssh', ...(h.use ? {} : { use: 'own' }) });
        if (!this.wantsTunnel(h)) this.stopTunnel(h);
        l.lingerCommand = undefined;
        this.log(`host ${h.alias}: ready`);
      } else if (!this.runnerOf(h) && !this.wantsTunnel(h)) {
        this.stopTunnel(h);
      }
      this.evaluatePaths();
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
      const saved = { use: h.use, runnerId: h.runnerId, guest: h.guest, runtimeId: h.runtimeId, mode: h.mode, bun: h.bun, web: h.web, upstreams: h.upstreams };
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
        // The guided move goes on as a guest: the merge's steps are to be done (again) from here.
        if (h.oneRunner) {
          const { move_dry_run: _d, move_merge: _m, ...before } = h.oneRunner.done ?? {};
          h.oneRunner = { ...h.oneRunner, done: before };
        }
        // Its own runner was on the web app (moveOwn): that runner is retired, its token goes too.
        const webToken = h.web;
        delete h.web;
        delete h.upstreams;
        this.save();
        if (webToken) void this.o.web?.revoke(webToken);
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
    if (MOVE_FIXES.has(fix)) {
      // A step of the guided move: only right after the person's confirm of that very step.
      const c = l.moveConfirm;
      l.moveConfirm = undefined;
      if (!c || c.step !== fix || this.now() - c.at > CONFIRM_MS) throw new HostError('Confirm the step first.', 'not_confirmed');
      return this.ssh(h).assistedCommand(fix);
    }
    if (fix === 'sudo_linger') {
      if (!l.lingerCommand) throw new HostError('Check the host again first.', 'stale');
      const user = /enable-linger (\S+)$/u.exec(l.lingerCommand)?.[1];
      return this.ssh(h).assistedCommand('sudo_linger', { user });
    }
    return this.ssh(h).assistedCommand(fix, { os: h.os, osVersion: h.osVersion });
  }

  /**
   * An assisted fix's terminal ended: check the host again. A step of the guided move records how it
   * ended; the host is checked again after the steps that start tether-runner (it is meant to be
   * stopped after the others).
   */
  afterAssist(id, fix, code) {
    if (MOVE_FIXES.has(fix)) {
      const h = this.hosts.find((x) => x.id === id);
      if (!h) return;
      this.movedStep(h, fix, code);
      this.changed();
      if (fix !== 'move_start' && fix !== 'move_merge') return;
    }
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

  /** Whether the host's SSH tunnel should be up now: SSH only, as Connect and Disconnect left it; through Foliation, while it falls back. */
  wantsTunnel(h) {
    return viaOf(h) === 'ssh' ? h.connect !== false : !!this.liveOf(h.id).fallback;
  }

  /** Connect: a host set up already connects; one that isn't runs its setup (which connects at the end). */
  async connect(id) {
    const h = this.host(id);
    if (viaOf(h) !== 'ssh' && h.setupDone) {
      // Through Foliation there is nothing to connect: only a fallback's tunnel tries again now.
      const t = this.liveOf(id).fallback ? this.liveOf(id).tunnel : undefined;
      if (t?.wanted) t.retryNow();
      this.changed();
      return;
    }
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
    if (viaOf(h) !== 'ssh') throw new HostError(`${h.name} is reached through Foliation. To disconnect it, set Connect through to SSH only first.`, 'via_foliation');
    this.patch(h, { connect: false });
    this.stopTunnel(h);
    this.changed();
  }

  /** Always connect: on connects now (a host set up and not connected) and whenever the app opens. */
  setAlways(id, on) {
    const h = this.host(id);
    // Through Foliation: kept for when it goes back to SSH.
    if (viaOf(h) !== 'ssh') return void this.patch(h, { alwaysBefore: !!on });
    this.patch(h, { always: !!on });
    if (on && h.setupDone && !this.liveOf(id).busy && this.liveOf(id).tunnelState === 'stopped' && !this.runnerOf(h)) void this.connect(id).catch(() => {});
    this.changed();
  }

  /** At launch: the hosts set to Always connect connect; the rest wait for Connect. */
  startAll() {
    for (const h of this.hosts) {
      if (h.setupDone && h.always && viaOf(h) === 'ssh') this.tunnelFor(h).start();
    }
    // Through Foliation: waits for the web app to list it, the fallback's clock starting now.
    this.evaluatePaths();
    this.changed();
  }

  // ---- Foliation: "Connect through", the fallback, sign-out ------------------------------------

  /**
   * Connect through: 'ssh' (only), 'foliation' (falling back to SSH) or 'foliation-only'. Moving a
   * host from SSH needs nothing on the host, so only a guest (its runner is the web app's) moves here,
   * and only once the web app lists its runner now (the cloud bridge). Its Always connect is kept and
   * its tunnel ends; this app's file in its runner's folder stays, for the fallback. Back to SSH: the
   * tunnel connects now and Always connect is what it was.
   */
  async setVia(id, via) {
    if (!VIAS.has(via)) throw new Error('Invalid choice.');
    const h = this.host(id);
    return this.withLock(id, async () => {
      const was = viaOf(h);
      if (via === was) return;
      const l = this.liveOf(id);
      if (via === 'ssh') {
        this.backToSsh(h);
        this.log(`host ${h.alias}: connects through SSH again`);
      } else {
        // A guest's runner is the web app's already; an own-mode host's is once moved there (moveOwn: `web`).
        if ((h.use !== 'guest' && !h.web) || !h.setupDone) {
          throw new HostError(h.setupDone ? `${h.name} needs changes on ${h.alias} to be reached through Foliation (its runner isn't on the web app): use Move to Foliation on its page. It stays on SSH.` : `${h.name} isn't set up yet.`, 'needs_host_change');
        }
        if (was === 'ssh') {
          // Before anything changes: the web app has its runner now, and that runner (asked over SSH)
          // says it is connected to this web app, so the one there is this host's.
          if (!this.onWebApp(h)) {
            const where = this.link === 'connected' ? "the web app doesn't list it now (is its runner connected to the web app?)" : "this Mac isn't connected to the web app now";
            throw new HostError(`${h.name} stays on SSH: ${where}.`, 'not_on_web_app');
          }
          if (!this.runnerOf(h)) throw new HostError(`Connect ${h.name} over SSH first: Tether asks its runner there whether it is the one on the web app.`, 'not_checked');
          if (!this.vouched(h)) throw new HostError(`${h.name} stays on SSH: its runner (${h.runnerId}) doesn't say it is connected to ${this.linkHost ?? 'the web app'}, so the one the web app lists may be another runner.`, 'not_checked');
          this.patch(h, { via, alwaysBefore: !!h.always, always: false, connect: false });
          l.fallback = false;
          l.downSince = undefined;
          l.upSince = this.now();
          this.stopTunnel(h);
          this.log(`host ${h.alias}: connects through Foliation${via === 'foliation-only' ? ' only' : ''} (${h.runnerId})`);
        } else {
          this.patch(h, { via });
          this.log(`host ${h.alias}: connect through ${via}`);
        }
      }
      this.evaluatePaths();
      this.changed();
    });
  }

  /** A host back on SSH only: its Always connect as it was, and its tunnel up now. */
  backToSsh(h) {
    const l = this.liveOf(h.id);
    const always = typeof h.alwaysBefore === 'boolean' ? h.alwaysBefore : !!h.always;
    delete h.via;
    delete h.alwaysBefore;
    this.patch(h, { always, connect: true });
    l.fallback = false;
    l.downSince = undefined;
    l.upSince = undefined;
    if (h.setupDone && !l.busy && !this.closed) {
      const t = this.tunnelFor(h);
      if (!t.wanted) t.start();
    }
  }

  /** Signed out of Foliation (the person's Sign out): every host goes back to SSH, connected now, with its Always connect. */
  signedOut() {
    for (const h of this.hosts) {
      if (viaOf(h) === 'ssh') continue;
      this.backToSsh(h);
      this.log(`host ${h.alias}: back on SSH (signed out of Foliation)`);
    }
    this.evaluatePaths();
    this.changed();
  }

  // ---- own mode on Foliation (moveOwn), and the guided move to one runner -----------------------

  /** The sessions working on the host's runner now (titles), from its own list over SSH; throws when it can't tell. */
  async busyOn(h) {
    if (!this.runnerOf(h)) throw new HostError(`Connect ${h.name} over SSH first: Tether checks that nothing runs on its runner before it restarts or stops anything there.`, 'not_connected');
    const res = await this.o.client.rpc(h.runnerId, 'listSessions', {}, 10_000);
    const busy = busySessions(Array.isArray(res?.sessions) ? res.sessions : []);
    return busy.map((x) => x.title || x.projectPath?.split('/').filter(Boolean).pop() || x.id).slice(0, 12);
  }

  /** "Let work finish": what still works on this app's runner there, for the page (the guided move's first step). */
  async checkIdle(id) {
    const h = this.host(id);
    const l = this.liveOf(id);
    try {
      const busy = await this.busyOn(h);
      l.idle = { known: true, busy, at: this.now() };
    } catch (e) {
      l.idle = { known: false, busy: [], why: e?.message ?? String(e), at: this.now() };
    }
    this.changed();
    return l.idle;
  }

  /** Waits until `ok()` holds (looked at whenever the runner list changes), at most `ms`. */
  waitFor(ok, ms) {
    if (ok()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (v) => {
        clearTimeout(timer);
        this.o.client?.off('runners', on);
        resolve(v);
      };
      const on = () => ok() && done(true);
      const timer = setTimeout(() => done(ok()), ms);
      this.o.client?.on('runners', on);
    });
  }

  /**
   * Move to Foliation for a host this app set up itself, with no other Tether runner there
   * (foliation-signin.md §5): its runner must be the app's current one (else Update runner first), it
   * gets TETHER_UPSTREAMS_DIR=1 (restarted, only when nothing runs there; a host whose id can't name a
   * web app token gets a new id in the same restart), then a service token named after its runner id,
   * written into its upstreams folder on stdin. Once the web app lists that id and the runner over SSH
   * says it is connected there, the tunnel goes off (as setVia does for a guest). Any failure after the
   * token: the file goes, the token is revoked, the tunnel stays as it was. A guest, or a host already on
   * the web app, just moves (setVia).
   */
  async moveOwn(id, via = 'foliation') {
    if (via !== 'foliation' && via !== 'foliation-only') throw new Error('Invalid choice.');
    const h = this.host(id);
    if (h.use === 'guest' || h.web) return this.setVia(id, via);
    const l = this.liveOf(id);
    const web = this.o.web;
    if (!h.setupDone || !h.home || !h.runnerId) throw new HostError(`${h.name} isn't set up yet.`, 'not_set_up');
    if (l.busy || l.moving) throw new HostError(`${h.name} is busy (${l.busy ?? 'moving'}). Try again when it's done.`, 'busy');
    if (!web?.signedIn()) throw new HostError('Sign in to Foliation first (Settings → Foliation).', 'not_signed_in');
    if (this.link !== 'connected' || !this.linkHost) throw new HostError(`${h.name} stays on SSH: this Mac isn't connected to the web app now.`, 'not_on_web_app');
    const where = web.where();
    if (where.label !== this.linkHost) throw new HostError(`This Mac is connected to ${this.linkHost}, not ${where.label}. Try again in a moment.`, 'not_on_web_app');
    if (!this.runnerOf(h)) throw new HostError(`Connect ${h.name} over SSH first: Tether checks its runner there before it changes anything.`, 'not_connected');
    let appRuntime;
    try {
      appRuntime = this.runtimeInfo().id;
    } catch {}
    if (h.runtimeId && appRuntime && h.runtimeId !== appRuntime) throw new HostError(`Update the runner on ${h.alias} first (Update runner): the one there is older than this app's.`, 'needs_update');
    const done = (note) => {
      l.moveNote = note;
      this.changed();
    };
    // One move at a time per host, from its first check on (the restart and the lock come later).
    l.moving = true;
    try {
      // Another Tether runner there (the web app's tether-runner): two runners, only the guided move.
      done(`Checking ${h.alias}…`);
      const values = await this.ssh(h).probe();
      l.existing = existingRunner(values, this.appProtocol());
      if (l.existing.state !== 'none') throw new HostError(`${h.alias} also runs another Tether runner${l.existing.runnerId ? ` (${l.existing.runnerId})` : ''}. Tether doesn't move a host with two runners by itself: follow the steps on its page (one runner, then Foliation).`, 'two_runners');
      // Its runner.env has it already (no restart): said so on its page from now on.
      if (values.installedUpstreams === 'yes' && !h.upstreams) this.patch(h, { upstreams: true });
      const old = h.runnerId;
      const reId = !webTokenName(old);
      if (values.installedUpstreams !== 'yes' || reId) {
        // A restart: only when nothing works there (the person's sessions would stop).
        const busy = await this.busyOn(h);
        if (busy.length) throw new HostError(`Still working on ${h.alias}: ${busy.join(', ')}. Tether restarts its runner for this, so move it once they finish.`, 'not_idle');
        const next = reId ? webRunnerIdFor(old, new Set(this.hosts.filter((x) => x !== h).map((x) => x.runnerId).filter(Boolean))) : old;
        done(reId ? `Restarting the runner on ${h.alias} as ${next}, taking the web app too…` : `Restarting the runner on ${h.alias}, taking the web app too…`);
        // Saved as it was until the restart is verified (save() writes switchSaved over it): a failed or
        // interrupted restart never leaves a new id or TETHER_UPSTREAMS_DIR asked for, which a later
        // Check again would otherwise install with a restart that nobody checked was safe.
        const before = { runnerId: old, upstreams: h.upstreams };
        l.switchSaved = before;
        Object.assign(h, { upstreams: true, runnerId: next });
        if (reId) this.log(`host ${h.alias}: new runner id ${next} (was ${old}, which can't be a web app runner's)`);
        let r;
        try {
          r = await this.setup(id, {
            update: true,
            // Right before the restart, again: the checklist before it takes a while.
            beforeRestart: async () => {
              const now = await this.busyOn({ ...h, runnerId: old });
              if (now.length) throw new HostError(`Still working on ${h.alias}: ${now.join(', ')}. Tether restarts its runner for this, so move it once they finish.`, 'not_idle');
            },
          });
        } finally {
          if (!r?.ok) await this.undoRestart(h, before, next);
        }
        if (!r?.ok) throw new HostError(`The runner on ${h.alias} didn't restart with the web app turned on: its checklist says why. Nothing is on the web app.`, 'move_restart');
        l.switchSaved = undefined;
        this.save();
        if (reId && !this.runnerIdTaken(old, h)) dropToken(this.o.tokensFile, old);
      }
      await this.withLock(id, async () => {
        if (this.closed || !this.hosts.includes(h)) throw new HostError('Cancelled.', 'cancelled');
        l.busy = 'move';
        l.error = undefined;
        // The web app may have changed during the restart: the token is made and written for one web app.
        const now = web.where();
        if (now.url !== where.url || now.label !== where.label || now.label !== this.linkHost) throw new HostError(`The web app changed while ${h.name} was moving. Nothing is on the web app: try again.`, 'not_on_web_app');
        done(`Making ${h.runnerId}'s web app token…`);
        const ssh = this.ssh(h);
        const dir = scripts.ownUpstreamsDir(h.home);
        const t = await web.mint(h.runnerId);
        // Its id first (no secret), so a crash from here leaves a token the app can revoke.
        this.patch(h, { web: { id: t.id, name: t.name, org: t.org, slug: t.slug, baseUrl: t.baseUrl, expiresAt: t.expiresAt, issuedAt: t.issuedAt, label: where.label } });
        try {
          done(`Putting the token on ${h.alias}…`);
          await ssh.writeCloudUpstream(h.runnerId, dir, { url: where.url, token: t.token, kind: 'cloud', label: where.label }, this.instance);
          done(`Waiting for ${h.runnerId} on the web app…`);
          const secs = Math.round((this.o.moveWaitMs ?? MOVE_WAIT_MS) / 1000);
          if (!(await this.waitFor(() => this.onWebApp(h) && this.vouched(h), this.o.moveWaitMs ?? MOVE_WAIT_MS))) {
            throw new HostError(`${h.runnerId} didn't show up on the web app within ${secs} seconds (its runner reads its folder every 5 seconds; ~/.tether/logs/runner.log on ${h.alias} says why). It stays on SSH.`, 'move_not_online');
          }
          this.patch(h, { via, alwaysBefore: !!h.always, always: false, connect: false });
          l.fallback = false;
          l.downSince = undefined;
          l.upSince = this.now();
          this.stopTunnel(h);
          this.log(`host ${h.alias}: moved to Foliation as ${h.runnerId}`);
        } catch (e) {
          const notes = await this.takeOffWeb(h, ssh);
          if (notes.length && e instanceof Error) e.message = [e.message, ...notes].join(' ');
          throw e;
        }
      });
    } catch (e) {
      l.error = e?.message ?? String(e);
      throw e;
    } finally {
      l.moving = false;
      if (l.busy === 'move') l.busy = undefined;
      l.moveNote = undefined;
      this.evaluatePaths();
      this.changed();
    }
  }

  /**
   * A move's restart that failed: whatever the host has now is what the app keeps. When it does run the
   * new id with TETHER_UPSTREAMS_DIR (the install got that far), that is saved; otherwise (or when the
   * host can't be asked) the host is as it was, and the new id's local token goes.
   */
  async undoRestart(h, before, next) {
    const l = this.liveOf(h.id);
    let v;
    try {
      v = await this.ssh(h).probe();
    } catch {}
    l.switchSaved = undefined;
    if (v && v.installedRunnerId === next && v.installedUpstreams === 'yes') {
      this.save();
      if (before.runnerId !== next && !this.runnerIdTaken(before.runnerId, h)) dropToken(this.o.tokensFile, before.runnerId);
      return;
    }
    Object.assign(h, before);
    this.save();
    // Only when the host said it doesn't run the new id: unasked, its token stays (Check again sorts it out).
    if (v && next !== before.runnerId && !this.runnerIdTaken(next, h)) dropToken(this.o.tokensFile, next);
  }

  /**
   * The web app's file off the host, then its token revoked. What the person should know, when something
   * stayed. Signed out (`keepIfFileStays`): a file that couldn't be removed keeps the host as it was
   * (nothing else would take it off the web app), and a token that can't be revoked yet isn't a note:
   * it waits for the next sign-in, and the host's page says so (`webTokenLeft`).
   */
  async takeOffWeb(h, ssh, { keepIfFileStays = false } = {}) {
    const notes = [];
    try {
      await ssh.removeCloudUpstream(scripts.ownUpstreamsDir(h.home), this.instance);
    } catch (e) {
      notes.push(`Its web app file may still be in ~/.tether/config/upstreams.d/cloud.json on ${h.alias}: ${e?.message ?? e}`);
      if (keepIfFileStays) return notes;
    }
    const t = h.web;
    // Its name is kept while the token waits to be revoked (the page says so, whatever its runner id becomes).
    this.patch(h, { web: undefined, webLeft: t?.name });
    const signedIn = !!this.o.web?.signedIn?.();
    if (t && !(await this.o.web?.revoke(t)) && signedIn) notes.push(`Its token ${t.name} couldn't be revoked yet: Tether tries again later (or revoke it in Foliation).`);
    return notes;
  }

  /**
   * Take off the web app, for an own-mode host moved there: back on SSH (its tunnel up now, its Always
   * connect as it was), the web app's file removed from the host (over SSH), its token revoked. The
   * runner keeps TETHER_UPSTREAMS_DIR (an empty folder; nothing restarts). Signed out, the file goes
   * (the host leaves the web app) and the token, which needs a sign-in to revoke, stays valid until the
   * next sign-in revokes it (host-web.cjs orphans; the page says so).
   */
  async leaveWebApp(id) {
    const h = this.host(id);
    if (h.use === 'guest' || !h.web) throw new HostError(`${h.name} isn't on the web app through this Mac.`, 'not_on_web');
    return this.withLock(id, async () => {
      const l = this.liveOf(id);
      if (viaOf(h) !== 'ssh') this.backToSsh(h);
      l.busy = 'move';
      // An earlier try's error goes: this one says how it went.
      l.error = undefined;
      l.moveNote = `Taking ${h.name} off the web app…`;
      this.changed();
      try {
        const signedIn = !!this.o.web?.signedIn?.();
        const notes = await this.takeOffWeb(h, this.ssh(h), { keepIfFileStays: !signedIn });
        this.log(`host ${h.alias}: ${h.web ? 'still on' : 'taken off'} the web app${signedIn ? '' : ' (signed out: its token is revoked at the next sign-in)'}${notes.length ? ` (${notes.join(' ')})` : ''}`);
        if (notes.length) {
          l.error = notes.join(' ');
          throw new HostError(l.error, 'web_remove');
        }
      } finally {
        l.busy = undefined;
        l.moveNote = undefined;
        this.evaluatePaths();
        this.changed();
      }
    });
  }

  /**
   * The person's confirm for one step of the guided move (each touches tether-runner or ~/tether-prod):
   * checked here against what must come first, and good for one terminal within CONFIRM_MS.
   */
  async confirmMoveStep(id, step) {
    const h = this.host(id);
    if (!MOVE_FIXES.has(step)) throw new Error('Invalid step.');
    const l = this.liveOf(id);
    const done = h.oneRunner?.done ?? {};
    const twoRunners = h.use !== 'guest' && h.setupDone && l.existing && l.existing.state !== 'none';
    if (l.busy) throw new HostError(`${h.name} is busy (${l.busy}). Try again when it's done.`, 'busy');
    if (step === 'move_stop' || step === 'move_update') {
      if (!twoRunners) throw new HostError(`Tether hasn't found the web app's runner on ${h.alias}: Check again first.`, 'stale');
      if (step === 'move_update' && done.move_stop !== 0) throw new HostError('Stop tether-runner and back it up first (the step before).', 'order');
      // Nothing may run on this app's runner while the person takes the host apart.
      const busy = await this.busyOn(h);
      l.idle = { known: true, busy, at: this.now() };
      if (busy.length) throw new HostError(`Still working on ${h.alias}: ${busy.join(', ')}. Let it finish first.`, 'not_idle');
    } else if (step === 'move_start') {
      if (!twoRunners && !(h.oneRunner && h.use === 'guest')) throw new HostError(`Tether hasn't found the web app's runner on ${h.alias}: Check again first.`, 'stale');
    } else {
      // The merge comes after the switch (this app uses tether-runner), its dry run first.
      if (h.use !== 'guest' || !h.oneRunner) throw new HostError('Switch to the runner already on this host first (the step before).', 'order');
      if (step === 'move_merge' && done.move_dry_run !== 0) throw new HostError("Run the merge's dry run first, and read what it would do.", 'order');
      // These stop tether-runner, which this Mac's sessions there run on now.
      // Asked over SSH (Connect it first otherwise): never stopped without knowing what runs there.
      const busy = await this.busyOn(h);
      if (busy.length) throw new HostError(`Still working on ${h.alias}: ${busy.join(', ')}. Let it finish first.`, 'not_idle');
    }
    if (!h.oneRunner) this.patch(h, { oneRunner: { at: this.now(), done: {} } });
    l.moveConfirm = { step, at: this.now() };
    this.changed();
  }

  /** A step's assisted terminal ended: how it ended, kept for the page (and what the next step needs). */
  movedStep(h, step, code) {
    // 130: the person answered anything but Enter (or closed it before): nothing ran, nothing to record.
    if (code === 130) return void this.log(`host ${h.alias}: guided move, ${step} not run`);
    const done = { ...(h.oneRunner?.done ?? {}), [step]: Number.isInteger(code) ? code : null };
    // A new dry run or stop means the steps after it are to be done again.
    if (step === 'move_dry_run') delete done.move_merge;
    if (step === 'move_stop') delete done.move_update;
    this.patch(h, { oneRunner: { ...(h.oneRunner ?? { at: this.now() }), done } });
    this.log(`host ${h.alias}: guided move, ${step} ended (${code})`);
  }

  /**
   * The fallback, for hosts reached through Foliation: one the web app hasn't listed for FALLBACK_MS
   * gets its SSH tunnel; once the web app has listed it for RECOVER_MS straight, the tunnel ends.
   * Looked at whenever the runner list changes, and at the next deadline.
   */
  evaluatePaths() {
    if (this.closed) return;
    clearTimeout(this.pathTimer);
    const now = this.now();
    const fallbackMs = this.o.fallbackMs ?? FALLBACK_MS;
    const recoverMs = this.o.recoverMs ?? RECOVER_MS;
    let next = Infinity;
    for (const h of this.hosts) {
      const via = viaOf(h);
      const l = this.liveOf(h.id);
      if (via === 'ssh' || !h.setupDone) {
        l.downSince = l.upSince = undefined;
        continue;
      }
      const up = this.onWebApp(h);
      // Back on the web app, for ending a fallback: listed there, and the host's runner (here over
      // SSH) says it is connected there too, so it's the same runner; when SSH doesn't reach it
      // anyway, the listing has to do.
      const back = up && (!this.runnerOf(h) || this.vouched(h));
      if (up) l.downSince = undefined;
      else l.downSince ??= now;
      if (back) l.upSince ??= now;
      else l.upSince = undefined;
      if (l.busy) continue;
      if (via === 'foliation-only') {
        if (l.fallback) {
          l.fallback = false;
          this.stopTunnel(h);
        }
        // Its page says why once it has waited that long.
        if (!up && now < l.downSince + fallbackMs) next = Math.min(next, l.downSince + fallbackMs);
        continue;
      }
      if (!l.fallback && !up) {
        const at = l.downSince + fallbackMs;
        if (now >= at) {
          l.fallback = true;
          this.log(`host ${h.alias}: not on the web app for ${Math.round((now - l.downSince) / 1000)} s; connecting over SSH meanwhile`);
          const t = this.tunnelFor(h);
          if (!t.wanted) t.start();
        } else next = Math.min(next, at);
      } else if (l.fallback && back) {
        const at = l.upSince + recoverMs;
        if (now >= at) {
          l.fallback = false;
          this.log(`host ${h.alias}: on the web app again for ${Math.round((now - l.upSince) / 1000)} s; SSH tunnel ends`);
          this.stopTunnel(h);
        } else next = Math.min(next, at);
      }
    }
    if (next < Infinity) {
      this.pathTimer = setTimeout(() => {
        this.evaluatePaths();
        this.changed();
      }, Math.max(0, next - now) + 5);
      this.pathTimer.unref?.();
    }
  }

  // ---- runners on the web app that aren't hosts here -------------------------------------------

  /** The web app's runners the person hid on this Mac. */
  cloudHidden() {
    return [...this.hiddenCloud];
  }

  /** Hides (or shows again) a runner the web app lists that isn't one of these hosts. */
  setCloudHidden(runnerId, hidden) {
    if (typeof runnerId !== 'string' || !RUNNER_ID.test(runnerId) || runnerId === 'runner-local') throw new Error('Invalid runner.');
    if (hidden) {
      if (this.hosts.some((h) => h.runnerId === runnerId)) throw new HostError("That runner is one of your hosts here: remove the host instead.", 'is_host');
      if (!this.hiddenCloud.has(runnerId) && this.hiddenCloud.size >= HIDDEN_MAX) throw new HostError(`At most ${HIDDEN_MAX} runners can be hidden.`, 'too_many');
      this.hiddenCloud.add(runnerId);
    } else this.hiddenCloud.delete(runnerId);
    this.save();
    this.emit('hidden', this.cloudHidden());
  }

  /** Whether a runner's notifications stay quiet here: hidden, and reached through the web app. */
  hiddenNow(runnerId) {
    return this.hiddenCloud.has(runnerId) && this.o.client?.runners?.get(runnerId)?.via === 'cloud';
  }

  /** Quitting: the tunnels end, the runners on hosts keep working. */
  shutdown() {
    this.closed = true;
    clearTimeout(this.changeTimer);
    clearTimeout(this.pathTimer);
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
      // On the web app (moveOwn): its token goes too (Remove took its file with ~/.tether; forgotten
      // only, the host can't be reached, so revoking it is what takes it off the web app).
      if (h.web && h.use !== 'guest') void this.o.web?.revoke(h.web);
      this.hosts = this.hosts.filter((x) => x.id !== id);
      this.live.delete(id);
      this.save();
      this.log(`host removed: ${h.alias}${forget ? ' (forgotten only)' : ''}`);
      this.changed();
    });
  }
}

module.exports = { appInstance, existingView, guestLabel, HostManager, validateHostId, runnerIdFor, webRunnerIdFor, cleanName, HOST_ID, FALLBACK_MS, RECOVER_MS };
