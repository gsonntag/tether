import { isAccountSource, type AccountSource } from "../../../shared/credentials";
import type { AppNotice } from "../../../shared/protocol";
import { ClaudeAccounts } from "../adapters/claude/accounts";
import { isCredentialSource } from "../../../shared/credentials";
import { claudeTier, loginInfo, registerHarnessLogin } from "./harnessLogin";
// The runner's core, assembled: its event bus, ops, harness facts and connection to the app.
// index.ts adds modules and process handling; tests build one against a fake server.

import { defang } from "../../../shared/fromTether";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CredentialStore, redact } from "../credentials";
import { AzureCredentialCopy } from "../azureCredentialCopy";
import { CostLedger } from "../costs";
import type { SessionCost } from "../../../shared/costs";
import { testAzure } from "../adapters/codex/upstream";
import { PROTOCOL_VERSION, type AzureCopyRequest, type HarnessInfo, type RunnerBuild, type RunnerInfo, type RunnerSettings } from "../../../shared/protocol";
import { isPeerAccess, MAC_CLOUD_ID, peerAccessOf, type StartedFrom } from "../../../shared/peerLink";
import { parseSessionId, sessionId } from "../../../shared/ids";
import type { ForkedFrom } from "../../../shared/fork";
import type { SessionPrefs } from "../config";
import { hasSourceModels, type BillingSource } from "../../../shared/credentials";
import type { Attachment } from "../../../shared/attachments";
import type { HarnessId, Msg, RequestAnswer } from "../../../shared/transcript";
import type { Adapter, StartOpts } from "./adapter";
import { RequestBroker, type PolicyStep } from "./broker";
import { EventBus } from "./bus";
import type { ConnectionOptions } from "./connection";
import { INTERNAL, PRIMARY, Upstreams, type UpstreamMeta } from "./upstreams";
import type { Endpoint } from "./endpoint";
import { PeerPort } from "./peerPort";
import type { CoreEvents } from "./events";
import { LiveControl } from "./live";
import { OpRegistry } from "./ops";
import { NoticeStore } from "./notices";
import { Prefs } from "./prefs";
import { readRunnerSettingsFrom } from "./runnerSettings";
import { cleanRunnerName, type WorktreeRecord } from "../config";
import { registerSessionOps } from "./sessionOps";
import { registerShellOps, ShellRuns, type SetupRun } from "./shellRuns";
import { resumeAll, stopAll } from "./stopAll";
import type { Session } from "./session";
import { chosenOf, SessionCore } from "./sessions";
import { ToolGates } from "./toolGates";
import { SendNotes } from "./sendNotes";
import type { SpawnPty } from "../terminal/attach";
import { TerminalControl } from "../terminal/control";
import { registerTerminalOps } from "../terminal/ops";
import { systemdScopeWrap, Tmux, TMUX_SOCKET } from "../terminal/tmux";

export interface RunnerOptions {
  costsFile?: string;
  credentials?: CredentialStore;
  /** the app's base URL and this runner's token, fixed; or `endpoint` */
  url?: string;
  token?: string;
  /** where to dial, read again before every dial (TETHER_URL_FILE, endpoint.ts) */
  endpoint?: () => Endpoint;
  /** what the other upstreams' UIs call the one above (hello.upstreams); a cloud app by default */
  primaryMeta?: UpstreamMeta;
  /**
   * Opt-in: a folder of more servers to serve, one endpoint file each (TETHER_UPSTREAMS_DIR,
   * upstreams.ts). Absent: the one above only, as runners always were.
   */
  upstreamsDir?: string;
  /** the most extra upstreams (TETHER_UPSTREAMS_MAX) */
  upstreamsMax?: number;
  /** how often the folder is read again (tests) */
  upstreamsScanMs?: number;
  runnerId: string;
  name: string;
  /** the name a blank rename goes back to (the hostname, or a friendly one); `name` when absent */
  defaultName?: string;
  /** `name` was typed in Tether (runner.json `name`): it wins over a cloud upstream's own name. Absent: `name` differs from `defaultName` */
  nameTyped?: boolean;
  /** a name an app gave this runner (TETHER_DEFAULT_NAME, the desktop app's "Local"): renamed to it, it still isn't typed */
  appName?: string;
  version: string;
  /** git build stamp read at startup; absent outside a git checkout or on fallback */
  build?: RunnerBuild;
  /** periodically re-reads the git build stamp (commit, behind, dirty) */
  detectBuild?: () => Promise<RunnerBuild | undefined>;
  /** how often to check for git build stamp changes; defaults to 1 hour */
  buildCheckMs?: number;
  detectHarnesses: () => Promise<HarnessInfo[]>;
  /** how often to look for installed or removed harnesses */
  harnessCheckMs?: number;
  log?: (line: string) => void;
  /** connection tuning, for tests */
  connection?: Partial<ConnectionOptions>;
  /** the harnesses this runner can drive (SPEC §6) */
  adapters?: Adapter[];
  /** where per-session settings are kept (runner.json); tests pass a temp file */
  prefsFile?: string;
  /** where Tether's own notices are kept (CONFIG_DIR/notices.json); in memory when absent */
  noticesFile?: string;
  /** where attachments are stored (CONFIG_DIR/attachments); tests pass a temp folder */
  attachmentsDir?: string;
  /** the request broker's policy steps (SPEC §7); none in the core */
  policy?: PolicyStep[];
  /** session core tuning, for tests */
  core?: { discoverMs?: number; evictMs?: number; idleMs?: number; hideProjects?: string; maxLive?: number };
  /**
   * Terminal mode (SPEC §8): Tether's tmux and where hooks report. index.ts turns it on (tmux on
   * TMUX_SOCKET, when installed); absent or false, the runner has no terminals (tests).
   */
  terminal?: false | { tmux?: Tmux; hookSocket?: string | null; spawn?: SpawnPty; pollMs?: number; quitTimeoutMs?: number; shell?: string };
}

export function createRunner(o: RunnerOptions) {
  // `runner-mac-*` on a cloud app is the person's Mac, which starts sessions on hosts without asking
  // (shared/peerLink.ts isMacPeer). Only the Mac app's own runner is known by one there, through its
  // cloud file's runnerId (upstreams.ts); a runner whose own id is one stays off a "cloud" primary.
  if ((o.primaryMeta?.kind ?? "cloud") === "cloud" && MAC_CLOUD_ID.test(o.runnerId))
    throw new Error(`runner id ${o.runnerId} is a name for the Mac app's own runner on a web app; give this runner another id (TETHER_CONFIG_DIR/runner.json runnerId) and its server a token of that name`);
  const originalLog = o.log ?? ((line: string) => console.log(line));
  o = { ...o, log: (line) => originalLog(redact(line)) };
  const bus = new EventBus<CoreEvents>();
  const ops = new OpRegistry();
  const azureCopy = o.credentials && new AzureCredentialCopy(o.credentials);
  /** this process's summary epoch (protocol.ts SummaryUpdate): a restart starts browsers' lists over */
  const epoch = crypto.randomUUID();

  /**
   * The id upstream `u` knows this runner by: a cloud upstream's own (its file's runnerId,
   * upstreams.ts), else the runner's. A module's own call is the runner's.
   */
  const idFor = (u: string) => (u !== INTERNAL && up.meta(u)?.runnerId) || o.runnerId;
  ops.register("ping", (_a, ctx) => ({ runnerId: idFor(ctx.upstream), at: Date.now() }));

  let harnesses = o.detectHarnesses();
  let name = o.name;
  /** a name typed in Tether (runner.json `name`) is the runner's everywhere; the default gives way to an upstream's own name */
  let typedName = o.nameTyped ?? (o.defaultName !== undefined && o.name !== o.defaultName);
  /** The name upstream `u` shows: a cloud upstream's own (its file's `name`) unless one was typed. */
  const nameFor = (u: string) => (!typedName && u !== INTERNAL && up.meta(u)?.name) || name;
  let currentBuild: RunnerBuild | undefined = o.build;
  /** What hello says to upstream `u`: the same for every server, but for who else this runner serves. */
  const helloInfo = async (u: string = PRIMARY): Promise<Omit<RunnerInfo, "connectedAt">> => ({
    id: idFor(u),
    name: nameFor(u),
    hostname: hostname(),
    version: o.version,
    ...(currentBuild ? { build: currentBuild } : {}),
    protocol: PROTOCOL_VERSION,
    harnesses: await harnesses,
    // "~" here: where a session started with No folder runs (newSession resolves it the same way).
    userHome: homedir(),
    git: true,
    gitActions: true,
    agentDiff: true,
    checkpointSteps: true,
    files: true,
    localImages: true,
    pinning: true,
    // The peers module's op (off with it).
    ...(process.env.TETHER_PEERS === "0" ? {} : { spawnedFamily: true }),
    existingWorktrees: true,
    archiveWorktree: true,
    stopAll: true,
    folderCommands: true,
    ...(prefs.paused() ? { paused: prefs.paused() } : {}),
    ...(azureCopy ? { azureCopyKey: azureCopy.publicKey } : {}),
    // The relay shows the runner to these people (shared/access.ts) and only its owners see the list.
    ...(prefs.shared().length ? { shared: prefs.shared() } : {}),
    // Owners only, as `shared` is (the relay strips it for anyone else).
    ...(up.multiHome && up.list(u).length ? { upstreams: up.list(u) } : {}),
    // What modules add (the peers module's starts waiting for the person, the same for every server).
    ...Object.assign({}, ...[...helloExtras].map((f) => f(u))),
  });
  /** modules' parts of hello, per server (ModuleContext.runnerInfo) */
  const helloExtras = new Set<(upstream: string) => Partial<RunnerInfo>>();

  // The servers this runner serves (upstreams.ts): the primary, and opt-in, more from a folder.
  const up = new Upstreams({
    primary: { ...(o.endpoint ? { endpoint: o.endpoint } : { url: o.url, token: o.token }), meta: o.primaryMeta ?? { kind: "cloud", label: "Tether" } },
    ...(o.upstreamsDir ? { dir: o.upstreamsDir } : {}),
    ...(o.upstreamsMax !== undefined ? { max: o.upstreamsMax } : {}),
    ...(o.upstreamsScanMs !== undefined ? { scanMs: o.upstreamsScanMs } : {}),
    log: o.log!,
    runnerId: o.runnerId,
    hello: helloInfo,
    ...(o.connection ? { connection: o.connection } : {}),
    events: {
      onRpc: (u, op, args, loginOwner) => ops.handle(op, args, loginOwner, u),
      ...(azureCopy ? { onAzureCopy: (_u: string, request: AzureCopyRequest) => azureCopy.handle(request, () => live.credentialsChanged()) } : {}),
      onDetach: (u, ids) => terminal?.detach(ids, u),
      onUnwatched: (upstream, sessionIds) => bus.emit("unwatched", { upstream, sessionIds }),
      // That server forgot every route with the old connection, so after a reconnect none of its
      // browsers watch anything until they subscribe again: the core stops tails nobody else watches.
      onState: (upstream, connected, push) => (connected ? bus.emit("connected", { upstream, push }) : bus.emit("disconnected", { upstream })),
      onViewers: (upstream, sessions) => bus.emit("viewers", { upstream, sessions }),
      onPeerRunners: (u, list) => peerPort.gotRunners(u, list),
      onPeer: (u, from, m) => peerPort.gotFrame(u, from, m),
    },
  });
  // A server forgets the runners it can reach with the connection: none through it until it says again.
  bus.on("disconnected", ({ upstream }) => peerPort.gotRunners(upstream, []));
  const peerPort = new PeerPort((u, m) => up.sendTo(u, m));
  /** Hello again to every server (what browsers see of this runner changed). */
  const helloAll = async () => {
    await Promise.all(up.ids().filter((u) => up.connected(u)).map(async (u) => up.sendTo(u, { t: "hello", runner: await helloInfo(u) })));
  };

  const prefs = new Prefs(o.prefsFile);
  readRunnerSettingsFrom(() => prefs.settings());
  const costs = new CostLedger(o.costsFile);
  const gates = new ToolGates(o.log);
  const sendNotes = new SendNotes(o.log);
  const core = new SessionCore({
    gates,
    sendNotes,
    costs,
    adapters: o.adapters ?? [],
    bus,
    send: (m) => up.sendAll(m),
    sendTo: (u, m) => up.sendTo(u, m),
    epoch,
    prefs,
    notices: o.noticesFile ? new NoticeStore(o.noticesFile) : undefined,
    log: o.log,
    discoverMs: o.core?.discoverMs,
    evictMs: o.core?.evictMs,
    hideProjects: o.core?.hideProjects,
  });
  // Open requests are kept in runner.json, so they survive a restart (SPEC §7).
  const broker = new RequestBroker(o.policy, { saved: prefs.requests(), closed: prefs.closedRequests(), persist: (open, closed) => prefs.setRequests(open, closed), log: o.log });
  const claudeAccounts = o.credentials?.file ? new ClaudeAccounts(join(dirname(o.credentials.file), "claude-accounts")) : undefined;
  const live = new LiveControl(core, broker, { idleMs: o.core?.idleMs, maxLive: o.core?.maxLive, attachmentsDir: o.attachmentsDir, credentials: o.credentials, claudeAccounts, costs });
  // /status says the harness's version.
  live.harnessVersion = async (h) => (await harnesses).find((x) => x.id === h)?.version;
  const stopHarnessLogin = registerHarnessLogin(ops, (harness, source) => {
    live.harnessLoginChanged(harness, source);
    if (!source) void core.refreshPlan(harness).catch(() => {});
  }, prefs, claudeAccounts, (source) => live.claudeAccountInUse(source), (source) => live.releaseClaudeAccount(source));
  ops.register("fallbackSetup", (a) => live.fallbackSetup(a.sessionId));
  ops.register("setFallbackChain", (a) => live.setFallbackChain(a.sessionId, a.enabled, a.steps, a.continueOnReset));
  ops.register("editFallbackPreset", (a) => live.editFallbackPreset(a));
  if (o.credentials) {
    ops.register("credentials", () => o.credentials!.status());
    ops.register("setCredential", (a) => { const result = o.credentials!.set(a.source, a.key, a.endpoint, a.deployment, a.rates); live.credentialsChanged(); return result; });
    ops.register("unsetCredential", (a) => { const result = o.credentials!.unset(a.source); live.credentialsChanged(); return result; });
    ops.register("setBedrock", (a) => { const result = o.credentials!.setBedrock(a); live.credentialsChanged(); return result; });
    ops.register("setAzure", (a) => { const result = o.credentials!.setAzure({ endpoint: a.endpoint, deployments: a.deployments, blockAnthropic: a.blockAnthropic }); live.credentialsChanged(); return result; });
    ops.register("setAzureKey", (a) => { const result = o.credentials!.setAzureKey(a); live.credentialsChanged(); return result; });
    ops.register("unsetAzureKey", (a) => { const result = o.credentials!.unsetAzureKey(a); live.credentialsChanged(); return result; });
    ops.register("testAzure", (a) => {
      const deployment = typeof a.deployment === "string" ? a.deployment : "";
      const problem = o.credentials!.azureProblem(deployment);
      return problem ? { ok: false, text: problem } : testAzure(o.credentials!.snapshot("azure", deployment));
    });
    ops.register("billingSources", (a) => live.sources(a.harness));
    ops.register("refreshPlan", async (a) => { await core.refreshPlan(a.harness); return null; });
    ops.register("planUsages", async (a) => {
      const subscribed = core.o.adapters.filter((x) => x.planUsage || x.planUsageFor);
      if (a?.refresh) await Promise.all(subscribed.map((x) => core.refreshPlan(x.id).catch(() => undefined)));
      // Each main login's plan, and for one whose reports carry no identity (Codex, Antigravity) its email.
      const logins = new Map(await Promise.all(subscribed.map(async (x) => [x.id, await loginInfo(x.id)] as const)));
      // Each extra Claude plan's exact tier, from its own profile (else what it was signed in as).
      const accountTiers = new Map(await Promise.all((core.o.adapters.some((x) => x.id === "claude") ? core.allPlanEntries("claude") : []).filter((e) => isAccountSource(e.source)).map(async (e) => {
        const dir = (() => { try { return claudeAccounts?.configDir(e.source as AccountSource); } catch { return undefined; } })();
        return [e.source, (dir ? await claudeTier(dir) : undefined) ?? claudeAccounts?.read(e.source as AccountSource)?.plan] as const;
      })));
      return {
        plans: subscribed.flatMap((x) =>
          core.allPlanEntries(x.id)
            .filter((e) => e.source === "subscription" || isAccountSource(e.source))
            .map((e) => {
              const login = e.source === "subscription" ? logins.get(x.id) : undefined;
              const email = !e.identity && (x.id === "codex" || x.id === "antigravity") ? login?.email : undefined;
              // An extra Claude plan: what it was signed in as.
              const tier = login?.plan ?? (isAccountSource(e.source) ? accountTiers.get(e.source) : undefined);
              const identity = e.identity ? { email: e.identity.email, organization: e.identity.organization, ...(e.identity.accountId ? { accountId: e.identity.accountId } : {}) } : email ? { email, organization: "" } : undefined;
              return { harness: x.id, source: e.source, plan: e.plan, ...(identity ? { identity } : {}), ...(tier ? { tier } : {}) };
            }),
        ),
      };
    });
    ops.register("setSessionSource", async (a) => { await live.setSource(String(a.sessionId ?? ""), a.source); return null; });
  }
  // The level in force for agents on other computers (its default when never set): what the Mac app's Runners card shows.
  const withPeerAccess = (s: RunnerSettings): RunnerSettings => ({ ...s, peerAccess: peerAccessOf(s.peerAccess), peerOptIn: true });
  ops.register("runnerSettings", () => withPeerAccess(prefs.settings()));
  ops.register("setRunnerSettings", (a) => withPeerAccess(prefs.setSettings({ ...(typeof a?.backgroundSubagents === "boolean" ? { backgroundSubagents: a.backgroundSubagents } : {}), ...(typeof a?.conciseReplies === "boolean" ? { conciseReplies: a.conciseReplies } : {}), ...(isPeerAccess(a?.peerAccess) ? { peerAccess: a.peerAccess } : {}) })));
  ops.register("setRunnerName", async (a, ctx) => {
    const typed = cleanRunnerName(a?.name);
    prefs.setName(typed);
    typedName = !!typed && typed !== cleanRunnerName(o.appName);
    name = typed || o.defaultName || o.name;
    // A repeated hello on the same connection just updates what the browsers see.
    await helloAll();
    // What the asking server now shows (a blank rename there goes back to that server's own name).
    return { name: nameFor(ctx.upstream) };
  });
  // Owners only: the relay refuses it from anyone else (shared/access.ts MANAGE_OPS). Taken from
  // every upstream: each connected server has full owner rights (decision 11, README), so a joined
  // app's owner may change who the runner is shared with, as its own server's owner may.
  ops.register("setRunnerAccess", async (a) => {
    const people = prefs.setShared(a?.people);
    await helloAll();
    return { people };
  });
  registerSessionOps(ops, core, live);
  const shellRuns = new ShellRuns(core, live, { shell: (o.terminal || undefined)?.shell });
  registerShellOps(ops, shellRuns);
  const t = o.terminal || undefined;
  const terminal =
    t && (t.tmux || Bun.which("tmux"))
      ? new TerminalControl({
          core,
          live,
          tmux: t.tmux ?? new Tmux({ wrapStart: systemdScopeWrap(TMUX_SOCKET) }),
          // Each attach's frames and backpressure are its own server's.
          sinkFor: (u) => ({ send: (m) => up.sendTo(u, m), buffered: () => up.buffered(u) }),
          hookSocket: t.hookSocket ?? null,
          spawn: t.spawn,
          pollMs: t.pollMs,
          quitTimeoutMs: t.quitTimeoutMs,
          shell: t.shell,
          log: o.log,
        })
      : undefined;
  registerTerminalOps(ops, terminal);
  // The desktop app's quit dialog (stopAll.ts); owners only (shared/access.ts MANAGE_OPS).
  const helloAgain = () => void helloAll();
  // The pause is the primary's (the desktop app that runs this runner): another upstream (a Mac
  // joined as a guest, or the web app) may not stop or resume everything here.
  const primaryOnly = (ctx: { upstream: string }, what: string) => {
    if (ctx.upstream !== PRIMARY && ctx.upstream !== INTERNAL) throw new Error(`${what} is only taken from this runner's own server, not from another app connected to it.`);
  };
  ops.register("stopAll", (_a, ctx) => (primaryOnly(ctx, "Stop all"), stopAll({ core, live, shellRuns, terminal, onPause: helloAgain, log: o.log })));
  ops.register("resumeAll", (_a, ctx) => (primaryOnly(ctx, "Resume all"), resumeAll({ core, live, onPause: helloAgain, log: o.log })));

  /** how to fork (modules/index.ts ForkOptions) */
  type ForkOptions = { messageId?: string; permissionMode?: string; title?: string; sideOf?: string };
  /** the fork module's (SPEC §16): the core only passes calls on */
  let forker: ((id: string, o: ForkOptions) => Promise<string>) | undefined;

  const lookAt = (s: Session) => ({
    summary: s.summary,
    status: s.state.status,
    requests: s.state.requests.map((r) => r.id),
    state: s.state,
    busy: s.shellsRunning > 0 || s.childRunning || !!s.sending || !!s.starting || !!s.state.backgroundSubagents || !!s.state.watching?.length,
    background: !!s.driver?.busy(),
  });

  // Adapters' upkeep (Adapter.housekeeping): started once the restart's sessions are back.
  let stopped = false;
  const housekeepingStops: (() => void)[] = [];
  const startHousekeeping = () => {
    for (const a of core.o.adapters) {
      if (!a.housekeeping) continue;
      // Tether is on it: a driver, one starting, or its TUI (a handed-off session has no driver).
      const attached = (nativeId: string) => [...core.sessions.values()].some((s) => s.summary.harness === a.id && s.summary.nativeId === nativeId && (!!s.driver || !!s.starting || s.summary.mode !== "stored"));
      try {
        const stop = a.housekeeping(attached);
        if (stop) housekeepingStops.push(stop);
      } catch (e) { core.log(`${a.id} housekeeping: ${(e as Error).message}`); }
    }
  };

  const timer = setInterval(async () => {
    const before = JSON.stringify(await harnesses);
    harnesses = o.detectHarnesses();
    // A repeated hello on the same connection just updates what the browsers see.
    if (JSON.stringify(await harnesses) !== before) await helloAll();
  }, o.harnessCheckMs ?? 60_000);
  timer.unref?.();

  if (o.detectBuild) {
    // Refresh at startup and hourly; re-send hello when build changes.
    const refreshBuild = async () => {
      const before = JSON.stringify(currentBuild);
      // A failed read (git busy, offline) keeps what was known.
      const next = await o.detectBuild!().catch(() => undefined);
      if (next && JSON.stringify(next) !== before) {
        currentBuild = next;
        await helloAll();
      }
    };
    void refreshBuild();
    const buildTimer = setInterval(refreshBuild, o.buildCheckMs ?? 3_600_000);
    buildTimer.unref?.();
  }

  return {
    bus,
    ops,
    /** the servers it serves (upstreams.ts) */
    upstreams: up,
    epoch,
    core,
    live,
    shellRuns,
    harnesses: () => harnesses,
    terminal,
    gates,
    sendNotes,
    /** what modules may know about sessions (modules/index.ts ModuleContext) */
    look: {
      gates,
      sendNotes,
      session: (id: string) => {
        const s = core.sessions.get(id);
        return s ? lookAt(s) : undefined;
      },
      loaded: () => [...core.sessions.values()].map(lookAt),
      viewersOf: (id: string) => live.read.viewersOf(id),
      // Every server: only desktop apps' show it (the cloud's relay ignores it), each its own.
      notifyApp: (n: AppNotice) => void up.sendAll({ t: "notify", n }),
      notifyAppVia: (u: string, n: AppNotice) => void up.sendTo(u, { t: "notify", n }),
      // What a server knows this runner by (its id, and with a cloud upstream's own id, its app URL).
      upstreamIdentity: (u: string) => {
        const m = u === INTERNAL ? undefined : up.meta(u);
        return { runnerId: idFor(u), ...(m?.runnerId && m.appUrl ? { appUrl: m.appUrl } : {}) };
      },
      cloudApp: (u: string) => u !== INTERNAL && up.cloudApp(u),
      runnerInfo: {
        add: (f: (upstream: string) => Partial<RunnerInfo>) => {
          helloExtras.add(f);
          return () => void helloExtras.delete(f);
        },
        changed: () => void helloAll(),
      },
      apiCost: (id: string) => (costs.has(id) || prefs.get(id).metered ? costs.get(id) : undefined),
      hiddenFolder: (path: string) => core.hidden(path),
      peerLink: peerPort,
      sessions: {
        adapters: () => o.adapters ?? [],
        open: async (id: string) => lookAt(await core.open(id)),
        adopt: async (harness: HarnessId, nativeId: string, projectPath: string, opts: StartOpts, source: BillingSource, from?: string, extra: { stored?: boolean; forkedFrom?: ForkedFrom; keys?: Pick<SessionPrefs, "lastKey">; sideOf?: string; fresh?: boolean } = {}) => {
          const id = sessionId(harness, nativeId);
          opts = live.forSource(harness, source, opts);
          core.o.prefs.set(id, { projectPath, ...chosenOf(core.adapter(harness), opts), source, ...(hasSourceModels(source) && opts.model ? { deployment: opts.model } : {}), ...(from ? { carrying: true } : {}), ...(extra.forkedFrom ? { forkedFrom: extra.forkedFrom } : {}), ...extra.keys, ...(extra.sideOf ? { sideOf: extra.sideOf } : {}) });
          for (const n of from ? core.notices.get(from) : []) core.notices.add(id, n);
          // A new session on a key (a Move, or a source change's new thread), metered from its first
          // request: what it brought across was spent elsewhere, and a carry adds that (live.ts
          // carryCost). Resuming the imported history doesn't mean unknown earlier usage here.
          if (isCredentialSource(source)) {
            try { live.beginCost(id, true); } catch { core.log("Couldn't save this session's API cost coverage. Its total is unknown."); }
          }
          const s = extra.fresh ? core.create(harness, nativeId, projectPath, opts) : await core.open(id);
          core.book.upsert([s.summary]);
          if (from) {
            if (extra.stored) return id;
            // A source change: nothing is anyone's until the harness has confirmed it.
            try { await live.resumeLive(s); }
            catch (e) { core.dropFresh(s); throw e; }
            return id;
          }
          // A fork: its source is the original's, already confirmed there. Nothing starts until its first send.
          if (extra.stored) return id;
          // A failure (a key refused, a source it can't confirm) stays on the session: nothing falls back.
          await live.resumeLive(s).catch(() => {});
          return id;
        },
        setStartedFrom: (id: string, from: StartedFrom) => {
          core.o.prefs.set(id, { startedFrom: from });
          const s = core.sessions.get(id);
          if (s) core.touch(s, { startedFrom: from });
        },
        // Not started: its first send does that, after whatever the module sets up for it.
        create: async ({ harness, projectPath, source, ...opts }: { harness: HarnessId; projectPath: string; source: BillingSource } & StartOpts) => {
          const s = await live.createSession(harness, core.folder(projectPath), opts, source);
          core.touch(s);
          return s.id;
        },
        newId: (harness: HarnessId, projectPath: string, opts: StartOpts, source: BillingSource) => live.newNativeId(harness, projectPath, opts, source),
        sources: (harness: HarnessId) => live.sources(harness),
        sourceOf: async (id: string) => live.sourceOf(await core.open(id)),
        sourceForNew: (harness: HarnessId, source: unknown) => live.sourceForNew(harness, source),
        send: (id: string, text: string) => live.send(id, text, [], { tether: true }),
        tell: (id: string, text: string, attachments: Attachment[] = []) => (live.attachments.markUsed(attachments), live.tell(id, defang(text), attachments)),
        answer: (id: string, requestId: string, a: RequestAnswer) =>
          live.answerRequest(id, requestId, a.allow ? { ...a, ...(a.notes ? { notes: defang(a.notes) } : {}) } : { allow: false, ...(a.reason ? { reason: defang(a.reason) } : {}) }),
        carrier: (f: NonNullable<LiveControl["carrier"]>) => { live.carrier = f; },
        fallbackMover: (f: NonNullable<LiveControl["fallbackMover"]>) => { live.fallbackMover = f; },
        fallbackArchiver: (f: NonNullable<LiveControl["fallbackArchive"]>) => { live.fallbackArchive = f; },
        fork: (id: string, f: ForkOptions = {}) => (forker ? forker(id, f) : Promise.reject(new Error("This runner can't fork sessions."))),
        forker: (f: (id: string, o: ForkOptions) => Promise<string>) => {
          forker = f;
          // /fork (SPEC §9 Commands): the whole session.
          live.forker = (id) => f(id, {});
        },
        moveSides: (from: string, to: string) => core.moveSides(from, to),
        sideChatsOf: (id: string) => core.o.prefs.sideChatsOf(id),
        closeDriver: async (id: string) => {
          const s = core.sessions.get(id);
          if (s) await live.release(s);
        },
        kept: (id: string) => {
          const p = core.o.prefs.get(id);
          return { ...(p.archived ? { archived: true } : {}), ...(p.movedTo ? { movedTo: p.movedTo } : {}) };
        },
        projects: () => core.listProjects(),
        // Side chats (SPEC §16a) aren't in the lists: they show under their session.
        list: () => core.listed().filter((r) => !r.sideOf),
        archived: async () => (await core.listSessions({ archived: true, limit: 2000 })).sessions,
        all: async () => (await core.listSessions({ all: true, limit: 2000 })).sessions.filter((r) => !r.sideOf),
        storeFile: async (id: string, projectPath: string) => {
          const parsed = parseSessionId(id);
          const adapter = parsed && core.o.adapters.find((a) => a.id === parsed.harness);
          return adapter?.storeFile ? adapter.storeFile(parsed!.nativeId, projectPath).catch(() => undefined) : undefined;
        },
        folder: (path: string) => core.folder(path),
        ask: async (id: string, prompt: string, opts: { system: string; timeoutMs: number }) => {
          const s = await core.open(id);
          const adapter = core.adapter(s.summary.harness);
          if (!adapter.ask) throw new Error("This session's harness can't generate text.");
          // The session's own source, as its next start would use it: a missing key stops here.
          const credential = live.credentialFor(s.summary.harness, live.sourceOf(s), live.deploymentOf(s));
          // On a key, what it cost goes in the session's API ledger with its turns'.
          const onCost = credential && isCredentialSource(credential.source) ? (c: SessionCost) => void live.sideCost(s.id, c) : undefined;
          return adapter.ask(s.summary.projectPath, prompt, { ...opts, ...(credential ? { credential } : {}), ...(onCost ? { onCost } : {}) });
        },
        holdFolder: (folder: string, why: string) => live.holdFolder(folder, why),
        heldWhy: (id: string) => live.heldWhy(id),
        queue: (id: string, text: string, attachments: Attachment[] = []) => (live.attachments.markUsed(attachments), live.queue.add(id, text, attachments)),
        handOverQueue: (from: string, to: string) => live.queue.handOver(from, to),
        recent: async (id: string, limit: number) => {
          const s = await core.open(id);
          return (await core.load(s)).newest(limit).messages;
        },
        messages: async (id: string) => (await core.load(await core.open(id))).messages,
        rename: async (id: string, title: string) => {
          const s = await core.open(id);
          core.o.prefs.set(s.id, { title });
          core.o.prefs.flush();
          core.touch(s, { title });
        },
        interrupt: (id: string) => live.interrupt(id),
        setArchived: async (id: string, archived: boolean, by?: string) => void (await core.setArchived(await core.open(id), archived, undefined, by)),
        setWorktree: async (id: string, worktree: WorktreeRecord) => core.setWorktree(await core.open(id), worktree),
        worktree: (id: string) => prefs.get(id).worktree,
        // A session that went on under another id (a source change, a renewal) isn't one: its successor has the record.
        worktreeUsers: (path?: string) =>
          prefs
            .ids((p) => !p.carried && !p.movedTo && !!p.worktree && (path === undefined || resolve(p.worktree.path) === resolve(path)))
            .map((id) => ({ id, worktree: prefs.get(id).worktree!, ...(prefs.get(id).archived ? { archived: true } : {}) })),
        setup: async (id: string, command: string, { beforeRelease, ...run }: Omit<SetupRun, "done"> & { beforeRelease?: () => void | Promise<void> } = {}) => {
          const s = await core.open(id);
          live.queue.setupStarted(s);
          let settle!: (v: { ok: boolean; why: string }) => void;
          const done = new Promise<{ ok: boolean; why: string }>((r) => (settle = r));
          const end = async (ok: boolean, why: string) => {
            // What the setup left, taken before anything waiting can reach the agent (the gate holds until then).
            await Promise.resolve(beforeRelease?.()).catch(() => {});
            live.queue.setupEnded(s, ok);
            // Home shows it as needing you, whether or not anything waits.
            if (!ok) live.read.set(s.id, { failure: `${why} What you send waits: re-run the setup, or send anyway.` });
            settle({ ok, why });
          };
          await shellRuns.run(id, command, { ...run, done: (ok, why) => void end(ok, why) }).catch((e) => end(false, `The worktree's setup couldn't start: ${(e as Error).message}`));
          return { done };
        },
        notice: async (id: string, msg: Msg, where: { first?: boolean; after?: string } = {}) => {
          const s = core.sessions.get(id);
          // Not read yet: it joins what the store has when it's read.
          if (!s?.transcript) {
            core.notices.add(id, { msg, ...where });
            if (s) s.overlay = core.notices.get(id);
            return;
          }
          s.apply({ type: "msg", msg });
          const n = s.overlay.find((x) => x.msg.id === msg.id);
          if (n && (where.first || where.after)) {
            n.first = where.first;
            n.after = where.after;
            core.notices.set(id, s.overlay);
          }
        },
      },
    },
    start: async () => {
      core.startDiscovery();
      if (o.attachmentsDir) live.attachments.startHousekeeping();
      void live.desk.restore();
      const rejoined = live.rejoin();
      // Before connecting, so the first summary already shows readopted terminals.
      await terminal?.start();
      // Queues come back after the sessions that kept running are joined again and the TUIs are
      // readopted (a queue held for a terminal that is gone must not wait for it).
      // A worktree setup a restart cut off: failed, so what's sent waits for Re-run setup or Send anyway.
      for (const id of live.queue.setupsCutOff()) live.read.set(id, { failure: "The worktree's setup was cut off by a runner restart. What you send waits: re-run the setup, or send anyway." });
      void rejoined.finally(async () => {
        await live.restoreRetries();
        await live.queue.restore();
        live.restoreFallbackTimers();
        if (!stopped) startHousekeeping();
      });
      up.start();
    },
    /** Closes live sessions (their harnesses flush), then the connection. */
    stop: async () => {
      clearInterval(timer);
      stopped = true;
      for (const stop of housekeepingStops.splice(0)) stop();
      // Before the notices are written for the last time: their cards end as not sent (and their
      // process groups get SIGKILL 2 s on, waited for at the end).
      const shells = shellRuns.stopAll();
      terminal?.stop();
      stopHarnessLogin();
      core.stop();
      live.attachments.stop();
      await live.closeAll().catch(() => {});
      core.o.prefs.flush();
      up.stop();
      await shells;
    },
  };
}
