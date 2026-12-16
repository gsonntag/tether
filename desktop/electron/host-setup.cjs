// An SSH host's setup as an ordered checklist (docs/notes/desktop-plan.md, PR 4), adapted from
// Railyard's electron/host-setup.cjs. Each step has:
//   check(ctx)  read-only: resolves when the step is fine (optionally { note }), throws a HostError
//               (the message the window shows), or returns NEEDS_FIX when an automatic fix exists.
//   fix(ctx)    automatic only; after it the check runs again.
//   action      what the window offers for a failure it can't fix alone: a one-click fix (trust a
//               host key, enable linger), an assisted fix (a terminal running ssh-copy-id, sudo …),
//               or a link (a harness sign-in). It may depend on the failure.
// The probe (the host check) runs once per run and is shared by the steps that read it.

const { HostError, PRODUCT_NAME } = require('./host-common.cjs');
const { SshHost } = require('./ssh-host.cjs');
const { hostTarget } = require('./host-bun.cjs');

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
    // Two computers on one host would undo each other (tokens, the socket, restarts): the state file
    // says which computer's Tether set it up (its instance id), and another one's is left alone
    // until the person takes over.
    id: 'owner',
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
      await ctx.ssh.prepareFolder(ctx.instance, { takeOver: !!ctx.takeOver });
      return { note: '~/.tether, private to you' };
    },
  },
  {
    // A Bun found on the host at least as new as the one the app bundles, else the app's pinned
    // one, uploaded to ~/.tether/bun/<version>/ (host-bun.cjs).
    id: 'bun',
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
    label: 'Start the runner',
    async check(ctx) {
      const v = await ctx.probe();
      const mode = serviceMode(v);
      const runtime = ctx.useRuntime;
      if (!runtime) throw new HostError(`The runner isn't installed on ${ctx.alias}.`, 'not_installed');
      // The runner checked as it is when it's this computer's and unchanged; else (re)installed, which
      // stamps this computer's instance id, and only then given this computer's endpoint.
      const same = v.installedInstance === ctx.instance && v.installedRuntime === runtime && v.installedMode === mode && v.installedBun === ctx.bun && v.installedRunnerId === ctx.host.runnerId;
      if (same) {
        await ctx.ssh.writeEndpoint(ctx.endpoint(), ctx.instance);
        const { running } = await ctx.ssh.ensureRunning(ctx.instance);
        if (running) {
          ctx.record({ mode, bun: ctx.bun, runtimeId: runtime });
          return { note: describeMode(mode) };
        }
      }
      ctx.note('Starting the runner…');
      await ctx.ssh.installService({ home: ctx.host.home, runtimeId: runtime, bun: ctx.bun, mode, runnerId: ctx.host.runnerId, name: ctx.host.name, env: ctx.runnerEnv(v), instance: ctx.instance, takeOver: !!ctx.takeOver });
      await ctx.ssh.writeEndpoint(ctx.endpoint(), ctx.instance);
      ctx.record({ mode, bun: ctx.bun, runtimeId: runtime });
      return { note: describeMode(mode) };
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
async function runSetup(ctx, { onProgress = () => {}, stopIfCancelled = () => {} } = {}) {
  let probed = null;
  let current = 0;
  const views = STEPS.map((step) => stepView(step, 'pending'));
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
  for (const [index, step] of STEPS.entries()) {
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

module.exports = { runSetup, STEPS, NEEDS_FIX, serviceMode, needsLinger, stepView, signInAction };
