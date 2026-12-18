// An SSH host's setup as an ordered checklist (docs/notes/desktop-plan.md, PR 4), adapted from
// Railyard's electron/host-setup.cjs. Each step has:
//   check(ctx)  read-only: resolves when the step is fine (optionally { note }), throws a HostError
//               (the message the window shows), or returns NEEDS_FIX when an automatic fix exists.
//   fix(ctx)    automatic only; after it the check runs again.
//   action      what the window offers for a failure it can't fix alone: a one-click fix (trust a
//               host key, enable linger), an assisted fix (a terminal running ssh-copy-id, sudo …),
//               or a link (a harness sign-in). It may depend on the failure.
// The probe (the host check) runs once per run and is shared by the steps that read it.
//
// A host that already runs a Tether runner taking more than one app (docs/notes/desktop-plan.md, "Guest mode"
// §3.5) is asked about once, in the `existing` step: use that runner (guest mode, recommended), or
// install a separate one (own mode, as before). The answer is kept as the host's `use`. A guest
// installs nothing: the steps marked `only: 'own'` (owner, Bun, the runner, its service) are left
// out, and `join` writes this computer's file in that runner's folder instead.

const { HostError, PRODUCT_NAME } = require('./host-common.cjs');
const { SshHost } = require('./ssh-host.cjs');
const { hostTarget } = require('./host-bun.cjs');
const { hostRunnerId } = require('./host-scripts.cjs');

const NEEDS_FIX = Symbol('needs fix');
// Probe failures that belong to the host key and sign-in steps; any other is the reach step's.
const LATER_PROBE_CODES = new Set(['host_key', 'host_key_changed', 'auth']);

async function probeError(ctx) {
  try {
    await ctx.probe();
    return null;
  } catch (error) {
    if (error instanceof HostError) return error;
    throw error;
  }
}

/**
 * The Tether runner already on the host, from the probe: a runner that takes more than one app
 * (its discovery file; desktop runners left out), else signs of one from before that (the cloud
 * runner's config folder or service). state:
 *   none      nothing found
 *   capable   running, takes more apps, speaks this app's protocol: it can be joined
 *   mismatch  running and takes more apps, but another protocol (`newer`: which side is newer)
 *   stopped   takes more apps but isn't running now
 *   legacy    a runner without a discovery file: too old, or TETHER_UPSTREAMS_DIR isn't set
 */
function existingRunner(values, appProtocol) {
  const found = (values.runnersFound ?? []).filter((r) => !r.desktop);
  const live = found.filter((r) => r.alive);
  const pick = live.find((r) => r.service === 'tether-runner') ?? live[0];
  if (pick) {
    if (appProtocol && pick.protocol && pick.protocol !== appProtocol) return { ...pick, state: 'mismatch', newer: pick.protocol > appProtocol ? 'runner' : 'app' };
    return { ...pick, state: 'capable', others: live.length - 1 };
  }
  if (found.length) return { ...found[0], state: 'stopped' };
  if (values.legacyUnit || values.legacyConfig === 'yes') {
    return { state: 'legacy', runnerId: hostRunnerId(values.legacyId) ? values.legacyId : null, service: values.legacyUnit ? 'tether-runner' : null, serviceState: values.legacyUnit ?? null };
  }
  return { state: 'none' };
}

const named = (f) => (f.name && f.name !== f.runnerId ? `${f.name} (${f.runnerId})` : f.runnerId);
const svc = (f) => f.service || 'tether-runner';
const envFile = (f) => (f.configDir ? `${f.configDir.replace(/^\/(?:home|Users)\/[^/]+/u, '~')}/runner.env` : '~/.config/tether/runner.env');

/** The consent for guest mode (decision 11): what joining means, owner rights included. */
function consentText(alias, f) {
  return `${alias} already runs a Tether runner, ${named(f)}${f.service ? `, as the ${f.service} service` : ''}, which your web app uses. This computer can connect to it as one more app: one runner, the same sessions in both apps, nothing installed. Every app connected to a runner gets full owner rights on it: Tether on this computer can start and stop its sessions, sign its harnesses in and out, and change its keys and settings, and so can your web app with what you start from here. Tether on this computer never updates, restarts or removes that runner: it only adds its own file to ${f.upstreamsDir}, which Remove takes away again.`;
}

const separateText = (alias) => `Tether installs a runner of its own in ~/.tether on ${alias} (the tether-desktop-runner service), as for any host. Both runners then see the same harness sessions: don't work in one session from both apps at once.`;

/** Why a runner that's there can't be joined (yet), with the person's own steps there. Tether never does them. */
function notJoinableText(alias, f, appProtocol) {
  const never = 'Tether on this computer never changes, starts or restarts it for you.';
  if (f.state === 'mismatch') {
    return f.newer === 'runner'
      ? `${alias} runs a Tether runner, ${named(f)}, that is newer than this app (protocol ${f.protocol}; this app has ${appProtocol}). Update Tether on this computer, then check again.`
      : `${alias} runs a Tether runner, ${named(f)}, that is older than this app (protocol ${f.protocol}; this app has ${appProtocol}). On ${alias}, update it and restart it (systemctl --user restart ${svc(f)}). ${never} Then check again.`;
  }
  if (f.state === 'stopped') return `${alias} has a Tether runner that takes more than one app, ${named(f)}, but it isn't running now. On ${alias}, start it (systemctl --user start ${svc(f)}). ${never} Then check again.`;
  return `${alias} already runs a Tether runner${f.runnerId ? `, ${f.runnerId}` : ''}${f.service ? ` (the ${f.service} service)` : ''}, but it doesn't take another app yet: it is older than this app, or extra apps aren't turned on for it. On ${alias}: update it if it's older, add TETHER_UPSTREAMS_DIR=1 to ${envFile(f)} and restart it (systemctl --user restart ${svc(f)}). ${never} Then check again.`;
}

/** How the runner runs on the host: launchd on macOS, a systemd user service where linger keeps it, else a detached process. */
function serviceMode(values) {
  if (values.os === 'Darwin') return 'launchd';
  if (values.systemdUser === 'yes' && values.linger === 'yes') return 'systemd';
  return 'detached';
}

/** Whether the host stops the user's processes (or user services) at logout unless linger is on. */
function needsLinger(values) {
  if (values.os !== 'Linux' || values.logind !== 'yes' || values.linger === 'yes') return false;
  return values.systemdUser === 'yes' || values.killUserProcesses === 'b true';
}

const STEPS = [
  {
    id: 'reach',
    label: 'Reach the host',
    async check(ctx) {
      const error = await probeError(ctx);
      if (error && !LATER_PROBE_CODES.has(error.code)) throw error;
      // Forwardings in the user's ssh config apply to the app's connection too (host-tunnel.cjs).
      const forwards = ctx.ssh.configForwards ? await ctx.ssh.configForwards().catch(() => []) : [];
      if (forwards.length) return { note: `Your ssh config for ${ctx.alias} has ${forwards.map((f) => f.replace('forward', 'Forward').replace(/^./u, (c) => c.toUpperCase())).join(', ')}: Tether's connection sets them up too, and one that fails ends it. A Host entry without them is safer.` };
    },
  },
  {
    // An unknown key is trusted with one click after the person compares its fingerprint; a
    // CHANGED key never: only the assisted removal of the old key is offered.
    id: 'host_key',
    label: 'Host key',
    action: (alias, error) =>
      error?.code === 'host_key_changed'
        ? { id: 'remove_host_key', kind: 'assisted', label: 'Remove the old host key…', ...(error.command ? { command: error.command } : {}), description: `Only if you know ${alias} was reinstalled or its key was replaced: this runs the command in a terminal to remove the old key from this computer's known_hosts. Then ${PRODUCT_NAME} shows the new key's fingerprint for you to compare.` }
        : { id: 'accept_host_key', kind: 'one-click', label: 'Check and trust the host key…', description: `${PRODUCT_NAME} fetches ${alias}'s host key and shows its fingerprint. Nothing is trusted until you compare it with the host's and accept it.` },
    async check(ctx) {
      const error = await probeError(ctx);
      if (error?.code === 'host_key') throw error;
      if (error?.code === 'host_key_changed') {
        const failure = new HostError(error.message, error.code);
        failure.command = await ctx.ssh
          .assistedCommand('remove_host_key')
          .then((c) => c.display)
          .catch(() => null);
        throw failure;
      }
    },
  },
  {
    // A refused key is fixed in a terminal: ssh-copy-id (the password once), ssh-add (a key's
    // passphrase), or ssh-keygen when this computer has no key. A host that takes no keys is explained.
    id: 'sign_in',
    label: 'SSH sign-in',
    action: (alias, error) => signInAction(alias, error),
    async check(ctx) {
      const error = await probeError(ctx);
      if (error?.code !== 'auth') return;
      const help = await ctx.ssh.signInHelp(error.methods).catch(() => null);
      const failure = new HostError(help?.explain === 'no_keys_accepted' ? noKeysMessage(ctx.alias) : error.message, error.code);
      if (help) failure.signIn = help;
      throw failure;
    },
  },
  {
    id: 'platform',
    label: 'Platform',
    async check(ctx) {
      const v = await ctx.probe();
      if (v.os !== 'Linux' && v.os !== 'Darwin') throw new HostError(`${ctx.alias} is not a Linux or macOS machine. ${PRODUCT_NAME}'s runner supports only those.`, 'unsupported_os');
      if (!hostTarget(v.os, v.arch)) throw new HostError(`${ctx.alias} has a ${v.arch || 'unknown'} CPU. ${PRODUCT_NAME}'s runner needs x86-64 or ARM64.`, 'unsupported_cpu');
      if (v.libc === 'musl') throw new HostError(`${ctx.alias} uses musl (Alpine Linux, for example). ${PRODUCT_NAME}'s runner needs glibc there.`, 'unsupported_libc');
      if (!/^\/[A-Za-z0-9_@+=:,./-]{1,200}$/u.test(v.home || '') || v.home === '/') throw new HostError(`${ctx.alias}'s home folder (${v.home || 'none'}) has characters ${PRODUCT_NAME} can't use safely in a path.`, 'home_path');
      ctx.record({ home: v.home.replace(/\/+$/u, ''), os: v.os, arch: v.arch, osVersion: v.osVersion, hostname: v.hostname });
      return { note: `${v.osVersion || v.os} (${v.arch})` };
    },
  },
  {
    id: 'git',
    label: 'git',
    action: (alias) => ({ id: 'install_git', kind: 'assisted', label: 'Install git…', description: `A terminal here runs ${alias}'s package manager there (with sudo, which may ask for your password on ${alias}). When it finishes, ${PRODUCT_NAME} checks again.` }),
    async check(ctx) {
      const v = await ctx.probe();
      if (!v.git) throw new HostError(`git was not found on ${ctx.alias}. The runner uses it for changes, worktrees and commits. Install it there, then check again.`, 'git_missing');
      return { note: v.git.replace(/^git version /u, 'git ') };
    },
  },
  {
    // A Tether runner already there (docs/notes/desktop-plan.md, "Guest mode"): asked about once, when one that
    // can take this computer is found; the answer is the host's `use`, never changed by Check again.
    id: 'existing',
    label: 'Tether runner already there',
    action: (alias, error) => existingAction(alias, error),
    async check(ctx) {
      const v = await ctx.probe();
      const found = existingRunner(v, ctx.appProtocol);
      ctx.found?.(found);
      const h = ctx.host;
      if (h.use === 'guest') {
        if (found.state === 'capable' && found.runnerId === h.runnerId) {
          ctx.guest = found;
          ctx.record({ guest: { name: found.name, service: found.service ?? null, upstreamsDir: found.upstreamsDir, configDir: found.configDir ?? null, version: found.version ?? null } });
          return { note: `Uses ${named(found)}${found.service ? `, run by ${found.service}` : ''}` };
        }
        throw guestLost(ctx.alias, h, found, ctx.appProtocol);
      }
      if (h.use === 'own' || h.setupDone) {
        if (found.state === 'capable') return { note: `${named(found)} is here too: you can switch this computer to it on this page` };
        return { note: found.state === 'none' ? 'No other Tether runner' : 'Another Tether runner is here; this computer has its own' };
      }
      if (found.state === 'none') return { note: 'No other Tether runner' };
      if (found.state === 'capable') {
        const taken = ctx.runnerIdTaken?.(found.runnerId);
        if (taken) {
          const e = new HostError(`${ctx.alias} runs ${named(found)}, which Tether on this computer already uses as ${taken}. Use that host, or install a separate runner here.`, 'existing_taken');
          e.existing = found;
          throw e;
        }
        const e = new HostError(`${ctx.alias} already runs Tether's runner. Use it from this computer too, or install a separate one?`, 'existing_runner');
        e.existing = found;
        throw e;
      }
      const e = new HostError(notJoinableText(ctx.alias, found, ctx.appProtocol), 'existing_old');
      e.existing = found;
      throw e;
    },
  },
  {
    // Two computers on one host would undo each other (tokens, the socket, restarts): the state file
    // says which computer's Tether set it up (its instance id), and another one's is left alone
    // until the person takes over.
    id: 'owner',
    only: 'own',
    label: 'Set up from this computer',
    action: (alias) => ({ id: 'take_over', kind: 'one-click', label: 'Take over', description: `This computer's Tether installs its own runner on ${alias} and uses it from now on. Tether on the other computer can no longer connect to ${alias}, and its sessions there stop being reachable from it.` }),
    async check(ctx) {
      const v = await ctx.probe();
      if (!v.installedInstance || v.installedInstance === ctx.instance) return undefined;
      if (ctx.takeOver) return { note: 'Taken over from Tether on another computer' };
      throw new HostError(`Set up by Tether on another computer. ${ctx.alias} was set up by Tether on another computer, which still uses it. Nothing there is changed from here until you take over.`, 'other_instance');
    },
  },
  {
    // ~/.tether and every folder the runner uses in it: real folders of this account (never a link
    // that would redirect what the app writes, never another user's), closed to others.
    id: 'folder',
    label: 'Tether folder',
    async check(ctx) {
      if (ctx.checksOnly) return undefined;
      if (ctx.host.use === 'guest') {
        await ctx.ssh.prepareGuestFolder();
        return { note: '~/.tether/run, private to you' };
      }
      await ctx.ssh.prepareFolder(ctx.instance, { takeOver: !!ctx.takeOver });
      return { note: '~/.tether, private to you' };
    },
  },
  {
    // A Bun found on the host at least as new as the one the app bundles, else the app's pinned
    // one, uploaded to ~/.tether/bun/<version>/ (host-bun.cjs).
    id: 'bun',
    only: 'own',
    label: 'Bun',
    async check(ctx) {
      const v = await ctx.probe();
      const found = SshHost.pickBun(v, ctx.bunVersion);
      if (found) {
        ctx.bun = found.path;
        return { note: `Bun ${found.version} (${found.path.replace(v.home, '~')})` };
      }
      return NEEDS_FIX;
    },
    async fix(ctx) {
      const v = await ctx.probe();
      const pinned = await ctx.pinnedBun(hostTarget(v.os, v.arch));
      ctx.note(`Copying Bun ${pinned.version} to ${ctx.alias}…`);
      await ctx.ssh.installBun(pinned.version, pinned.binary, pinned.sha256, ctx.instance, { takeOver: !!ctx.takeOver });
      ctx.reprobe();
    },
  },
  {
    // runner/ and shared/ (package files and sources) in ~/.tether/runtime/<id>/, checked against
    // their SHA-256, then `bun install --frozen-lockfile` there. A host already set up keeps its
    // runner until Update runner (work may be running on it).
    id: 'runtime',
    only: 'own',
    label: 'Install the runner',
    async check(ctx) {
      const v = await ctx.probe();
      const ready = v.runtimesReady ?? [];
      const installed = v.installedRuntime && ready.includes(v.installedRuntime) ? v.installedRuntime : undefined;
      if (ready.includes(ctx.runtimeId) && (!installed || installed === ctx.runtimeId || ctx.update || !ctx.host.setupDone)) {
        ctx.useRuntime = ctx.runtimeId;
        return { note: `Runner ${ctx.runtimeId}` };
      }
      if (installed && ctx.host.setupDone && !ctx.update) {
        ctx.useRuntime = installed;
        return { note: `Runner ${installed} (an update is available)` };
      }
      return NEEDS_FIX;
    },
    async fix(ctx) {
      ctx.note(`Copying the runner to ${ctx.alias} and installing its packages there…`);
      await ctx.ssh.installRuntime(ctx.runtimeId, ctx.archive(), ctx.bun, ctx.instance, { takeOver: !!ctx.takeOver });
      ctx.reprobe();
    },
  },
  {
    id: 'linger',
    label: 'Keep work running after logout',
    action: (alias, error) =>
      error?.command
        ? { id: 'sudo_linger', kind: 'assisted', label: 'Enable it with sudo…', command: error.command, description: `${alias} refused without sudo. A terminal here runs this on ${alias}; sudo asks for your password there. When it finishes, ${PRODUCT_NAME} checks again.` }
        : { id: 'enable_linger', kind: 'one-click', label: `Keep work running after you log out of ${alias}`, description: `Runs "loginctl enable-linger" on ${alias}, without sudo, so the runner and its sessions keep running after you log out or ${PRODUCT_NAME} disconnects. "loginctl disable-linger" there undoes it.` },
    async check(ctx) {
      const v = await ctx.probe();
      if (v.os !== 'Linux') return { note: 'Not needed on macOS' };
      if (v.logind !== 'yes') return { note: 'Not needed (no logind)' };
      if (!needsLinger(v)) return { note: v.linger === 'yes' ? 'Linger is on' : 'Not needed' };
      const e = new HostError(`${ctx.alias} stops your processes when you log out, so the runner would stop whenever ${PRODUCT_NAME} disconnects. Let it keep them running (linger).`, 'linger');
      if (ctx.lingerRefused) e.command = ctx.lingerRefused;
      throw e;
    },
  },
  {
    // The runner's service, following the separation rule (its own folders, tmux socket, service
    // name and id), its endpoint file with its token, then started.
    id: 'service',
    only: 'own',
    label: 'Start the runner',
    async check(ctx) {
      const v = await ctx.probe();
      const mode = serviceMode(v);
      const runtime = ctx.useRuntime;
      if (!runtime) throw new HostError(`The runner isn't installed on ${ctx.alias}.`, 'not_installed');
      // The runner checked as it is when it's this computer's and unchanged; else (re)installed, which
      // stamps this computer's instance id, and only then given this computer's endpoint.
      // A host moved to Foliation (hosts.cjs moveOwn) wants its runner to take more than one app: one
      // without TETHER_UPSTREAMS_DIR in its runner.env is installed again (and restarted) for it.
      const upstreams = ctx.upstreams ? ctx.upstreams(v) : false;
      const same = v.installedInstance === ctx.instance && v.installedRuntime === runtime && v.installedMode === mode && v.installedBun === ctx.bun && v.installedRunnerId === ctx.host.runnerId && (v.installedUpstreams === 'yes') === upstreams;
      if (same) {
        await ctx.ssh.writeEndpoint(ctx.endpoint(), ctx.instance);
        const { running } = await ctx.ssh.ensureRunning(ctx.instance);
        if (running) {
          ctx.record({ mode, bun: ctx.bun, runtimeId: runtime });
          return { note: describeMode(mode) };
        }
      }
      // A move to Foliation asked for this restart: nothing may have started there since its idle check.
      if (ctx.beforeRestart) await ctx.beforeRestart();
      ctx.note('Starting the runner…');
      await ctx.ssh.installService({ home: ctx.host.home, runtimeId: runtime, bun: ctx.bun, mode, runnerId: ctx.host.runnerId, name: ctx.host.name, env: ctx.runnerEnv(v), instance: ctx.instance, takeOver: !!ctx.takeOver });
      await ctx.ssh.writeEndpoint(ctx.endpoint(), ctx.instance);
      ctx.record({ mode, bun: ctx.bun, runtimeId: runtime });
      return { note: describeMode(mode) };
    },
  },
  {
    // Guest mode: this computer's file in the runner's upstreams folder (host-scripts.cjs joinScript),
    // after checking that folder. The runner reads its folder every 5 s and dials this computer's
    // socket; nothing of it is started, restarted or changed.
    id: 'join',
    only: 'guest',
    label: 'Join the runner already there',
    async check(ctx) {
      const g = ctx.guest;
      if (!g) throw new HostError(`${PRODUCT_NAME} hasn't found the runner on ${ctx.alias}. Check again.`, 'guest_missing');
      if (ctx.checksOnly) return undefined;
      await ctx.ssh.joinRunner(g, ctx.guestEndpoint(), ctx.instance);
      return { note: `This computer's file is in ${g.upstreamsDir.replace(/^\/(?:home|Users)\/[^/]+/u, '~')}` };
    },
  },
  {
    id: 'connect',
    label: 'Connect',
    async check(ctx) {
      if (ctx.checksOnly) return undefined;
      await ctx.connect();
      return { note: 'Connected through SSH' };
    },
  },
  {
    // Which harnesses the runner found, and whether each is signed in. Not signed in doesn't stop
    // the host being used: the step says so, with a link to the harness's sign-in.
    id: 'harnesses',
    label: 'Harnesses',
    async check(ctx) {
      if (ctx.checksOnly) return undefined;
      const { list, links } = await ctx.harnesses();
      if (!list.length) throw new HostError(`The runner on ${ctx.alias} found no harness. Install Claude Code, Codex, Antigravity or OpenCode there, then check again.`, 'no_harness');
      return { note: list.join(' · '), ...(links.length ? { links } : {}) };
    },
  },
];

/** The existing step's choices: use the runner (with the consent text) or install a separate one; for one that can't be joined, only the latter. */
function existingAction(alias, error) {
  const separate = { id: 'install_separate', kind: 'one-click', label: 'Install a separate runner', description: separateText(alias) };
  if (error?.code === 'existing_runner' && error.existing) {
    return { id: 'use_existing', kind: 'one-click', label: `Use the runner already on ${alias}`, recommended: true, description: consentText(alias, error.existing), runnerName: named(error.existing), secondary: separate };
  }
  if (error?.code === 'existing_old' || error?.code === 'existing_taken') return separate;
  return null;
}

/** A guest whose runner can't be used any more: why, and the person's steps there (never done by Tether). */
function guestLost(alias, h, found, appProtocol) {
  const was = `${h.guest?.name && h.guest.name !== h.runnerId ? `${h.guest.name} (${h.runnerId})` : h.runnerId}`;
  if (found.state === 'capable') return new HostError(`The runner on ${alias} is now ${named(found)}, not ${was}, the one this computer joined. Remove the host and add it again to use it.`, 'guest_other_runner');
  if ((found.state === 'stopped' || found.state === 'mismatch') && found.runnerId === h.runnerId) return new HostError(notJoinableText(alias, found, appProtocol), found.state === 'stopped' ? 'guest_runner_stopped' : 'guest_protocol');
  return new HostError(`${was} on ${alias} doesn't take another app any more: it was restarted without TETHER_UPSTREAMS_DIR, replaced by an older version, or removed. On ${alias}, add TETHER_UPSTREAMS_DIR=1 to ${envFile(h.guest ?? {})} and restart it (systemctl --user restart ${h.guest?.service || 'tether-runner'}). Tether on this computer never changes or restarts it for you. Then check again.`, 'guest_not_joinable');
}

const describeMode = (mode) => (mode === 'systemd' ? 'A systemd user service (tether-desktop-runner)' : mode === 'launchd' ? 'A launchd agent (dev.tether.desktop.host-runner)' : 'A background process (no service manager)');

const noKeysMessage = (alias) => `${alias} asks for a password or a code at every sign-in and does not accept an SSH key alone, so ${PRODUCT_NAME} can't connect to it. Ask ${alias}'s administrator to allow SSH keys without a second factor, then run "ssh-copy-id ${alias}" in a terminal and check again.`;

/** The sign-in step's fix, from SshHost.signInHelp: the assisted command, plus ssh-add when the agent holds no keys. null: explain only. */
function signInAction(alias, error) {
  const help = error?.signIn;
  if (!help?.primary || !help.command) return null;
  const secondary =
    help.secondary && help.secondaryCommand
      ? { id: help.secondary, kind: 'assisted', label: 'Add your key to the SSH agent…', command: help.secondaryCommand, description: `Your SSH agent has no keys loaded. If your key has a passphrase, ${PRODUCT_NAME} can use it only from the agent: ssh-add asks for the passphrase once.` }
      : undefined;
  if (help.primary === 'create_ssh_key') {
    return { id: 'create_ssh_key', kind: 'assisted', label: 'Create an SSH key…', command: help.command, description: `This computer has no SSH key yet. A terminal here runs ssh-keygen, which asks where to save the key and for a passphrase. Then ${PRODUCT_NAME} checks again and offers to copy the key to ${alias}.` };
  }
  return {
    id: 'copy_ssh_key',
    kind: 'assisted',
    label: `Copy your SSH key to ${alias}…`,
    command: help.command,
    description: `A terminal here runs ssh-copy-id, which asks for your password on ${alias} once and adds this computer's public key there. ${PRODUCT_NAME} doesn't see what you type. When it finishes, ${PRODUCT_NAME} checks ${alias} again.`,
    ...(secondary ? { secondary } : {}),
  };
}

/** The window's view of a step. Messages are HostErrors' own, never raw ssh output. */
function stepView(step, status, error, alias) {
  const view = { id: step.id, label: step.label, status };
  if (error) {
    view.code = error.code ?? 'failed';
    view.message = error.message;
    if (Array.isArray(error.log) && error.log.length) view.log = error.log.filter((l) => typeof l === 'string').slice(-20);
  }
  if (status === 'action' && step.action) {
    const action = typeof step.action === 'function' ? step.action(alias, error) : step.action;
    if (action) view.action = action;
    else view.status = 'failed';
  }
  return view;
}

/**
 * Runs the steps in order. A full run applies automatic fixes and checks again after each; it
 * stops at the first failure (reported on its step) and returns { ok: false, steps, error }. A
 * checks-only run changes nothing on the host and never connects.
 */
/** Whether a step applies to this host: `only: 'guest'` steps for a guest, `only: 'own'` ones otherwise. */
const applies = (step, host) => !step.only || step.only === (host?.use === 'guest' ? 'guest' : 'own');

async function runSetup(ctx, { onProgress = () => {}, stopIfCancelled = () => {} } = {}) {
  let probed = null;
  let current = 0;
  // A guest's or an own host's steps; the choice is made between runs (the existing step ends a run).
  const steps = STEPS.filter((step) => applies(step, ctx.host));
  const views = steps.map((step) => stepView(step, 'pending'));
  const report = () => onProgress(views.map((v) => ({ ...v })));
  ctx.probe = () => (probed ??= ctx.ssh.probe());
  ctx.reprobe = () => {
    probed = null;
  };
  ctx.note = (text) => {
    if (views[current].status !== 'running' || views[current].note === text) return;
    views[current] = { ...views[current], note: text };
    report();
  };
  report();
  for (const [index, step] of steps.entries()) {
    stopIfCancelled();
    current = index;
    views[index] = stepView(step, 'running');
    report();
    let outcome;
    try {
      outcome = await step.check(ctx);
      if (outcome === NEEDS_FIX && !ctx.checksOnly && step.fix) {
        await step.fix(ctx);
        stopIfCancelled();
        outcome = await step.check(ctx);
        if (outcome === NEEDS_FIX) throw new HostError(`${PRODUCT_NAME} could not finish "${step.label}" on ${ctx.alias}. Check again to retry.`, 'fix_failed');
      }
    } catch (error) {
      if (error?.code === 'cancelled') throw error;
      if (!(error instanceof HostError)) ctx.log?.(`host setup: the ${step.id} step failed unexpectedly: ${error?.stack ?? error}`);
      const failure = error instanceof HostError ? error : new HostError(`${PRODUCT_NAME} could not check "${step.label.toLowerCase()}" on ${ctx.alias}. Check again to retry.`, 'failed');
      views[index] = stepView(step, step.action ? 'action' : 'failed', failure, ctx.alias);
      report();
      return { ok: false, steps: views.map((v) => ({ ...v })), error: failure };
    }
    if (outcome === NEEDS_FIX) views[index] = { ...stepView(step, 'unchecked'), note: `${PRODUCT_NAME} does this when it sets up the host.` };
    else if (outcome === undefined && ctx.checksOnly && (step.id === 'connect' || step.id === 'harnesses')) views[index] = { ...stepView(step, 'unchecked'), note: 'Checked when it connects.' };
    else views[index] = { ...stepView(step, 'ok'), ...(typeof outcome?.note === 'string' ? { note: outcome.note } : {}), ...(outcome?.links ? { links: outcome.links } : {}) };
    report();
  }
  return { ok: true, steps: views.map((v) => ({ ...v })) };
}

module.exports = { runSetup, STEPS, NEEDS_FIX, serviceMode, needsLinger, stepView, signInAction, existingRunner, consentText, notJoinableText, applies };
