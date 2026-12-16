import { accountIdentity } from "../accountIdentity";
import type { ClaudeAccounts } from "../adapters/claude/accounts";
import { isAccountSource, type AccountSource } from "../../../shared/credentials";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizedOrganization, type HarnessAccount, type HarnessLoginFlow, type HarnessLoginStatus } from "../../../shared/harnessLogin";
import { HARNESS_LABELS, type HarnessId } from "../../../shared/transcript";
import { AcpClient } from "../adapters/acp/client";
import { acpArgv, forgetAccount, lastTier, reader } from "../adapters/antigravity/store";
import { claudeEnv, claudeSubscriptionStatus, clearClaudeLoginStatus } from "../adapters/claude/credentials";
import { call as codexCall, connect as codexConnect } from "../adapters/codex/daemon";
import { HARNESS_BINS } from "../adapters/detect";
import { childEnv } from "../childEnv";
import type { OpContext, OpRegistry } from "./ops";
import type { Prefs } from "./prefs";

const FLOW_MS = 15 * 60_000;
/** The providers OpenCode's own auth file names (never what it holds). */
export function opencodeAuthProviders(file = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "auth.json")): string[] {
  try {
    const auth = JSON.parse(readFileSync(file, "utf8"));
    return auth && typeof auth === "object" && !Array.isArray(auth) ? Object.keys(auth).filter((k) => /^[\w.-]{1,64}$/.test(k)).sort() : [];
  } catch {
    return [];
  }
}
const OPENCODE_OWN_LOGIN = "OpenCode signs in to its providers itself: run `opencode auth login` in a terminal.";
const READ_MS = 10_000;
const SIGN_IN_PAGES: Record<HarnessId, string[]> = {
  claude: ["https://claude.ai/oauth/authorize", "https://claude.com/oauth/authorize"],
  codex: ["https://auth.openai.com/codex/device"],
  antigravity: ["https://accounts.google.com/o/oauth2/auth", "https://accounts.google.com/o/oauth2/v2/auth"],
  // OpenCode signs in to its providers in its own terminal (`opencode auth login`), never through Tether.
  opencode: [],
};

function signInUrl(harness: HarnessId, value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 4096) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password && SIGN_IN_PAGES[harness].includes(url.origin + url.pathname)) return url.href;
  } catch {}
}

function assertHarness(value: HarnessId) {
  if (!Object.hasOwn(HARNESS_LABELS, value)) throw new Error("Unknown harness.");
}

const account = (...args: Parameters<typeof accountIdentity>): HarnessLoginStatus => ({
  state: "signedIn",
  ...accountIdentity(...args),
});

async function agyCall(method: string) {
  const acp = new AcpClient({ argv: acpArgv(), cwd: homedir() });
  try {
    await acp.call("initialize", { protocolVersion: 1, clientCapabilities: {} }, READ_MS);
    return await acp.call(method, {}, READ_MS);
  } finally {
    await acp.close();
  }
}

const LOGIN_EMAIL_MS = 5 * 60_000;
const loginInfos = new Map<HarnessId, { at: number; info: Promise<{ email?: string; plan?: string }> }>();
/**
 * The email a harness's main login is signed in with (Codex and Antigravity don't tag their plan
 * reports with it, for telling accounts apart across runners) and its plan ("max", "plus"). Read at
 * most every five minutes.
 */
export function loginInfo(harness: HarnessId): Promise<{ email?: string; plan?: string }> {
  const had = loginInfos.get(harness);
  if (had && Date.now() - had.at < LOGIN_EMAIL_MS) return had.info;
  // Claude: its exact tier ("max_20x") when it says, not only the family ("max").
  if (harness === "claude") {
    const info = claudeTier().then((plan) => (plan ? { plan } : {}));
    loginInfos.set(harness, { at: Date.now(), info });
    return info;
  }
  const info = loginStatus(harness).then(
    (s) => (s.state === "signedIn" ? { ...(s.email?.trim() ? { email: s.email.trim() } : {}), ...(s.plan?.trim() ? { plan: s.plan.trim() } : {}) } : {}),
    () => ({}),
  );
  loginInfos.set(harness, { at: Date.now(), info });
  return info;
}

const claudeTiers = new Map<string, { at: number; tier: Promise<string | undefined> }>();
/** A Claude login's tier as `claude auth status` gives it (planTier, else subscriptionType); `configDir`: an extra plan's. Read at most every five minutes. */
export function claudeTier(configDir?: string): Promise<string | undefined> {
  const key = configDir ?? "";
  const had = claudeTiers.get(key);
  if (had && Date.now() - had.at < LOGIN_EMAIL_MS) return had.tier;
  const tier = (Bun.which(HARNESS_BINS.claude) ? claudeSubscriptionStatus(HARNESS_BINS.claude, configDir) : Promise.resolve(undefined)).then(
    (s: any) => (s?.authMethod === "claude.ai" && s.loggedIn === true ? (typeof s.planTier === "string" && s.planTier) || (typeof s.subscriptionType === "string" && s.subscriptionType) || undefined : undefined),
    () => undefined,
  );
  claudeTiers.set(key, { at: Date.now(), tier });
  return tier;
}

async function loginStatus(harness: HarnessId, configDir?: string): Promise<HarnessLoginStatus> {
  assertHarness(harness);
  if (!Bun.which(HARNESS_BINS[harness])) return { state: "unavailable" };
  try {
    switch (harness) {
      case "claude": {
        const status = await claudeSubscriptionStatus(HARNESS_BINS.claude, configDir);
        if (status?.authMethod === "claude.ai" && status.loggedIn === true) return account(status.email, status.subscriptionType, status.orgName, status.orgId);
        return { state: typeof status?.loggedIn === "boolean" ? "signedOut" : "unknown" };
      }
      case "codex": {
        const { account: current } = await codexCall("account/read", { refreshToken: false }, READ_MS);
        return current?.type === "chatgpt" ? account(current.email, current.planType) : { state: "signedOut" };
      }
      case "antigravity": {
        const result = await agyCall("session/list");
        const info = result?._meta?.antigravity;
        let tier = info?.tier?.name;
        if (!tier) {
          if (!lastTier) await reader.configInfo().catch(() => undefined);
          tier = lastTier;
        }
        return account(info?.email, tier);
      }
      case "opencode": {
        // Its own config's readiness: the providers it's signed in to (`opencode auth login`), by name only.
        const providers = opencodeAuthProviders();
        return providers.length ? { state: "signedIn", organization: providers.join(", ") } : { state: "signedOut" };
      }
    }
  } catch (e) {
    return { state: harness === "antigravity" && e instanceof Error && e.message === "Authentication required" ? "signedOut" : "unknown" };
  }
}

interface Flow {
  owner: string;
  view: HarnessLoginFlow;
  abort: AbortController;
  sendCode?: (code: string) => void;
}

/** CLI output is private. Only recognized browser URLs and prompt state can become RPC results. */
async function cliLogin(harness: "claude" | "antigravity", flow: Flow, configDir?: string) {
  const argv = harness === "claude" ? [HARNESS_BINS.claude, "auth", "login", "--claudeai"] : [...acpArgv(), "--login"];
  const authEnv = harness === "claude" ? { ...claudeEnv(), ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}) } : {};
  const proc = Bun.spawn(argv, {
    cwd: homedir(), env: childEnv({ ...authEnv, BROWSER: "/bin/false", CLAUDECODE: undefined }),
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const abort = () => { proc.kill("SIGKILL"); };
  flow.abort.signal.addEventListener("abort", abort, { once: true });
  flow.sendCode = (code) => { proc.stdin.write(code + "\n"); proc.stdin.flush(); };

  async function read(stream: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder();
    let tail = "";
    for await (const bytes of stream) {
      tail = (tail + decoder.decode(bytes, { stream: true })).slice(-8192);
      if (flow.view.state !== "pending") continue;
      const clean = tail.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
      // Only use the initial challenge, before any pasted code can appear in output.
      if (!flow.view.url && flow.sendCode) {
        for (const match of clean.matchAll(/https:\/\/[^\s<>"']+(?=\s)/g)) {
          const url = signInUrl(harness, match[0]);
          if (url) { flow.view.url = url; break; }
        }
      }
      if (/paste (?:the authorization )?code(?: here if prompted|, or the full URL)/i.test(clean) && flow.sendCode) flow.view.acceptsCode = true;
    }
  }

  try {
    const [code] = await Promise.all([proc.exited, read(proc.stdout), read(proc.stderr)]);
    return code === 0;
  } finally {
    flow.abort.signal.removeEventListener("abort", abort);
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
  }
}

/** Use the same Codex daemon that owns subscription sessions, so its auth cache updates as well. */
async function codexLogin(flow: Flow) {
  const rpc = await codexConnect("tether-login");
  let loginId: string | undefined;
  let completed = false;
  let early: { id: string; success: boolean } | undefined;
  let finish!: (success: boolean) => void;
  const result = new Promise<boolean>((resolve) => { finish = resolve; });
  const abort = () => finish(false);
  flow.abort.signal.addEventListener("abort", abort, { once: true });
  rpc.onClose(abort);
  rpc.onNotify((method, params) => {
    if (method !== "account/login/completed" || typeof params.loginId !== "string") return;
    if (!loginId) early = { id: params.loginId, success: params.success === true };
    else if (params.loginId === loginId) {
      completed = true;
      finish(params.success === true);
    }
  });
  try {
    if (flow.abort.signal.aborted) return false;
    const response = await rpc.call("account/login/start", { type: "chatgptDeviceCode" }, 30_000);
    if (typeof response?.loginId === "string") loginId = response.loginId;
    const url = signInUrl("codex", response?.verificationUrl);
    const deviceCode = response?.userCode;
    if (!loginId || !url || typeof deviceCode !== "string" || !/^[A-Z0-9-]{4,20}$/.test(deviceCode)) return false;
    if (flow.view.state === "pending") flow.view = { state: "pending", url, deviceCode };
    if (early?.id === loginId) {
      completed = true;
      return early.success;
    }
    return await result;
  } finally {
    if (loginId && !completed) await rpc.call("account/login/cancel", { loginId }, READ_MS).catch(() => {});
    flow.abort.signal.removeEventListener("abort", abort);
    rpc.close();
  }
}

async function logout(harness: HarnessId) {
  switch (harness) {
    case "codex":
      await codexCall("account/logout", {}, READ_MS);
      break;
    case "antigravity":
      await agyCall("logout");
      break;
    case "opencode":
      throw new Error(OPENCODE_OWN_LOGIN);
    case "claude": {
      const proc = Bun.spawn([HARNESS_BINS.claude, "auth", "logout"], {
        cwd: homedir(), env: childEnv(claudeEnv()), stdin: "ignore", stdout: "ignore", stderr: "ignore",
      });
      const timer = setTimeout(() => proc.kill("SIGKILL"), READ_MS);
      try {
        if (await proc.exited !== 0) throw new Error("Claude sign-out failed.");
      } finally { clearTimeout(timer); }
      break;
    }
  }
}

export async function probeClaudeAccount(accounts: ClaudeAccounts, source: AccountSource): Promise<HarnessLoginStatus> {
  const expected = accounts.read(source);
  if (!expected) throw new Error("Unknown Claude account.");
  const status = await loginStatus("claude", accounts.configDir(source));
  return status.state === "signedIn" && (
    status.accountId !== expected.accountId ||
    normalizedOrganization(status.organization ?? "", status.email ?? "") !== normalizedOrganization(expected.organization, expected.email)
  ) ? { state: "signedOut" } : status;
}

export function registerHarnessLogin(ops: OpRegistry, changed: (harness: HarnessId, source?: AccountSource) => void, prefs?: Pick<Prefs, "accountName" | "setAccountName">, accounts?: ClaudeAccounts, accountInUse?: (source: AccountSource) => boolean, releaseAccount?: (source: AccountSource) => Promise<void>) {
  const flows = new Map<string, Flow>();
  const busy = new Set<HarnessId>();
  const active = new Map<HarnessId, string>();
  /**
   * The flow's owner: the person, as the server the rpc came through names them, namespaced by that
   * server (upstreams.ts). Two servers may name different people alike (every desktop app's owner is
   * `local:owner`), so one can never poll, answer or cancel a sign-in another started.
   */
  const ownerOf = (ctx: OpContext) => (ctx.loginOwner ? `${ctx.upstream}/${ctx.loginOwner}` : undefined);
  const get = (id: string, owner?: string) => {
    const flow = flows.get(id);
    if (!flow || flow.owner !== owner) throw new Error("This sign-in has ended. Start again.");
    return flow;
  };
  const stop = (flow: Flow, state: "cancelled" | "expired") => {
    if (flow.view.state !== "pending") return;
    flow.view = { state };
    flow.abort.abort();
    flow.sendCode = undefined;
  };
  const refresh = async (harness: HarnessId, source?: AccountSource) => {
    if (!source) loginInfos.delete(harness);
    if (harness === "claude" && !source) clearClaudeLoginStatus();
    if (harness === "antigravity") {
      forgetAccount();
      await reader.close();
    }
    changed(harness, source);
  };
  const named = (harness: HarnessId, status: HarnessLoginStatus, source?: AccountSource): HarnessLoginStatus => {
    if (status.state !== "signedIn" || !status.accountId) return status;
    const displayName = prefs?.accountName(harness, status.accountId, source);
    return displayName ? { ...status, displayName } : status;
  };
  const accountStatus = (source: AccountSource): Promise<HarnessLoginStatus> => {
    if (!accounts) throw new Error("Unknown Claude account.");
    return probeClaudeAccount(accounts, source);
  };
  ops.register("harnessLoginStatus", async ({ harness }) => named(harness, await loginStatus(harness)));
  ops.register("listHarnessAccounts", async ({ harness }) => {
    assertHarness(harness);
    if (harness !== "claude" || !accounts) return [];
    return Promise.all(accounts.list().map(async ({ source, identity }): Promise<HarnessAccount> => {
      const current = await accountStatus(source).catch((): HarnessLoginStatus => ({ state: "unknown" }));
      const status = named(harness, { state: "signedIn", ...identity, ...(current.state === "signedIn" ? current : {}) }, source);
      const probe: HarnessAccount["probe"] = current.state === "signedIn" ? "signedIn" : current.state === "signedOut" ? "signedOut" : "unknown";
      return { source, status, available: current.state === "signedIn", probe };
    }));
  });
  ops.register("removeHarnessAccount", async ({ harness, source }) => {
    if (harness !== "claude" || !accounts || !isAccountSource(source)) throw new Error("Unknown Claude account.");
    if (busy.has(harness) || accountInUse?.(source)) throw new Error("Close the account's terminal or wait for its current turn, then try again.");
    const identity = accounts.read(source);
    if (!identity) throw new Error("Unknown Claude account.");
    busy.add(harness);
    accounts.signingIn.add(source);
    try {
      await releaseAccount?.(source);
      accounts.remove(source);
      await refresh(harness, source);
      if (prefs?.accountName(harness, identity.accountId, source)) prefs.setAccountName(harness, identity.accountId, "", source);
      return null;
    } finally {
      accounts.signingIn.delete(source);
      busy.delete(harness);
    }
  });
  ops.register("renameHarnessAccount", async ({ harness, accountId, displayName, source }) => {
    if (!prefs) throw new Error("Account settings are unavailable.");
    if (typeof displayName !== "string" || /[\u0000-\u001f\u007f]/.test(displayName) || displayName.trim().length > 80) {
      throw new Error("Use a display name of up to 80 characters.");
    }
    assertHarness(harness);
    if (busy.has(harness)) throw new Error("An account update is already running.");
    busy.add(harness);
    try {
      if (harness === "claude") clearClaudeLoginStatus();
      if (source !== undefined && (harness !== "claude" || !isAccountSource(source))) throw new Error("Unknown Claude account.");
      const expected = source ? accounts?.read(source) : undefined;
      const status = source ? expected && { state: "signedIn" as const, ...expected } : await loginStatus(harness);
      if (status?.state !== "signedIn" || !status.accountId || status.accountId !== accountId) {
        throw new Error("The signed-in account changed. Reload Accounts and try again.");
      }
      const name = displayName.trim();
      prefs.setAccountName(harness, accountId, name, source);
      return name ? { ...status, displayName: name } : status;
    } finally {
      busy.delete(harness);
    }
  });
  ops.register("harnessLoginStart", ({ harness, account: target }, ctx) => {
    const owner = ownerOf(ctx);
    if (!owner) throw new Error("Harness sign-in requires an owner connection.");
    assertHarness(harness);
    if (!Bun.which(HARNESS_BINS[harness])) throw new Error("This harness isn't installed.");
    if (harness === "opencode") throw new Error(OPENCODE_OWN_LOGIN);
    // A reloaded or evicted page loses its flowId; give the same owner their running flow back.
    const current = active.get(harness);
    const resumable = current ? flows.get(current) : undefined;
    if (current && resumable?.owner === owner && resumable.view.state === "pending") return { flowId: current };
    if (busy.has(harness)) throw new Error("A sign-in or sign-out is already running.");
    if (target !== undefined && (harness !== "claude" || !accounts || (target !== "new" && !isAccountSource(target)))) throw new Error("Unknown Claude account.");
    const expected = target && target !== "new" ? accounts?.read(target) : undefined;
    if (target && target !== "new" && (!expected || accountInUse?.(target))) throw new Error("Account unavailable or still in use. Close its terminal and wait for its current turn.");
    const source = target === "new" ? accounts!.create() : target;
    if (source) accounts!.signingIn.add(source);
    const flowId = randomUUID();
    const flow: Flow = { owner, view: { state: "pending" }, abort: new AbortController() };
    busy.add(harness);
    active.set(harness, flowId);
    flows.set(flowId, flow);
    const timer = setTimeout(() => stop(flow, "expired"), FLOW_MS);
    timer.unref();
    void (async () => {
      let saved = false;
      try {
        if (source && expected) await releaseAccount?.(source);
        if (flow.abort.signal.aborted) return;
        const configDir = source ? accounts!.configDir(source) : undefined;
        let success = await (harness === "codex" ? codexLogin(flow) : cliLogin(harness, flow, configDir));
        if (success && source && flow.view.state === "pending") {
          const status = await loginStatus(harness, configDir);
          if (status.state !== "signedIn" || !status.email || !status.organization || !status.accountId) throw new Error("Claude account identity unavailable.");
          if (expected && (expected.accountId !== status.accountId || expected.organization !== status.organization)) throw new Error("Claude account identity changed.");
          if (target === "new") {
            const primary = await loginStatus(harness);
            if ((primary.state === "signedIn" && primary.accountId === status.accountId) || accounts!.list().some(({ identity }) => identity.accountId === status.accountId)) {
              throw new Error("This Claude account is already added.");
            }
            if (flow.view.state !== "pending") return;
            const { accountId, email, organization, plan } = status;
            accounts!.save(source, { accountId, email, organization, plan });
          }
          saved = true;
        }
        if (source && !saved) success = false;
        if (success) await refresh(harness, source);
        if (flow.view.state === "pending") flow.view = { state: success ? "done" : "failed" };
      } catch {
        if (flow.view.state === "pending") flow.view = { state: "failed" };
      } finally {
        if (source && target === "new" && !saved) {
          try { accounts!.discard(source); } catch {}
        }
        if (source) accounts!.signingIn.delete(source);
        if (source && expected && !saved) await refresh(harness, source);
        clearTimeout(timer);
        flow.sendCode = undefined;
        busy.delete(harness);
        if (active.get(harness) === flowId) active.delete(harness);
        setTimeout(() => flows.delete(flowId), 60_000).unref();
      }
    })();
    return { flowId };
  });
  ops.register("harnessLoginPoll", ({ flowId }, ctx) => get(flowId, ownerOf(ctx)).view);
  ops.register("harnessLoginCode", ({ flowId, code }, ctx) => {
    const flow = get(flowId, ownerOf(ctx));
    if (flow.view.state !== "pending" || !flow.view.acceptsCode || !flow.sendCode) throw new Error("This sign-in isn't waiting for a code.");
    if (typeof code !== "string" || !/^[A-Za-z0-9_.~#+=/-]{1,2048}$/.test(code)) throw new Error("Paste the authorization code from the sign-in page.");
    flow.sendCode(code);
    flow.sendCode = undefined;
    flow.view = { state: "pending" };
    return null;
  });
  ops.register("harnessLoginCancel", ({ flowId }, ctx) => { stop(get(flowId, ownerOf(ctx)), "cancelled"); return null; });
  ops.register("harnessLogout", async ({ harness }) => {
    assertHarness(harness);
    if (busy.has(harness)) throw new Error("A sign-in or sign-out is already running.");
    busy.add(harness);
    try {
      await logout(harness);
      await refresh(harness);
      return await loginStatus(harness);
    } catch {
      throw new Error("Couldn't sign out of this harness.");
    } finally {
      busy.delete(harness);
    }
  });
  return () => { for (const flow of flows.values()) stop(flow, "cancelled"); };
}
