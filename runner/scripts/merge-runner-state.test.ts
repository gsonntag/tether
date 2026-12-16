// merge-runner-state.ts over fixture folders: an old desktop runner's ~/.tether/{config,data} and a
// joined runner's ~/.config/tether, built fresh in a temporary folder for each test. Nothing here
// looks at a real runner: the process and unit checks are the test's own.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { CredentialStore } from "../src/credentials";
import { CostLedger } from "../src/costs";
import { applyMerge, AZURE_NAMED_MAX, canonical, carry, chained, copyNew, createFile, findRunnerProcesses, main, MergeFailed, onSignal, overlapRefusals, parseArgs, planMerge, PROCESS_FIELDS, RECORD, removeBackupPath, restoreCommands, runnerChecks, verifyBackup, withTemp, writeAtomic, writeRefusal, type Deps, type Options, type RunnerProcess } from "./merge-runner-state";

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const DAY = 24 * 60 * 60_000;
const SECRET = "sk-ant-api03-SECRETSECRETSECRET";

let root: string;
let home: string;
let out: string[];
let procs: RunnerProcess[];
let units: Set<string>;
const deps = (): Deps => ({ processes: () => procs, unitActive: (u) => units.has(u), now: () => NOW, log: (l) => out.push(l) });
const said = () => out.join("\n");

const put = (path: string, data: unknown, mode = 0o600) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data, null, 2), { mode });
  chmodSync(path, mode);
};
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

/** Every entry under `dir` with its content hash (files), link target or "dir": to tell a folder is untouched. */
function tree(dir: string): Record<string, string> {
  const t: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = lstatSync(p);
      const rel = relative(dir, p);
      if (st.isSymbolicLink()) t[rel] = `link:${readlinkSync(p)}`;
      else if (st.isDirectory()) {
        t[rel] = `dir ${(st.mode & 0o777).toString(8)}`;
        walk(p);
      } else t[rel] = `${(st.mode & 0o777).toString(8)} ${createHash("sha256").update(readFileSync(p)).digest("hex")}`;
    }
  };
  walk(dir);
  return t;
}

const msg = (id: string, ts: number, text: string, shell?: object) => ({ msg: { id, role: "assistant", ts, parts: [{ type: "text", text }], ...(shell ? { shell } : {}) } });

/** The fixture: an old desktop runner (runner-devbox) in ~/.tether, the joined cloud runner in ~/.config/tether. */
function fixture() {
  const from = join(home, ".tether", "config");
  const fromData = join(home, ".tether", "data");
  const into = join(home, ".config", "tether");
  for (const d of [from, fromData, into]) mkdirSync(d, { recursive: true, mode: 0o700 });
  put(join(from, "endpoint.json"), { socket: join(home, ".tether", "run", "app.sock"), token: "desktop-token" });
  put(join(from, "runner.json"), {
    runnerId: "runner-devbox",
    name: "Dev box (Mac)",
    settings: { notify: false },
    fallbackPresets: [{ id: "p1", name: "old preset", steps: [] }],
    extraAccountNames: { "account:acc1": { accountId: "a".repeat(64), displayName: "work@example.com" } },
    sessions: {
      onlyOld: { title: "Old work", projectPath: "/home/me/p", pinned: NOW - DAY, archived: false, unread: "finished", worktree: { path: "/home/me/p-wt", branch: "wt", repo: "/home/me/p" }, source: "anthropic", sideOf: "parent1", forkedFrom: { sessionId: "x", messageId: "m" }, fallbackChain: { steps: [] }, at: NOW - DAY },
      wasRunning: { title: "Cut off", projectPath: "/home/me/p", running: true, liveSubagents: [{ title: "helper" }], restartWait: NOW - 1000, continues: 1, tui: { entries: 3 }, setup: "running", at: NOW },
      queued: { projectPath: "/home/me/q", queue: [{ id: "q1", text: "next please", queuedAt: NOW - 5000 }, { id: "q2", text: "at nine", queuedAt: NOW - 4000, at: NOW + DAY }], at: NOW },
      retrying: { projectPath: "/home/me/r", retry: { id: "r1", attempt: 2, maxAttempts: 5, nextAt: NOW + 60_000, deadline: NOW + DAY, error: "rate limited", phase: "waiting", text: "the message that hit the limit", attachments: [], fingerprint: "f", scope: "s" }, retryThrottled: true, at: NOW },
      both: { title: "Old title", pinned: 5, at: NOW },
    },
    requests: [{ request: { id: "req1", tool: "Bash" }, key: "k", chain: ["onlyOld"] }],
    closedRequests: [{ id: "c-old", outcome: "allow", at: NOW - 10 }, { id: "c-both", outcome: "deny", at: NOW - 20 }],
  });
  put(join(into, "runner.json"), {
    runnerId: "instance-20260403-0633",
    name: "dev",
    settings: { notify: true },
    sessions: { both: { title: "New title", at: NOW }, cloudOnly: { title: "Cloud's", at: NOW } },
    closedRequests: [{ id: "c-both", outcome: "deny", at: NOW - 20 }],
  });
  put(join(from, "notices.json"), { onlyOld: { at: NOW - 100, notices: [msg("n1", 1, "Claude Code stopped")] }, both: { at: NOW - 50, notices: [msg("n2", 2, "old"), msg("n3", 3, "shared")] } });
  put(join(into, "notices.json"), { both: { at: NOW - 40, notices: [msg("n3", 3, "shared"), msg("n4", 4, "new")] } });
  // Command cards: one settled (copied), one still marked running (left out: its process ended with the old runner).
  const cardFile = (id: string) => `${createHash("sha256").update(id).digest("hex").slice(0, 32)}.json`;
  put(join(from, "shell-cards", cardFile("onlyOld")), { sessionId: "onlyOld", at: NOW - 100, cards: [msg("card1", 5, "ls", { command: "ls", state: "done" }), msg("card2", 6, "sleep", { command: "sleep 99", state: "running", pgid: 4242 })] });
  put(join(from, "attachments", "onlyOld", "a.png"), "PNG-A", 0o400);
  put(join(from, "attachments", "both", "same.txt"), "old content");
  put(join(into, "attachments", "both", "same.txt"), "new content");
  put(join(fromData, "costs.json"), { version: 1, sessions: { onlyOld: { complete: true, reports: { r1: { usd: 1.5, estimated: false, complete: true } } }, both: { complete: true, reports: { rOld: { usd: 2, estimated: false, complete: true }, rSame: { usd: 9, estimated: false, complete: true } } } } });
  put(join(into, "costs.json"), { version: 1, sessions: { both: { complete: false, reasons: ["earlier-usage"], reports: { rNew: { usd: 3, estimated: false, complete: true }, rSame: { usd: 1, estimated: false, complete: true } } } } });
  put(join(from, "modules", "links", "links.json"), { links: { AAAA1111: { sessionId: "onlyOld", createdAt: NOW - DAY, expiresAt: NOW + DAY }, OLDOLD11: { sessionId: "onlyOld", createdAt: NOW - 9 * DAY, expiresAt: NOW - DAY }, CLASH111: { sessionId: "onlyOld", createdAt: NOW, expiresAt: NOW + DAY } } });
  put(join(into, "modules", "links", "links.json"), { links: { CLASH111: { sessionId: "cloudOnly", createdAt: NOW, expiresAt: NOW + DAY } } });
  put(join(from, "modules", "peers", "children.json"), { onlyOld: { parent: "both", at: NOW } });
  put(join(from, "modules", "push", "push.json"), { subscriptions: [] });
  put(join(from, "claude-windows.json"), {});
  // Credentials: an API key and a Claude account in the old runner; the joined runner has its own OpenAI key.
  put(join(fromData, "credentials.json"), { version: 3, anthropic: { key: SECRET, revision: "rev-a" }, openai: { key: "sk-old-openai-SECRET", revision: "rev-o" } });
  put(join(into, "credentials.json"), { version: 3, openai: { key: "sk-cloud-openai-0001", revision: "rev-c" } });
  mkdirSync(join(fromData, "claude-accounts", "acc1"), { recursive: true, mode: 0o700 });
  put(join(fromData, "claude-accounts", "acc1", ".credentials.json"), { claudeAiOauth: { accessToken: "oauth-SECRET" } });
  put(join(fromData, "claude-accounts", "acc1", ".tether-account.json"), { accountId: "a".repeat(64), email: "work@example.com", organization: "o" });
  symlinkSync(join(home, ".claude", "projects"), join(fromData, "claude-accounts", "acc1", "projects"));
  mkdirSync(join(fromData, "codex-keys", "src1"), { recursive: true, mode: 0o700 });
  put(join(fromData, "codex-keys", "src1", "auth.json"), { OPENAI_API_KEY: "sk-codex-SECRET" });
  return { from, fromData, into };
}

/**
 * The fixture without what the merge leaves out (a session in both that differs, a fallback preset,
 * an attachment, a cost report and a short link in conflict, an API key the joined runner has
 * otherwise): what --remove-old may then remove. The private Codex host stays (it counts only with --credentials).
 */
function noConflicts(f: ReturnType<typeof fixture>) {
  const cfg = read(join(f.from, "runner.json"));
  delete cfg.fallbackPresets;
  put(join(f.from, "runner.json"), { ...cfg, sessions: { ...cfg.sessions, both: read(join(f.into, "runner.json")).sessions.both } });
  put(join(f.from, "attachments", "both", "same.txt"), "new content");
  const costs = read(join(f.fromData, "costs.json"));
  costs.sessions.both.reports.rSame = read(join(f.into, "costs.json")).sessions.both.reports.rSame;
  put(join(f.fromData, "costs.json"), costs);
  const links = read(join(f.from, "modules", "links", "links.json"));
  delete links.links.CLASH111;
  put(join(f.from, "modules", "links", "links.json"), links);
  const creds = read(join(f.fromData, "credentials.json"));
  put(join(f.fromData, "credentials.json"), { ...creds, openai: read(join(f.into, "credentials.json")).openai });
  return f;
}

const opts = (f: ReturnType<typeof fixture>, more: Partial<Options> = {}): Options => ({ from: f.from, fromData: f.fromData, into: f.into, intoData: f.into, apply: false, credentials: false, removeOld: false, ...more });
const args = (f: ReturnType<typeof fixture>, ...more: string[]) => ["--from", f.from, "--from-data", f.fromData, "--into", f.into, ...more];
const backups = () => readdirSync(join(home, ".config")).filter((n) => n.startsWith("tether.bak-merge-"));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "merge-runner-state-"));
  home = join(root, "home");
  mkdirSync(home);
  out = [];
  procs = [];
  units = new Set();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("dry run (the default)", () => {
  test("prints every decision and changes nothing", () => {
    const f = fixture();
    const before = [tree(f.from), tree(f.fromData), tree(f.into)];
    expect(main(args(f), deps(), home)).toBe(0);
    const s = said();
    expect(s).toContain("(dry run: nothing is changed)");
    expect(s).toMatch(/copy {2}onlyOld "Old work": pinned; unread \(finished\); worktree \/home\/me\/p-wt; source anthropic/);
    expect(s).toMatch(/copy {2}wasRunning "Cut off": a turn was running there: not continued/);
    expect(s).toMatch(/copy {2}queued \(\/home\/me\/q\): 2 queued messages, held until you resume/);
    expect(s).toMatch(/copy {2}retrying .*its waiting retry is now a held queued message; 1 queued message, held/);
    expect(s).toMatch(/keep {2}both "New title": in both, the joined runner's kept; differs: pinned, title/);
    expect(s).toMatch(/drop {2}req1 \(session onlyOld, Bash\)/);
    expect(s).toContain("Closed requests: 1 copied.");
    expect(s).toMatch(/name: "Dev box \(Mac\)"/);
    expect(s).toMatch(/settings: \{"notify":false\}/);
    expect(s).toMatch(/Notices: 2 added in 2 sessions; command cards: 1 added; 1 still marked running in the old runner left out/);
    expect(s).toMatch(/Attachments: 1 file copied; in both with other content, the joined runner's kept: both\/same\.txt/);
    expect(s).toMatch(/API costs: 1 session copied, 1 merged; the same report with other numbers, the joined runner's kept: both\/rSame/);
    expect(s).toMatch(/Short links: 1 copied, 1 expired left out; codes the joined runner uses for another session, its own kept: CLASH111/);
    expect(s).toContain("Agent-started sessions (peers): 1 record copied.");
    expect(s).toMatch(/Not merged .*: claude-windows\.json, endpoint\.json, modules\/push, data\/codex-keys/);
    expect(s).toContain("Dry run: nothing was changed. Run again with --apply");
    expect([tree(f.from), tree(f.fromData), tree(f.into)]).toEqual(before);
    expect(backups()).toEqual([]);
  });

  test("keys and accounts are listed by name, never shown, never copied", () => {
    const f = fixture();
    expect(main(args(f), deps(), home)).toBe(0);
    const s = said();
    expect(s).toContain("Keys and accounts in the old runner (not copied: re-enter them in Settings, or run again with --credentials)");
    expect(s).toContain("API keys: anthropic, openai");
    expect(s).toContain("Claude accounts: acc1 (work@example.com)");
    expect(s).toContain("private Codex/OpenCode hosts (never copied): codex-keys/src1");
    expect(s).not.toContain("SECRET");
  });
});

describe("--apply", () => {
  test("backs up the joined runner's folder (verified), merges, leaves the old folders byte-identical", () => {
    const f = fixture();
    const oldTrees = [tree(f.from), tree(f.fromData)];
    const intoBefore = tree(f.into);
    expect(main(args(f, "--apply"), deps(), home)).toBe(0);
    expect([tree(f.from), tree(f.fromData)]).toEqual(oldTrees);

    // The backup: the joined runner's folder as it was, and it verifies.
    const [b] = backups();
    expect(b).toBe("tether.bak-merge-20261216-120000");
    const backup = join(home, ".config", b!);
    expect(verifyBackup(backup)).toEqual([]);
    const copy = tree(join(backup, "config"));
    expect(copy).toEqual(intoBefore);
    expect(lstatSync(backup).mode & 0o777).toBe(0o700);

    const cfg = read(join(f.into, "runner.json"));
    expect(cfg.runnerId).toBe("instance-20260403-0633");
    expect(cfg.name).toBe("dev");
    expect(cfg.settings).toEqual({ notify: true });
    expect(cfg.fallbackPresets).toBeUndefined();
    expect(cfg.sessions.cloudOnly).toEqual({ title: "Cloud's", at: NOW });
    expect(cfg.sessions.both).toEqual({ title: "New title", at: NOW });
    const old = read(join(f.from, "runner.json")).sessions;
    expect(cfg.sessions.onlyOld).toEqual(old.onlyOld);
    // A running turn of the old runner's is not continued by the joined one.
    expect(cfg.sessions.wasRunning).toEqual({ title: "Cut off", projectPath: "/home/me/p", setup: "failed", at: NOW });
    // Queued messages come held; a scheduled one too.
    expect(cfg.sessions.queued.queueHeldBy).toBe("restart");
    expect(cfg.sessions.queued.queue).toEqual([{ id: "q1", text: "next please", queuedAt: NOW - 5000 }, { id: "q2", text: "at nine", queuedAt: NOW - 4000, at: NOW + DAY, held: "restart" }]);
    // A waiting retry: no automatic retry, its text first in the held queue.
    expect(cfg.sessions.retrying.retry).toBeUndefined();
    expect(cfg.sessions.retrying.retryThrottled).toBeUndefined();
    expect(cfg.sessions.retrying.queue).toEqual([{ id: "merged-retry-r1", text: "the message that hit the limit", queuedAt: NOW }]);
    expect(cfg.sessions.retrying.queueHeldBy).toBe("restart");
    expect(cfg.requests).toBeUndefined();
    expect(cfg.closedRequests.map((c: any) => c.id)).toEqual(["c-both", "c-old"]);
    expect(lstatSync(join(f.into, "runner.json")).mode & 0o777).toBe(0o600);

    const notices = read(join(f.into, "notices.json"));
    expect(notices.onlyOld.notices.map((n: any) => n.msg.id)).toEqual(["n1"]);
    expect(notices.both.notices.map((n: any) => n.msg.id)).toEqual(["n2", "n3", "n4"]);
    const cards = readdirSync(join(f.into, "shell-cards"));
    expect(cards).toHaveLength(1);
    expect(read(join(f.into, "shell-cards", cards[0]!)).cards.map((c: any) => c.msg.id)).toEqual(["card1"]);

    expect(readFileSync(join(f.into, "attachments", "onlyOld", "a.png"), "utf8")).toBe("PNG-A");
    expect(lstatSync(join(f.into, "attachments", "onlyOld", "a.png")).mode & 0o777).toBe(0o400);
    expect(readFileSync(join(f.into, "attachments", "both", "same.txt"), "utf8")).toBe("new content");

    const costs = read(join(f.into, "costs.json"));
    expect(costs.sessions.onlyOld.reports.r1.usd).toBe(1.5);
    expect(Object.keys(costs.sessions.both.reports).sort()).toEqual(["rNew", "rOld", "rSame"]);
    expect(costs.sessions.both.reports.rSame.usd).toBe(1);
    expect(costs.sessions.both.complete).toBe(false);

    const links = read(join(f.into, "modules", "links", "links.json")).links;
    expect(Object.keys(links).sort()).toEqual(["AAAA1111", "CLASH111"]);
    expect(links.CLASH111.sessionId).toBe("cloudOnly");
    expect(read(join(f.into, "modules", "peers", "children.json"))).toEqual({ onlyOld: { parent: "both", at: NOW } });

    // Never merged: the desktop app's endpoint, push, keys and accounts (without --credentials).
    expect(existsSync(join(f.into, "endpoint.json"))).toBe(false);
    expect(existsSync(join(f.into, "modules", "push"))).toBe(false);
    expect(read(join(f.into, "credentials.json"))).toEqual({ version: 3, openai: { key: "sk-cloud-openai-0001", revision: "rev-c" } });
    expect(existsSync(join(f.into, "claude-accounts"))).toBe(false);
    expect(existsSync(join(f.into, "codex-keys"))).toBe(false);

    const rec = read(join(f.into, RECORD));
    expect(rec).toMatchObject({ at: NOW, from: f.from, fromData: f.fromData, backup, credentials: false });
    // What the old folders held when the merge read them (content hashes): --remove-old compares with it.
    expect(rec.sources["config/runner.json"]).toBe(`sha256:${createHash("sha256").update(readFileSync(join(f.from, "runner.json"))).digest("hex")}`);
    expect(rec.sources["data/claude-accounts/acc1/projects"]).toBe(`link:${join(home, ".claude", "projects")}`);
    expect(Object.keys(rec.sources).some((k) => k.includes("codex-keys") || k.includes("endpoint"))).toBe(false);
    expect(said()).not.toContain("SECRET");
    expect(said()).toContain(`backed up to ${backup}`);
    // How to undo it, with the real paths: only right after a merge that went wrong, one chain of commands.
    expect(said()).toContain(`Only if this merge went wrong, and before you use the joined runner, put the backup back, with the runner stopped. That reverts its folders to just before this merge: whatever the runner saved since (sessions' settings, queues, API costs, keys entered, refreshed Claude sign-ins) is lost.\n  mv ${f.into} ${f.into}.after-merge &&\n  cp -a ${backup}/config ${f.into}`);
    // No service is named unless the person names it: nothing to stop or start a runner by mistake.
    expect(said()).not.toContain("systemctl --user stop");
    expect(said()).not.toContain("systemctl --user start");
    expect(said()).not.toContain("later");
  });

  test("a second run finds nothing more to merge", () => {
    const f = fixture();
    expect(main(args(f, "--apply"), deps(), home)).toBe(0);
    const merged = tree(f.into);
    out = [];
    expect(main(args(f), deps(), home)).toBe(0);
    expect(said()).toContain("Nothing to merge.");
    expect(said()).toMatch(/keep {2}onlyOld "Old work": in both, the joined runner's kept$/m);
    expect(tree(f.into)).toEqual(merged);
  });

  test("--credentials copies the keys and accounts the joined runner lacks, and keeps its own", () => {
    const f = fixture();
    expect(main(args(f, "--apply", "--credentials"), deps(), home)).toBe(0);
    const creds = read(join(f.into, "credentials.json"));
    expect(creds.anthropic).toEqual({ key: SECRET, revision: "rev-a" });
    expect(creds.openai).toEqual({ key: "sk-cloud-openai-0001", revision: "rev-c" });
    expect(lstatSync(join(f.into, "credentials.json")).mode & 0o777).toBe(0o600);
    const acc = join(f.into, "claude-accounts", "acc1");
    expect(lstatSync(acc).mode & 0o777).toBe(0o700);
    expect(read(join(acc, ".credentials.json")).claudeAiOauth.accessToken).toBe("oauth-SECRET");
    expect(readlinkSync(join(acc, "projects"))).toBe(join(home, ".claude", "projects"));
    expect(read(join(f.into, "runner.json")).extraAccountNames).toEqual({ "account:acc1": { accountId: "a".repeat(64), displayName: "work@example.com" } });
    expect(existsSync(join(f.into, "codex-keys"))).toBe(false);
    expect(said()).toContain("API keys copied: anthropic; the joined runner's kept: openai");
    expect(said()).toContain("Claude account acc1 (work@example.com): copied");
    expect(said()).not.toContain("SECRET");
    expect(read(join(f.into, RECORD)).credentials).toBe(true);
  });

  test("a separate data folder is backed up too, and costs go there", () => {
    const f = fixture();
    const intoData = join(home, ".local", "share", "tether");
    mkdirSync(intoData, { recursive: true, mode: 0o700 });
    put(join(intoData, "costs.json"), { version: 1, sessions: {} });
    expect(main(args(f, "--into-data", intoData, "--apply"), deps(), home)).toBe(0);
    const backup = join(home, ".config", backups()[0]!);
    expect(readdirSync(backup).sort()).toEqual(["config", "data", "manifest.json"]);
    expect(read(join(backup, "data", "costs.json"))).toEqual({ version: 1, sessions: {} });
    expect(read(join(intoData, "costs.json")).sessions.onlyOld).toBeDefined();
    expect(existsSync(join(f.into, "costs.json"))).toBe(true); // the one in the config folder isn't the data folder's: untouched
    expect(read(join(f.into, "costs.json")).sessions.onlyOld).toBeUndefined();
  });

  test("sockets in the joined runner's folder are left out of the backup, and said so in its manifest", async () => {
    const f = fixture();
    const sock = join(f.into, "hooks.sock");
    const server = Bun.listen({ unix: sock, socket: { data() {} } });
    try {
      expect(main(args(f, "--apply"), deps(), home)).toBe(0);
      const backup = join(home, ".config", backups()[0]!);
      expect(read(join(backup, "manifest.json")).skipped).toEqual(["config/hooks.sock"]);
      expect(verifyBackup(backup)).toEqual([]);
    } finally {
      server.stop(true);
    }
  });
});

describe("refusals", () => {
  test("a runner using either folder: refused, nothing written", () => {
    const f = fixture();
    const before = tree(f.into);
    procs = [{ pid: 4321, command: "bun src/index.ts", configDir: f.into, dataDir: f.into }];
    expect(main(args(f, "--apply"), deps(), home)).toBe(1);
    expect(said()).toContain(`a runner is running (pid 4321, using ${f.into}): stop it first`);
    procs = [{ pid: 99, command: "bun …/runner/src/index.ts", configDir: f.from, dataDir: f.fromData }];
    expect(main(args(f), deps(), home)).toBe(1);
    expect(said()).toContain("pid 99");
    expect(tree(f.into)).toEqual(before);
    expect(backups()).toEqual([]);
  });

  test("a runner whose folders can't be told counts as using them; one using other folders doesn't", () => {
    const f = fixture();
    procs = [{ pid: 7, command: "bun runner/src/index.ts" }];
    expect(main(args(f), deps(), home)).toBe(1);
    expect(said()).toContain("a runner is running (pid 7): stop it first");
    out = [];
    procs = [{ pid: 8, command: "bun runner/src/index.ts", configDir: join(root, "elsewhere"), dataDir: join(root, "elsewhere") }];
    expect(main(args(f), deps(), home)).toBe(0);
  });

  test("either unit active: refused", () => {
    const f = fixture();
    for (const unit of ["tether-runner.service", "tether-desktop-runner.service"]) {
      units = new Set([unit]);
      out = [];
      expect(main(args(f, "--apply"), deps(), home)).toBe(1);
      expect(said()).toContain(`${unit} is running on`);
      expect(said()).toContain(": stop it first");
      expect(said()).not.toContain("systemctl");
    }
    expect(backups()).toEqual([]);
  });

  test("folders that aren't runners', or the same folder twice", () => {
    const f = fixture();
    expect(main(args(f, "--into", f.from), deps(), home)).toBe(1);
    expect(said()).toContain(`--into and --into-data ${f.from} is the same folder as --from ${f.from}`);
    out = [];
    const empty = join(root, "empty");
    mkdirSync(empty);
    expect(main(["--from", empty, "--into", f.into], deps(), home)).toBe(1);
    expect(said()).toContain("has no runner.json: it isn't a runner's config folder");
    out = [];
    expect(main(["--from", join(root, "nope"), "--into", f.into], deps(), home)).toBe(1);
    expect(said()).toContain("isn't a folder");
  });

  test("a backup that can't be made or doesn't verify stops it before anything is written", () => {
    const f = fixture();
    const before = tree(f.into);
    const taken = join(root, "taken");
    mkdirSync(taken);
    expect(main(args(f, "--apply", "--backup-dir", taken), deps(), home)).toBe(1);
    expect(said()).toContain(`Failed: the backup folder ${taken} exists already`);
    expect(tree(f.into)).toEqual(before);
    // verifyBackup catches a changed, missing or unreadable file.
    expect(main(args(f, "--apply"), deps(), home)).toBe(0);
    const backup = join(home, ".config", backups()[0]!);
    writeFileSync(join(backup, "config", "notices.json"), "{}");
    rmSync(join(backup, "config", "runner.json"));
    expect(verifyBackup(backup)).toEqual(expect.arrayContaining(["config/notices.json differs", expect.stringMatching(/^config\/runner\.json can't be read/)]));
    expect(verifyBackup(join(root, "no-backup"))[0]).toMatch(/no readable manifest\.json/);
  });
});

describe("protected folders that overlap (real paths, links resolved)", () => {
  /** Nothing anywhere under the fixture changed, and no backup was made. */
  const untouched = (f: ReturnType<typeof fixture>, run: () => void) => {
    const before = tree(root);
    run();
    expect(tree(root)).toEqual(before);
    expect(backups()).toEqual([]);
  };

  test("--into or --into-data inside a source folder, or holding one: refused, dry run or --apply", () => {
    const f = fixture();
    const nested = join(f.from, "inner");
    put(join(nested, "runner.json"), { runnerId: "x", sessions: {} });
    untouched(f, () => {
      for (const more of [[], ["--apply"]]) {
        out = [];
        expect(main(args(f, "--into", nested, ...more), deps(), home)).toBe(1);
        expect(said()).toContain(`--into and --into-data ${nested} is inside --from ${f.from}`);
      }
      out = [];
      expect(main(args(f, "--into-data", join(f.fromData, "d"), "--apply"), deps(), home)).toBe(1);
      expect(said()).toContain(`--into-data ${join(f.fromData, "d")} is inside --from-data ${f.fromData}`);
      out = [];
      expect(main(args(f, "--into-data", f.fromData, "--apply"), deps(), home)).toBe(1);
      expect(said()).toContain(`--into-data ${f.fromData} is the same folder as --from-data ${f.fromData}`);
      out = [];
      // The other way round: a target holding the source.
      expect(main(args(f, "--into-data", join(home, ".tether"), "--apply"), deps(), home)).toBe(1);
      expect(said()).toContain(`--from ${f.from} is inside --into-data ${join(home, ".tether")}`);
    });
  });

  test("--backup-dir inside a source or a target, or holding one: refused before anything is written", () => {
    const f = fixture();
    untouched(f, () => {
      for (const [dir, says] of [
        [join(f.from, "bak"), `--backup-dir ${join(f.from, "bak")} is inside --from ${f.from}`],
        [join(f.fromData, "bak"), `--backup-dir ${join(f.fromData, "bak")} is inside --from-data ${f.fromData}`],
        [join(f.into, "bak"), `--backup-dir ${join(f.into, "bak")} is inside --into and --into-data ${f.into}`],
        [join(f.into, "attachments", "x"), `is inside --into and --into-data ${f.into}`],
        // A backup holding the target would copy into itself.
        [join(home, ".config"), `--into and --into-data ${f.into} is inside --backup-dir ${join(home, ".config")}`],
      ] as const) {
        out = [];
        expect(main(args(f, "--apply", "--backup-dir", dir), deps(), home)).toBe(1);
        expect(said()).toContain(says);
      }
    });
  });

  test("aliased through a link: the same folder under another name is refused too", () => {
    const f = fixture();
    const alias = join(root, "alias-of-old");
    symlinkSync(f.from, alias);
    const dataAlias = join(root, "alias-of-old-data");
    symlinkSync(f.fromData, dataAlias);
    const intoAlias = join(root, "alias-of-new");
    symlinkSync(f.into, intoAlias);
    untouched(f, () => {
      expect(main(args(f, "--into", alias, "--apply"), deps(), home)).toBe(1);
      expect(said()).toContain(`--into and --into-data ${alias} (really ${f.from}) is the same folder as --from ${f.from}`);
      out = [];
      expect(main(args(f, "--into-data", join(dataAlias, "sub"), "--apply"), deps(), home)).toBe(1);
      expect(said()).toContain(`--into-data ${join(dataAlias, "sub")} (really ${join(f.fromData, "sub")}) is inside --from-data ${f.fromData}`);
      out = [];
      // A backup folder that doesn't exist yet, under a link into the source or the target.
      expect(main(args(f, "--apply", "--backup-dir", join(alias, "bak")), deps(), home)).toBe(1);
      expect(said()).toContain(`--backup-dir ${join(alias, "bak")} (really ${join(f.from, "bak")}) is inside --from ${f.from}`);
      out = [];
      expect(main(args(f, "--apply", "--backup-dir", join(intoAlias, "later", "bak")), deps(), home)).toBe(1);
      expect(said()).toContain(`(really ${join(f.into, "later", "bak")}) is inside --into and --into-data ${f.into}`);
    });
  });

  test("--remove-old: its backup, the merge's backup and the joined runner's folders stay out of what is removed", () => {
    const f = fixture();
    expect(main(args(f, "--apply"), deps(), home)).toBe(0);
    const before = [tree(f.from), tree(f.fromData)];
    out = [];
    // Its own backup inside what it removes (it would copy into itself, then be removed).
    expect(main(args(f, "--remove-old", "--apply", "--backup-dir", join(f.fromData, "bak")), deps(), home)).toBe(1);
    expect(said()).toContain(`--backup-dir ${join(f.fromData, "bak")} is inside --from-data ${f.fromData}`);
    out = [];
    // …or under a link to it, or inside the joined runner's folder.
    const alias = join(root, "alias-of-old");
    symlinkSync(f.from, alias);
    expect(main(args(f, "--remove-old", "--apply", "--backup-dir", join(alias, "bak")), deps(), home)).toBe(1);
    expect(said()).toContain(`(really ${join(f.from, "bak")}) is inside --from ${f.from}`);
    out = [];
    expect(main(args(f, "--remove-old", "--apply", "--backup-dir", join(f.into, "bak")), deps(), home)).toBe(1);
    expect(said()).toContain(`--backup-dir ${join(f.into, "bak")} is inside --into and --into-data ${f.into}`);
    out = [];
    // The joined runner's data folder reached through a link to the old one.
    const intoAlias = join(root, "alias-data");
    symlinkSync(f.fromData, intoAlias);
    expect(main([...args(f, "--remove-old", "--apply"), "--into-data", intoAlias], deps(), home)).toBe(1);
    expect(said()).toContain(`--into-data ${intoAlias} (really ${f.fromData}) is the same folder as --from-data ${f.fromData}`);
    out = [];
    // The merge's backup moved inside the old data folder (and the record pointing there): it would be removed.
    const rec = read(join(f.into, RECORD));
    const moved = join(f.fromData, "fake-harness", "bak");
    cpSync(rec.backup, moved, { recursive: true, verbatimSymlinks: true });
    put(join(f.into, RECORD), { ...rec, backup: moved });
    expect(verifyBackup(moved)).toEqual([]);
    expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(1);
    expect(said()).toContain(`the merge's backup ${moved} is inside --from-data ${f.fromData}`);
    rmSync(join(f.fromData, "fake-harness"), { recursive: true });
    expect([tree(f.from), tree(f.fromData)]).toEqual(before);
    expect(existsSync(`${f.from}.bak-old-20261216-120000`)).toBe(false);
  });

  test("overlapRefusals and canonical, directly", () => {
    const a = join(root, "a");
    mkdirSync(join(a, "b"), { recursive: true });
    symlinkSync(join(a, "b"), join(root, "link"));
    expect(canonical(join(root, "link", "not", "yet"))).toBe(join(canonical(a), "b", "not", "yet"));
    expect(canonical(`${a}/b/../b/`)).toBe(join(canonical(a), "b"));
    // Sources (or targets) may share a folder; a source and a target, or two backups, may not.
    expect(overlapRefusals([{ flag: "--from", path: a, role: "source" }, { flag: "--from-data", path: a, role: "source" }])).toEqual([]);
    expect(overlapRefusals([{ flag: "--into", path: a, role: "target" }, { flag: "--into-data", path: join(a, "b"), role: "target" }])).toEqual([]);
    expect(overlapRefusals([{ flag: "--from", path: join(root, "x"), role: "source" }, { flag: "--into", path: join(root, "xy"), role: "target" }])).toEqual([]);
    expect(overlapRefusals([{ flag: "x", path: join(root, "link"), role: "backup" }, { flag: "y", path: join(a, "b", "c"), role: "backup" }])).toHaveLength(1);
  });
});

describe("writes through links or into folders that aren't real", () => {
  test("a folder under --into that is a link elsewhere: refused, the folder it points to untouched", () => {
    const f = fixture();
    const outside = join(root, "outside-modules");
    cpSync(join(f.into, "modules"), outside, { recursive: true });
    rmSync(join(f.into, "modules"), { recursive: true });
    symlinkSync(outside, join(f.into, "modules"));
    const before = [tree(outside), tree(f.into)];
    for (const more of [[], ["--apply"]]) {
      out = [];
      expect(main(args(f, ...more), deps(), home)).toBe(1);
      expect(said()).toContain(`${join(f.into, "modules")} is a link (to ${outside}): the merge doesn't write through links, so ${join(f.into, "modules", "links", "links.json")} is refused`);
    }
    expect([tree(outside), tree(f.into)]).toEqual(before);
    expect(backups()).toEqual([]);
  });

  test("a link where a file goes, a dangling link where a copy goes, a file where a folder goes: each refused and named", () => {
    const f = fixture();
    const outside = join(root, "outside.json");
    put(outside, { mine: true });
    rmSync(join(f.into, "notices.json"));
    symlinkSync(outside, join(f.into, "notices.json"));
    mkdirSync(join(f.into, "attachments", "onlyOld"), { recursive: true });
    symlinkSync(join(root, "nowhere.png"), join(f.into, "attachments", "onlyOld", "a.png"));
    put(join(f.into, "shell-cards"), "a file, not a folder");
    expect(main(args(f, "--apply"), deps(), home)).toBe(1);
    const s = said();
    expect(s).toContain(`${join(f.into, "notices.json")} is a link (to ${outside})`);
    expect(s).toContain(`${join(f.into, "attachments", "onlyOld", "a.png")} is a link (to ${join(root, "nowhere.png")})`);
    expect(s).toMatch(new RegExp(`${join(f.into, "shell-cards").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} isn't a folder, so .*shell-cards/.*\\.json is refused`));
    expect(existsSync(join(root, "nowhere.png"))).toBe(false);
    expect(read(outside)).toEqual({ mine: true });
    expect(backups()).toEqual([]);
  });

  test("--credentials: a Claude accounts folder in --into-data that is a link elsewhere is refused", () => {
    const f = fixture();
    const outside = join(root, "outside-accounts");
    mkdirSync(outside);
    symlinkSync(outside, join(f.into, "claude-accounts"));
    expect(main(args(f, "--apply", "--credentials"), deps(), home)).toBe(1);
    expect(said()).toContain(`${join(f.into, "claude-accounts")} is a link (to ${outside})`);
    expect(readdirSync(outside)).toEqual([]);
  });

  test("checked again when applying: a link made after the plan stops it before the backup", () => {
    const f = fixture();
    const o = opts(f, { apply: true });
    const plan = planMerge(o, deps());
    expect(plan.refusals).toEqual([]);
    const outside = join(root, "outside-modules");
    cpSync(join(f.into, "modules"), outside, { recursive: true });
    rmSync(join(f.into, "modules"), { recursive: true });
    symlinkSync(outside, join(f.into, "modules"));
    const before = tree(outside);
    expect(() => applyMerge(o, plan, deps())).toThrow(/modules is a link/);
    expect(tree(outside)).toEqual(before);
    expect(backups()).toEqual([]);
  });

  test("--into itself reached through a link is fine: its real folder is backed up by content and merged", () => {
    const f = fixture();
    const realInto = join(root, "real-into");
    cpSync(f.into, realInto, { recursive: true });
    rmSync(f.into, { recursive: true });
    symlinkSync(realInto, f.into);
    expect(main(args(f, "--apply"), deps(), home)).toBe(0);
    const backup = join(home, ".config", backups()[0]!);
    expect(verifyBackup(backup)).toEqual([]);
    expect(lstatSync(join(backup, "config")).isDirectory()).toBe(true);
    expect(read(join(backup, "config", "runner.json")).runnerId).toBe("instance-20260403-0633");
    expect(Object.keys(read(join(realInto, "runner.json")).sessions)).toContain("onlyOld");
    expect(lstatSync(f.into).isSymbolicLink()).toBe(true);
  });

  test("writeRefusal, directly", () => {
    const r = join(root, "r");
    mkdirSync(join(r, "a"), { recursive: true });
    put(join(r, "a", "f.json"), "{}");
    expect(writeRefusal(r, join(r, "a", "f.json"))).toBeUndefined();
    expect(writeRefusal(r, join(r, "new", "deeper", "f.json"))).toBeUndefined();
    expect(writeRefusal(r, join(r, "a", "f.json"), true)).toContain("exists already");
    expect(writeRefusal(r, join(r, "a"))).toContain("isn't a plain file");
    expect(writeRefusal(r, join(root, "elsewhere.json"))).toContain(`isn't inside ${r}`);
    expect(writeRefusal(join(root, "not-yet"), join(root, "not-yet", "x.json"))).toBeUndefined();
  });
});

describe("--remove-old", () => {
  const merged = (more: string[] = []) => {
    const f = noConflicts(fixture());
    expect(main(args(f, "--apply", ...more), deps(), home)).toBe(0);
    out = [];
    return f;
  };

  test("refused before the merge ran", () => {
    const f = fixture();
    expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(1);
    expect(said()).toContain(`no ${RECORD} in ${f.into}: run the merge with --apply first`);
    expect(existsSync(join(f.from, "runner.json"))).toBe(true);
  });

  test("dry run: lists what goes and what stays; nothing removed", () => {
    const f = merged();
    const before = [tree(f.from), tree(f.fromData)];
    expect(main(args(f, "--remove-old"), deps(), home)).toBe(0);
    const s = said();
    expect(s).toContain(`remove  ${join(f.from, "runner.json")}`);
    expect(s).toContain(`remove  ${join(f.fromData, "costs.json")}`);
    expect(s).toContain(`keep    ${join(f.fromData, "credentials.json")} (stored keys or Claude accounts`);
    expect(s).toContain(`keep    ${join(f.fromData, "claude-accounts")}`);
    expect(s).toContain(`keep    ${join(f.fromData, "codex-keys")}`);
    expect(s).toContain("Dry run: nothing was removed.");
    expect([tree(f.from), tree(f.fromData)]).toEqual(before);
  });

  test("--remove-old: only a runner file's own leftover temp counts as the runner's; any other *.tmp stops it", () => {
    const f = merged();
    writeFileSync(join(f.from, "runner.json.4242.tmp"), "{}");
    writeFileSync(join(f.from, "notes.tmp"), "mine");
    expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(1);
    expect(said()).toContain(`${join(f.from, "notes.tmp")} isn't the runner's`);
    expect(said()).not.toContain(`${join(f.from, "runner.json.4242.tmp")} isn't the runner's`);
    expect(read(join(f.from, "runner.json"))).toBeDefined();
    expect(existsSync(join(f.from, "notes.tmp"))).toBe(true);
  });

  test("--apply: a verified backup of both folders first; the runner's files go, keys and accounts stay", () => {
    const f = merged();
    const before = [tree(f.from), tree(f.fromData)];
    expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(0);
    const backup = `${f.from}.bak-old-20261216-120000`;
    expect(verifyBackup(backup)).toEqual([]);
    expect([tree(join(backup, "config")), tree(join(backup, "data"))]).toEqual(before);
    expect(existsSync(f.from)).toBe(false);
    expect(readdirSync(f.fromData).sort()).toEqual(["claude-accounts", "codex-keys", "credentials.json"]);
    expect(read(join(f.fromData, "credentials.json")).anthropic.key).toBe(SECRET);
    // ~/.tether itself and anything else in it are not this tool's.
    expect(existsSync(join(home, ".tether"))).toBe(true);
  });

  test("--credentials too: everything goes, and the empty folders", () => {
    const f = merged(["--credentials"]);
    mkdirSync(join(home, ".tether", "runtime"), { recursive: true });
    // The private Codex host was never merged: it stops --credentials until it's moved out.
    expect(main(args(f, "--remove-old", "--apply", "--credentials"), deps(), home)).toBe(1);
    expect(said()).toContain(`${join(f.fromData, "codex-keys", "src1")} wasn't merged (a private Codex/OpenCode host`);
    rmSync(join(f.fromData, "codex-keys"), { recursive: true });
    out = [];
    expect(main(args(f, "--remove-old", "--apply", "--credentials"), deps(), home)).toBe(0);
    expect(existsSync(f.from)).toBe(false);
    expect(existsSync(f.fromData)).toBe(false);
    // Its backup is beside the old config folder.
    expect(readdirSync(join(home, ".tether")).sort()).toEqual(["config.bak-old-20261216-120000", "runtime"]);
  });

  test("refused when the folders hold anything that isn't the runner's, or a link", () => {
    const f = merged();
    put(join(f.from, "my-notes.txt"), "mine");
    expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(1);
    expect(said()).toContain(`${join(f.from, "my-notes.txt")} isn't the runner's`);
    rmSync(join(f.from, "my-notes.txt"));
    out = [];
    symlinkSync(join(root, "elsewhere"), join(f.fromData, "fake-harness"));
    expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(1);
    expect(said()).toContain(`${join(f.fromData, "fake-harness")} is a link`);
    expect(existsSync(join(f.from, "runner.json"))).toBe(true);
  });

  test("refused when the merge's backup no longer verifies, or the merge was from elsewhere", () => {
    const f = merged();
    const backup = read(join(f.into, RECORD)).backup;
    writeFileSync(join(backup, "config", "runner.json"), "{}");
    expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(1);
    expect(said()).toMatch(/the merge's backup .* doesn't verify: config\/runner\.json differs/);
    out = [];
    const other = join(root, "other");
    mkdirSync(other);
    put(join(other, "runner.json"), { runnerId: "runner-x" });
    expect(main(["--from", other, "--from-data", other, "--into", f.into, "--remove-old"], deps(), home)).toBe(1);
    expect(said()).toContain("the merge in");
    expect(existsSync(join(f.from, "runner.json"))).toBe(true);
  });

  test("refused for the joined runner's own folder, or while a runner runs", () => {
    const f = merged();
    expect(main(["--from", f.into, "--from-data", f.into, "--into", f.into, "--remove-old"], deps(), home)).toBe(1);
    expect(said()).toContain(`--into and --into-data ${f.into} is the same folder as --from and --from-data ${f.into}`);
    out = [];
    units = new Set(["tether-desktop-runner.service"]);
    expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(1);
    expect(said()).toContain(`tether-desktop-runner.service is running on ${f.from} and ${f.fromData}: stop it first`);
    expect(said()).not.toContain("systemctl");
    expect(existsSync(join(f.from, "runner.json"))).toBe(true);
  });
});

describe("pieces", () => {
  test("parseArgs: this layout by default, ~ expanded, unknown options and both modes refused", () => {
    expect(parseArgs([], "/home/me")).toEqual({ from: "/home/me/.tether/config", fromData: "/home/me/.tether/data", into: "/home/me/.config/tether", intoData: "/home/me/.config/tether", apply: false, credentials: false, removeOld: false, home: "/home/me" });
    expect(parseArgs(["--into", "~/x", "--into-data", "~/y", "--apply"], "/home/me")).toMatchObject({ into: "/home/me/x", intoData: "/home/me/y", apply: true });
    expect(parseArgs(["--force"], "/home/me")).toEqual({ error: expect.stringContaining("unknown option --force") });
    expect(parseArgs(["--apply", "--dry-run"], "/home/me")).toEqual({ error: "--dry-run and --apply: pick one" });
    expect(parseArgs(["--from"], "/home/me")).toEqual({ error: expect.stringContaining("--from needs a folder") });
  });

  test("carry leaves a quiet session as it was", () => {
    const p = { title: "t", archived: true, pinned: 3, at: 1 };
    expect(carry(p, NOW)).toEqual({ prefs: p, notes: ["archived", "pinned"] });
  });

  test("planMerge reads only", () => {
    const f = fixture();
    const before = tree(root);
    const plan = planMerge(opts(f), deps());
    expect(plan.refusals).toEqual([]);
    expect(plan.writes.length).toBeGreaterThan(5);
    expect(tree(root)).toEqual(before);
  });
});

describe("every merged file loads in the runner (review round 2)", () => {
  /** `n` named Azure keys, ids and names by `tag`. */
  const azureKeys = (tag: "a" | "b", n: number) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`${tag.repeat(8)}-0000-4000-8000-${String(i).padStart(12, "0")}`, { name: `${tag === "a" ? "Cloud" : "Old"} ${i}`, key: `azure-${tag}-key-${i}-0123456789abcdef`, revision: `rev-${tag}${i}` }]));

  test("Azure keys past what the runner reads are left out and listed; the merged file loads; --remove-old --credentials refuses", () => {
    const f = noConflicts(fixture());
    put(join(f.fromData, "credentials.json"), { version: 3, anthropic: { key: SECRET, revision: "rev-a" }, azureKeys: azureKeys("b", 10) });
    put(join(f.into, "credentials.json"), { version: 3, openai: { key: "sk-cloud-openai-0001", revision: "rev-c" }, azureKeys: azureKeys("a", 10) });
    expect(main(args(f, "--apply", "--credentials"), deps(), home)).toBe(0);
    // The runner's own reader: without the cap, 20 named keys make it refuse the whole file (and the runner stop at start).
    const file = join(f.into, "credentials.json");
    expect(() => new CredentialStore(file)).not.toThrow();
    const keys = new CredentialStore(file).status().azure.keys;
    expect((keys ?? []).filter((k) => k.id !== "default")).toHaveLength(AZURE_NAMED_MAX);
    expect(new CredentialStore(file).status().anthropic.set).toBe(true);
    expect(said()).toContain(`Not copied, the joined runner holds at most ${AZURE_NAMED_MAX} named Azure keys: azure key "Old 9"`);
    expect(said()).not.toContain("azure-b-key");
    const rec = read(join(f.into, RECORD));
    expect(rec.leftOut).toEqual([
      { path: join(f.fromData, "codex-keys", "src1"), why: expect.stringContaining("a private Codex/OpenCode host") },
      { path: join(f.fromData, "credentials.json"), why: expect.stringContaining('Azure keys not copied (the joined runner is full): azure key "Old 9"') },
    ]);
    out = [];
    expect(main(args(f, "--remove-old", "--credentials"), deps(), home)).toBe(1);
    expect(said()).toContain(`${join(f.fromData, "credentials.json")} wasn't merged (Azure keys not copied`);
    // Without --credentials the keys stay where they are, so that doesn't stop it.
    out = [];
    expect(main(args(f, "--remove-old"), deps(), home)).toBe(0);
  });

  test("an old costs.json the runner can't read isn't merged (the joined runner's stays readable), and is listed", () => {
    const f = fixture();
    put(join(f.fromData, "costs.json"), { version: 1, sessions: { onlyOld: { complete: true, reports: { r1: { usd: -1, estimated: false, complete: true } } } } });
    const intoCosts = readFileSync(join(f.into, "costs.json"), "utf8");
    expect(main(args(f, "--apply"), deps(), home)).toBe(0);
    expect(said()).toContain(`API costs: not merged (the runner can't read the old runner's ${join(f.fromData, "costs.json")}).`);
    expect(readFileSync(join(f.into, "costs.json"), "utf8")).toBe(intoCosts);
    expect(new CostLedger(join(f.into, "costs.json")).unreadableFile).toBe(false);
    out = [];
    expect(main(args(f, "--remove-old"), deps(), home)).toBe(1);
    expect(said()).toContain(`${join(f.fromData, "costs.json")} wasn't merged (API costs not merged`);
  });

  test("a joined runner's own costs.json the runner can't read: left as it is, nothing merged into it", () => {
    const f = fixture();
    put(join(f.into, "costs.json"), { version: 1, sessions: { x: { complete: "yes", reports: {} } } });
    const before = readFileSync(join(f.into, "costs.json"), "utf8");
    expect(main(args(f, "--apply"), deps(), home)).toBe(0);
    expect(said()).toContain("the runner can't read the joined runner's own");
    expect(readFileSync(join(f.into, "costs.json"), "utf8")).toBe(before);
  });

  test("runnerChecks refuses each file the runner wouldn't load, and passes the fixture's merge", () => {
    const f = fixture();
    const o = opts(f);
    expect(runnerChecks(o, planMerge(o, deps()).writes, NOW)).toEqual([]);
    const file = (path: string, content: unknown) => ({ kind: "file" as const, path, content: typeof content === "string" ? content : JSON.stringify(content) });
    const bad = runnerChecks(
      o,
      [
        file(join(f.into, "credentials.json"), { version: 3, azureKeys: azureKeys("a", AZURE_NAMED_MAX + 1) }),
        file(join(f.into, "costs.json"), { version: 1, sessions: { s: { complete: true, reports: { r: { usd: "1" } } } } }),
        file(join(f.into, "runner.json"), { runnerId: "x", sessions: { s: null } }),
        file(join(f.into, "notices.json"), "{not json"),
        file(join(f.into, "modules", "links", "links.json"), { links: { "no good": { sessionId: "s", createdAt: NOW, expiresAt: NOW + DAY } } }),
      ],
      NOW,
    );
    expect(bad).toEqual([
      expect.stringMatching(/^the merged .*runner\.json wouldn't load in the runner/),
      expect.stringMatching(/^the merged .*credentials\.json wouldn't load in the runner \(Can't read the runner's private credentials file/),
      expect.stringMatching(/^the merged .*costs\.json wouldn't load in the runner \(the runner can't read it/),
      expect.stringMatching(/^the merged .*notices\.json wouldn't load in the runner/),
      expect.stringMatching(/^the merged .*links\.json wouldn't load in the runner \(short links not read back: no good\)/),
    ]);
    // Nothing of it stays in the temporary folder.
    expect(readdirSync(tmpdir()).filter((n) => n.startsWith("tether-merge-check-"))).toEqual([]);
  });

  test("a refused check stops --apply before the backup", () => {
    const f = fixture();
    // The joined runner's own file is fine for a merge, but a session that is null breaks the runner's prefs reader.
    const cfg = read(join(f.into, "runner.json"));
    put(join(f.into, "runner.json"), { ...cfg, sessions: { ...cfg.sessions, broken: null } });
    const before = tree(f.into);
    expect(main(args(f, "--apply"), deps(), home)).toBe(1);
    expect(said()).toMatch(/Refused; nothing was changed:\n {2}- the merged .*runner\.json wouldn't load in the runner/);
    expect(tree(f.into)).toEqual(before);
    expect(backups()).toEqual([]);
  });

  test("credentials files that aren't version 3 aren't merged: listed, the joined runner's file untouched", () => {
    const f = fixture();
    put(join(f.fromData, "credentials.json"), { version: 2, anthropic: { key: SECRET, revision: "rev-a" } });
    const before = readFileSync(join(f.into, "credentials.json"), "utf8");
    expect(main(args(f, "--apply", "--credentials"), deps(), home)).toBe(0);
    expect(said()).toContain("API keys: none copied (the old runner's credentials.json: its version is 2 (this tool copies only version 3)). Not copied: anthropic");
    expect(readFileSync(join(f.into, "credentials.json"), "utf8")).toBe(before);
    expect(said()).not.toContain("SECRET");
  });
});

describe("process-only fields, apply-time checks, failures (review round 2)", () => {
  test("carry drops a fallback's resume timer, a pending source switch and a thread being made", () => {
    const p = { title: "t", fallbackResumeAt: NOW + 60_000, fallbackProgress: { step: 1 }, nextBilling: { source: "anthropic" }, sourceSwitchFailed: true, carrying: true, at: 1 };
    const { prefs } = carry(p, NOW);
    for (const k of ["fallbackResumeAt", "nextBilling", "sourceSwitchFailed", "carrying"]) expect(prefs).not.toHaveProperty(k);
    expect(PROCESS_FIELDS).toEqual(expect.arrayContaining(["fallbackResumeAt", "nextBilling", "sourceSwitchFailed", "carrying"]));
    expect(prefs).toEqual({ title: "t", fallbackProgress: { step: 1 }, at: 1 });
  });

  test("a runner started while the backup was made stops it before the first write; the backup and how to restore it are said", () => {
    const f = fixture();
    const before = tree(f.into);
    const plan = planMerge(opts(f, { apply: true }), deps());
    let calls = 0;
    const late: Deps = { ...deps(), processes: () => (calls++ ? [{ pid: 555, command: "bun runner/src/index.ts", configDir: f.into, dataDir: f.into }] : []) };
    let err: unknown;
    try {
      applyMerge(opts(f, { apply: true }), plan, late);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MergeFailed);
    expect((err as MergeFailed).message).toContain("a runner is running (pid 555");
    expect(calls).toBe(2);
    expect(tree(f.into)).toEqual(before);
    expect(verifyBackup((err as MergeFailed).backup)).toEqual([]);
  });

  test("a copy that fails partway leaves nothing half-copied; it says where the backup is and how to put it back, and that works", () => {
    if (process.getuid?.() === 0) return; // root reads a file of mode 000
    const f = fixture();
    const before = tree(f.into);
    const unreadable = join(f.fromData, "claude-accounts", "acc1", ".tether-account.json");
    // Unreadable once the backup is made (the plan reads every file of the account, for its hash).
    const late: Deps = { ...deps(), log: (l) => (out.push(l), l.startsWith("Backup of the joined runner's folders") && chmodSync(unreadable, 0o000)) };
    try {
      expect(main(args(f, "--apply", "--credentials"), late, home)).toBe(1);
    } finally {
      chmodSync(unreadable, 0o600);
    }
    const s = said();
    expect(s).toMatch(/^Failed: .*EACCES/m);
    const backup = join(home, ".config", backups()[0]!);
    expect(s).toContain(`The backup ${backup} has the folders as they were before this run (verified).`);
    expect(s).toContain(`To put it back:\n  mv ${f.into} ${f.into}.after-merge &&\n  cp -a ${backup}/config ${f.into}`);
    // No half account under its real name, no temporary copy, no record.
    expect(existsSync(join(f.into, "claude-accounts", "acc1"))).toBe(false);
    expect(readdirSync(join(f.into, "claude-accounts"))).toEqual([]);
    expect(existsSync(join(f.into, RECORD))).toBe(false);
    // A run again copies the account (it isn't taken for the joined runner's own).
    out = [];
    expect(main(args(f, "--credentials"), deps(), home)).toBe(0);
    expect(said()).toContain("Claude account acc1 (work@example.com): copied");
    // The printed commands (but systemctl) put the folder back as it was.
    const cmds = s.split("To put it back:\n")[1]!.split("\n").map((l) => l.trim().replace(/ &&$/, "")).filter((l) => l && !l.startsWith("systemctl"));
    const r = Bun.spawnSync(["sh", "-ec", cmds.join(" &&\n")]);
    expect(r.exitCode).toBe(0);
    expect(tree(f.into)).toEqual(before);
  });

  test("a runner's relative TETHER_CONFIG_DIR and TETHER_DATA_DIR are its own working folder's", async () => {
    const dir = join(root, "proc");
    put(join(dir, "runner", "src", "index.ts"), "setInterval(() => {}, 1000);\n");
    const child = Bun.spawn([process.execPath, "runner/src/index.ts"], { cwd: dir, env: { ...process.env, TETHER_CONFIG_DIR: "cfg", TETHER_DATA_DIR: "../data" }, stdout: "ignore", stderr: "ignore" });
    try {
      let found: RunnerProcess | undefined;
      for (let i = 0; i < 50 && !found; i++) {
        found = findRunnerProcesses().find((p) => p.pid === child.pid);
        if (!found) await Bun.sleep(50);
      }
      expect(found).toMatchObject({ pid: child.pid, configDir: join(canonical(dir), "cfg"), dataDir: join(canonical(root), "data") });
    } finally {
      child.kill();
      await child.exited;
    }
  });

  test("not enough room for the backup: refused before anything; the dry run says how big it is", () => {
    const f = fixture();
    expect(main(args(f), deps(), home)).toBe(0);
    expect(said()).toMatch(/Backup first: .*tether\.bak-merge-20261216-120000, a copy of .*\(about \d+ KB, .* free there; the data folder includes the private Codex\/OpenCode homes\)\./);
    out = [];
    const before = tree(f.into);
    expect(main(args(f, "--apply"), { ...deps(), freeBytes: () => 1000 }, home)).toBe(1);
    expect(said()).toContain("not enough room for the backup in");
    expect(tree(f.into)).toEqual(before);
    expect(backups()).toEqual([]);
  });
});

describe("--remove-old: nothing unmerged goes (review round 2)", () => {
  const merged = (more: string[] = []) => {
    const f = noConflicts(fixture());
    expect(main(args(f, "--apply", ...more), deps(), home)).toBe(0);
    out = [];
    return f;
  };

  test("a session or attachment added to the old runner after the merge: refused until merged again", () => {
    const f = merged();
    const cfg = read(join(f.from, "runner.json"));
    put(join(f.from, "runner.json"), { ...cfg, sessions: { ...cfg.sessions, later: { title: "After the merge", at: NOW } } });
    put(join(f.from, "attachments", "later", "b.png"), "PNG-B");
    expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(1);
    expect(said()).toMatch(/the old runner's folders changed since the merge \(config\/runner\.json, config\/attachments\/later\/b\.png\): run the merge again/);
    expect(existsSync(join(f.from, "runner.json"))).toBe(true);
    // Merged again: then it goes.
    out = [];
    expect(main(args(f, "--apply", "--backup-dir", join(root, "bak2")), deps(), home)).toBe(0);
    expect(read(join(f.into, "runner.json")).sessions.later.title).toBe("After the merge");
    out = [];
    expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(0);
    expect(existsSync(f.from)).toBe(false);
  });

  test("a key added after the merge counts only with --credentials; --credentials needs a merge with --credentials", () => {
    const f = merged();
    put(join(f.fromData, "credentials.json"), { version: 3, anthropic: { key: `${SECRET}2`, revision: "rev-b" } });
    expect(main(args(f, "--remove-old", "--credentials"), deps(), home)).toBe(1);
    const s = said();
    expect(s).toContain("the merge didn't copy keys and accounts: --credentials here would remove ones the joined runner never got");
    expect(s).toContain("changed since the merge (data/credentials.json)");
    out = [];
    expect(main(args(f, "--remove-old"), deps(), home)).toBe(0);
    expect(said()).toContain(`keep    ${join(f.fromData, "credentials.json")}`);
  });

  test("the joined runner running doesn't stop it; a runner on the old folders or the desktop unit does", () => {
    const f = merged();
    units = new Set(["tether-runner.service"]);
    procs = [{ pid: 11, command: "bun runner/src/index.ts", configDir: f.into, dataDir: f.into }];
    expect(main(args(f, "--remove-old"), deps(), home)).toBe(0);
    out = [];
    procs = [{ pid: 12, command: "bun runner/src/index.ts", configDir: f.from, dataDir: f.fromData }];
    expect(main(args(f, "--remove-old"), deps(), home)).toBe(1);
    expect(said()).toContain("a runner is running (pid 12");
    expect(said()).not.toContain("tether-runner.service is running");
  });

  test("a runner on the old folders started while its backup was made: nothing removed", () => {
    const f = merged();
    let calls = 0;
    const late: Deps = { ...deps(), processes: () => (calls++ ? [{ pid: 13, command: "bun runner/src/index.ts", configDir: f.from, dataDir: f.fromData }] : []) };
    expect(main(args(f, "--remove-old", "--apply"), late, home)).toBe(1);
    expect(said()).toMatch(/Failed: a runner is running \(pid 13/);
    expect(said()).toContain("Nothing was changed after it was made.");
    expect(existsSync(join(f.from, "runner.json"))).toBe(true);
  });
});

describe("the joined runner's folders from its runner.env (review round 2)", () => {
  test("--into and --into-data from the unit's runner.env when not given; given ones win; relative ones refused", () => {
    const env = join(home, ".config", "tether", "runner.env");
    put(env, '# the unit\'s\nTETHER_URL=wss://example\nTETHER_CONFIG_DIR=/srv/tether/config\nexport TETHER_DATA_DIR="/srv/tether/data"\n');
    expect(parseArgs([], home)).toMatchObject({ into: "/srv/tether/config", intoData: "/srv/tether/data", defaultsFrom: [`--into /srv/tether/config: TETHER_CONFIG_DIR in ${env}`, `--into-data /srv/tether/data: TETHER_DATA_DIR in ${env}`] });
    // Another --into: that runner.env isn't its runner's, so the data folder is --into's own.
    expect(parseArgs(["--into", "/elsewhere"], home)).toMatchObject({ into: "/elsewhere", intoData: "/elsewhere" });
    expect(parseArgs(["--into-data", "/d"], home)).toMatchObject({ into: "/srv/tether/config", intoData: "/d" });
    // Only a data folder set, the config folder the default: that runner.env is --into's.
    put(env, "TETHER_DATA_DIR=/srv/data\n");
    expect(parseArgs([], home)).toMatchObject({ into: join(home, ".config", "tether"), intoData: "/srv/data" });
    // One in --into itself.
    put(join(root, "cfg", "runner.env"), "TETHER_DATA_DIR='/srv/cfg-data'\n");
    expect(parseArgs(["--into", join(root, "cfg")], home)).toMatchObject({ intoData: "/srv/cfg-data" });
    put(env, "TETHER_CONFIG_DIR=tether\n");
    expect(parseArgs([], home)).toEqual({ error: `TETHER_CONFIG_DIR in ${env} isn't an absolute path (tether): give --into` });
  });

  test("the merge says where its folders came from, and writes costs to the data folder runner.env names", () => {
    const f = fixture();
    const intoData = join(home, ".local", "share", "tether");
    mkdirSync(intoData, { recursive: true, mode: 0o700 });
    put(join(f.into, "runner.env"), `TETHER_DATA_DIR=${intoData}\n`);
    expect(main(args(f, "--apply"), deps(), home)).toBe(0);
    expect(said()).toContain(`--into-data ${intoData}: TETHER_DATA_DIR in ${join(f.into, "runner.env")}`);
    expect(read(join(intoData, "costs.json")).sessions.onlyOld).toBeDefined();
  });
});

describe("--remove-old: nothing left out goes (review round 3)", () => {
  /** Each thing the merge leaves out, made on a fixture that otherwise merges whole: the file it is in. */
  const cases: [string, (f: ReturnType<typeof fixture>) => string, string][] = [
    [
      "a session in both that differs",
      (f) => {
        const cfg = read(join(f.from, "runner.json"));
        put(join(f.from, "runner.json"), { ...cfg, sessions: { ...cfg.sessions, both: { title: "Old title", pinned: 5, at: NOW } } });
        return join(f.from, "runner.json");
      },
      `session both "Old title": the joined runner's kept, the old runner's differs in pinned, title`,
    ],
    [
      "a fallback preset the joined runner lacks",
      (f) => {
        const cfg = read(join(f.from, "runner.json"));
        put(join(f.from, "runner.json"), { ...cfg, fallbackPresets: [{ id: "p1", name: "old preset", steps: [] }] });
        return join(f.from, "runner.json");
      },
      `fallback preset "old preset": the joined runner's presets kept`,
    ],
    [
      "an attachment in both with other content",
      (f) => {
        put(join(f.from, "attachments", "both", "same.txt"), "old content");
        return join(f.from, "attachments", "both", "same.txt");
      },
      "in both with other content, the joined runner's kept",
    ],
    [
      "a cost report in both with other numbers",
      (f) => {
        const costs = read(join(f.fromData, "costs.json"));
        costs.sessions.both.reports.rSame.usd = 9;
        put(join(f.fromData, "costs.json"), costs);
        return join(f.fromData, "costs.json");
      },
      "cost report both/rSame: the same report with other numbers, the joined runner's kept",
    ],
    [
      "a short link code the joined runner uses for another session",
      (f) => {
        const links = read(join(f.from, "modules", "links", "links.json"));
        links.links.CLASH111 = { sessionId: "onlyOld", createdAt: NOW, expiresAt: NOW + DAY };
        put(join(f.from, "modules", "links", "links.json"), links);
        return join(f.from, "modules", "links", "links.json");
      },
      "short link CLASH111: the joined runner uses it for another session",
    ],
    [
      "a peers record the joined runner has otherwise",
      (f) => {
        put(join(f.into, "modules", "peers", "children.json"), { onlyOld: { parent: "cloudOnly", at: NOW } });
        return join(f.from, "modules", "peers", "children.json");
      },
      "agent-started session record onlyOld: the joined runner's kept",
    ],
  ];

  for (const [what, make, why] of cases)
    test(`${what}: listed, recorded, and --remove-old refuses (the file stays)`, () => {
      const f = noConflicts(fixture());
      const path = make(f);
      expect(main(args(f, "--apply"), deps(), home)).toBe(0);
      expect(said()).toContain(`${path}: ${why}`);
      expect(read(join(f.into, RECORD)).leftOut).toEqual(expect.arrayContaining([expect.objectContaining({ path, why })]));
      const before = [tree(f.from), tree(f.fromData)];
      out = [];
      expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(1);
      expect(said()).toContain(`${path} wasn't merged (${why}`);
      expect([tree(f.from), tree(f.fromData)]).toEqual(before);
      expect(existsSync(`${f.from}.bak-old-20261216-120000`)).toBe(false);
    });

  test("the fixture's merge lists each thing it leaves out, by file", () => {
    const f = fixture();
    expect(main(args(f, "--apply"), deps(), home)).toBe(0);
    const left = read(join(f.into, RECORD)).leftOut.map((l: any) => l.path);
    expect([...new Set(left)].sort()).toEqual(
      [join(f.from, "runner.json"), join(f.from, "attachments", "both", "same.txt"), join(f.fromData, "costs.json"), join(f.from, "modules", "links", "links.json"), join(f.fromData, "codex-keys", "src1")].sort(),
    );
    expect(said()).toContain("Left out (--remove-old won't remove the old folders while these are there");
  });

  test("a runner.json item says how to let it go; a file moved out of the folder no longer counts", () => {
    const f = noConflicts(fixture());
    put(join(f.from, "attachments", "both", "same.txt"), "old content");
    const cfg = read(join(f.from, "runner.json"));
    put(join(f.from, "runner.json"), { ...cfg, fallbackPresets: [{ id: "p1", name: "old preset", steps: [] }] });
    expect(main(args(f, "--apply"), deps(), home)).toBe(0);
    out = [];
    expect(main(args(f, "--remove-old"), deps(), home)).toBe(1);
    expect(said()).toContain(`if you don't need the old runner's, delete them from ${join(f.from, "runner.json")} and run the merge again`);
    expect(said()).toContain(`${join(f.from, "attachments", "both", "same.txt")} wasn't merged (in both with other content, the joined runner's kept): move it out of the folder yourself`);
    // Moved out: the attachment no longer stops it. The preset deleted: the merge again, then it goes.
    renameSync(join(f.from, "attachments", "both", "same.txt"), join(root, "kept-same.txt"));
    put(join(f.from, "runner.json"), cfg);
    out = [];
    expect(main(args(f, "--apply", "--backup-dir", join(root, "bak2")), deps(), home)).toBe(0);
    out = [];
    expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(0);
    expect(existsSync(f.from)).toBe(false);
  });

  test("--credentials: an API key or Claude account the joined runner has otherwise is left out; without --credentials they stay anyway", () => {
    const f = noConflicts(fixture());
    put(join(f.fromData, "credentials.json"), { ...read(join(f.fromData, "credentials.json")), openai: { key: "sk-old-openai-SECRET", revision: "rev-o" } });
    put(join(f.into, "claude-accounts", "acc1", ".credentials.json"), { claudeAiOauth: { accessToken: "oauth-cloud-SECRET" } });
    rmSync(join(f.fromData, "codex-keys"), { recursive: true });
    expect(main(args(f, "--apply", "--credentials"), deps(), home)).toBe(0);
    expect(said()).not.toContain("SECRET");
    out = [];
    expect(main(args(f, "--remove-old", "--credentials"), deps(), home)).toBe(1);
    expect(said()).toContain(`${join(f.fromData, "credentials.json")} wasn't merged (API key openai: the joined runner's own kept)`);
    expect(said()).toContain(`${join(f.fromData, "claude-accounts", "acc1")} wasn't merged (Claude account acc1 (work@example.com): the joined runner's own kept)`);
    expect(said()).not.toContain("SECRET");
    out = [];
    expect(main(args(f, "--remove-old"), deps(), home)).toBe(0);
  });

  test("an item an earlier merge carried, changed since by the joined runner, isn't left out by a merge again", () => {
    const f = noConflicts(fixture());
    expect(main(args(f, "--apply"), deps(), home)).toBe(0);
    // The joined runner goes on: renames a copied session, updates a copied peers record.
    const cfg = read(join(f.into, "runner.json"));
    put(join(f.into, "runner.json"), { ...cfg, sessions: { ...cfg.sessions, onlyOld: { ...cfg.sessions.onlyOld, title: "Renamed" } } });
    put(join(f.into, "modules", "peers", "children.json"), { onlyOld: { parent: "both", at: NOW + 1 } });
    // The old runner gets one more session: the merge again.
    const old = read(join(f.from, "runner.json"));
    put(join(f.from, "runner.json"), { ...old, sessions: { ...old.sessions, later: { title: "Later", at: NOW } } });
    out = [];
    expect(main(args(f, "--apply", "--backup-dir", join(root, "bak2")), deps(), home)).toBe(0);
    expect(read(join(f.into, RECORD)).leftOut).toEqual([{ path: join(f.fromData, "codex-keys", "src1"), why: expect.any(String) }]);
    out = [];
    expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(0);
    // A change the old runner made to it after it was carried is left out, though.
    const g = (rmSync(root, { recursive: true, force: true }), mkdirSync(home, { recursive: true }), noConflicts(fixture()));
    expect(main(args(g, "--apply"), deps(), home)).toBe(0);
    const old2 = read(join(g.from, "runner.json"));
    put(join(g.from, "runner.json"), { ...old2, sessions: { ...old2.sessions, onlyOld: { ...old2.sessions.onlyOld, title: "Old, later" } } });
    out = [];
    expect(main(args(g, "--apply", "--backup-dir", join(root, "bak3")), deps(), home)).toBe(0);
    out = [];
    expect(main(args(g, "--remove-old"), deps(), home)).toBe(1);
    expect(said()).toContain(`session onlyOld "Old, later": the joined runner's kept, the old runner's differs in title`);
  });

  test("a file changed after the merge with the same size and time: still seen (content hash), refused", () => {
    const f = noConflicts(fixture());
    const costs = join(f.fromData, "costs.json");
    const t = new Date(NOW - DAY);
    utimesSync(costs, t, t);
    expect(main(args(f, "--apply"), deps(), home)).toBe(0);
    const text = readFileSync(costs, "utf8");
    expect(text).toContain('"usd": 1.5');
    writeFileSync(costs, text.replace('"usd": 1.5', '"usd": 7.5'));
    utimesSync(costs, t, t);
    expect(lstatSync(costs).size).toBe(text.length);
    out = [];
    expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(1);
    expect(said()).toContain("the old runner's folders changed since the merge (data/costs.json)");
    expect(readFileSync(costs, "utf8")).toContain('"usd": 7.5');
  });
});

describe("temporary files are created exclusively (review round 3)", () => {
  test("writeAtomic: a link planted at its temporary name stops it; nothing is written through the link", () => {
    const victim = join(root, "victim.json");
    put(victim, { mine: true });
    const path = join(root, "into", "runner.json");
    put(path, { old: true });
    const tmp = `${path}.merge-tmp-planted`;
    symlinkSync(victim, tmp);
    expect(() => writeAtomic(path, JSON.stringify({ merged: true }), tmp)).toThrow(/EEXIST/);
    expect(read(victim)).toEqual({ mine: true });
    expect(read(path)).toEqual({ old: true });
    // The planted link is left as it was: not this tool's to remove.
    expect(readlinkSync(tmp)).toBe(victim);
    // A dangling link: the file it points to isn't created through it.
    const dangling = `${path}.merge-tmp-dangling`;
    symlinkSync(join(root, "made-through-link.json"), dangling);
    expect(() => writeAtomic(path, "{}", dangling)).toThrow(/EEXIST/);
    expect(existsSync(join(root, "made-through-link.json"))).toBe(false);
  });

  test("writeAtomic: by default a random temporary name, nothing left beside the file, mode 600", () => {
    const path = join(root, "into", "notices.json");
    writeAtomic(path, "{}");
    writeAtomic(path, '{"a":1}');
    expect(read(path)).toEqual({ a: 1 });
    expect(readdirSync(join(root, "into"))).toEqual(["notices.json"]);
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
  });

  test("copyNew: a link planted at its temporary name (a file or a folder copy) stops it; nothing written through it", () => {
    const src = join(root, "src");
    put(join(src, "file.png"), "PNG");
    put(join(src, "acc", "creds.json"), { token: "t" });
    const victim = join(root, "victim.png");
    put(victim, "MINE");
    const to = join(root, "into", "attachments", "file.png");
    mkdirSync(dirname(to), { recursive: true });
    symlinkSync(victim, `${to}.merge-tmp-x`);
    expect(() => copyNew(join(src, "file.png"), to, `${to}.merge-tmp-x`)).toThrow(/EEXIST/);
    expect(readFileSync(victim, "utf8")).toBe("MINE");
    expect(existsSync(to)).toBe(false);
    expect(readlinkSync(`${to}.merge-tmp-x`)).toBe(victim);
    const victimDir = join(root, "victim-dir");
    mkdirSync(victimDir);
    const toDir = join(root, "into", "claude-accounts", "acc");
    mkdirSync(dirname(toDir), { recursive: true });
    symlinkSync(victimDir, `${toDir}.merge-tmp-y`);
    expect(() => copyNew(join(src, "acc"), toDir, `${toDir}.merge-tmp-y`)).toThrow(/EEXIST/);
    expect(readdirSync(victimDir)).toEqual([]);
    expect(existsSync(toDir)).toBe(false);
    // Without a planted name: copied, and nothing left beside it.
    copyNew(join(src, "acc"), toDir);
    expect(read(join(toDir, "creds.json"))).toEqual({ token: "t" });
    expect(readdirSync(dirname(toDir)).sort()).toEqual(["acc", "acc.merge-tmp-y"]);
  });

  test("createFile refuses a file or link already there", () => {
    const p = join(root, "x.json");
    put(p, "old");
    expect(() => createFile(p, "new")).toThrow(/EEXIST/);
    expect(readFileSync(p, "utf8")).toBe("old");
  });
});

describe("--remove-old keeps what the merge doesn't carry; codex-threads.json merged (review round 4)", () => {
  /** The old runner's Codex threads' records: one only it has, one the same in both (but its time), one in both that differs, one on a private host. */
  const threads = (f: ReturnType<typeof fixture>) => {
    put(join(f.from, "codex-threads.json"), {
      tOnlyOld: { carriedFrom: "tPrev", modelAlias: "default", at: NOW - DAY },
      tSame: { imported: true, at: NOW - 2 * DAY },
      tDiffers: { modelAlias: "default", at: NOW - DAY },
      tPrivate: { source: { id: "src1", source: "openai", projectPath: "/home/me/p" }, at: NOW - DAY },
    });
    put(join(f.into, "codex-threads.json"), { tSame: { imported: true, at: NOW }, tDiffers: { placeholder: true, at: NOW }, tCloud: { imported: true, at: NOW } });
    return join(f.from, "codex-threads.json");
  };
  const moved = (f: ReturnType<typeof fixture>) => {
    put(join(f.from, "modules", "move", "s1", "history.md"), "the whole moved history");
    return join(f.from, "modules", "move");
  };

  test("codex-threads.json: records the joined runner lacks are copied by thread id; one it has otherwise, or on a private host, is left out", () => {
    const f = noConflicts(fixture());
    const path = threads(f);
    expect(main(args(f, "--apply"), deps(), home)).toBe(0);
    const s = said();
    expect(s).toContain("Codex threads' records: 1 copied; the joined runner's own kept: tDiffers; on a private Codex/OpenCode host, not merged: tPrivate.");
    const merged = read(join(f.into, "codex-threads.json"));
    expect(Object.keys(merged).sort()).toEqual(["tCloud", "tDiffers", "tOnlyOld", "tSame"]);
    expect(merged.tOnlyOld).toEqual({ carriedFrom: "tPrev", modelAlias: "default", at: NOW - DAY });
    expect(merged.tDiffers).toEqual({ placeholder: true, at: NOW });
    expect(merged.tSame).toEqual({ imported: true, at: NOW });
    expect((lstatSync(join(f.into, "codex-threads.json")).mode & 0o777).toString(8)).toBe("600");
    expect(s).toContain(`${path}: Codex thread tDiffers: the joined runner's record kept; Codex thread tPrivate: on a private Codex/OpenCode host, which isn't merged`);
    expect(s).toContain("codex-threads.json stays where it is anyway");
    const rec = read(join(f.into, RECORD));
    expect(rec.leftOut.filter((l: any) => l.path === path).map((l: any) => l.why)).toEqual(["Codex thread tDiffers: the joined runner's record kept", "Codex thread tPrivate: on a private Codex/OpenCode host, which isn't merged"]);
    // A second run copies nothing more.
    out = [];
    expect(main(args(f), deps(), home)).toBe(0);
    expect(said()).toContain("Codex threads' records: 0 copied; the joined runner's own kept: tDiffers");
    // --remove-old keeps the file where it is, so what it left out doesn't stop it.
    out = [];
    const before = readFileSync(path, "utf8");
    expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(0);
    expect(said()).toContain(`keep    ${path} (Codex threads' records, merged by thread id; kept for any not merged)`);
    expect(said()).not.toContain("wasn't merged");
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(readdirSync(f.from)).toEqual(["codex-threads.json"]);
  });

  test("codex-threads.json the runner's reader wouldn't take: not merged, listed; the joined runner's untouched", () => {
    const f = noConflicts(fixture());
    put(join(f.from, "codex-threads.json"), { t1: { imported: true, at: NOW } });
    put(join(f.into, "codex-threads.json"), "{not json");
    expect(main(args(f, "--apply"), deps(), home)).toBe(0);
    expect(said()).toContain(`Codex threads' records: not merged (the joined runner's own ${join(f.into, "codex-threads.json")} can't be read as JSON; it is left as it is).`);
    expect(readFileSync(join(f.into, "codex-threads.json"), "utf8")).toBe("{not json");
    // runnerChecks refuses a merged file that isn't an object of records.
    expect(runnerChecks(opts(f), [{ kind: "file", path: join(f.into, "codex-threads.json"), content: "[]" }], NOW)[0]).toContain("codex-threads.json wouldn't load in the runner (it isn't an object of thread records)");
  });

  test("moved sessions' history (modules/move) isn't merged and --remove-old leaves it where it is, --credentials too", () => {
    const f = noConflicts(fixture());
    const move = moved(f);
    expect(main(args(f, "--apply", "--credentials"), deps(), home)).toBe(0);
    expect(said()).toContain(`Not merged, and left where it is (--remove-old keeps it):\n  ${move} (moved sessions' history`);
    expect(said()).not.toMatch(/Not merged \(the old runner's own[^\n]*modules\/move/);
    rmSync(join(f.fromData, "codex-keys"), { recursive: true });
    out = [];
    expect(main(args(f, "--remove-old", "--credentials"), deps(), home)).toBe(0);
    const s = said();
    expect(s).toContain(`keep    ${move} (moved sessions' history: their agents were told this path)`);
    expect(s).toContain(`remove  ${join(f.from, "modules", "links", "links.json")}`);
    expect(s).toContain(`remove  ${join(f.from, "modules", "peers", "children.json")}`);
    expect(s).toContain(`remove  ${join(f.from, "modules", "push", "push.json")}`);
    expect(s).not.toContain(`remove  ${join(f.from, "modules")}\n`);
    expect(s).not.toContain(`remove  ${join(f.from, "modules", "links")}\n`);
    out = [];
    expect(main(args(f, "--remove-old", "--apply", "--credentials"), deps(), home)).toBe(0);
    expect(said()).toContain("Removed (what is kept above stays where it is).");
    expect(readFileSync(join(move, "s1", "history.md"), "utf8")).toBe("the whole moved history");
    expect(readdirSync(f.from)).toEqual(["modules"]);
    expect(readdirSync(join(f.from, "modules"))).toEqual(["move"]);
    expect(existsSync(f.fromData)).toBe(false);
    // The backup has all of it, the history too.
    expect(readFileSync(join(`${f.from}.bak-old-20261216-120000`, "config", "modules", "move", "s1", "history.md"), "utf8")).toBe("the whole moved history");
  });

  test("--remove-old's backup is beside the old config folder, wherever that is; one folder is said as one", () => {
    expect(removeBackupPath({ ...parseArgs([], "/home/me"), from: "/srv/old/cfg/" } as Options, NOW)).toBe("/srv/old/cfg.bak-old-20261216-120000");
    expect(removeBackupPath({ ...parseArgs([], "/home/me"), backupDir: "/elsewhere/b" } as Options, NOW)).toBe("/elsewhere/b");
    // A runner whose data folder is its config folder.
    const f = noConflicts(fixture());
    for (const n of readdirSync(f.fromData)) renameSync(join(f.fromData, n), join(f.from, n));
    rmSync(f.fromData, { recursive: true });
    const one = ["--from", f.from, "--from-data", f.from, "--into", f.into];
    expect(main([...one, "--apply"], deps(), home)).toBe(0);
    out = [];
    expect(main([...one, "--remove-old"], deps(), home)).toBe(0);
    expect(said()).toContain(`A verified backup of the folder is made first, in ${f.from}.bak-old-20261216-120000 (`);
  });

  test("a data folder the merge creates: recorded, and the printed way back moves it aside; the commands are one && chain that works", () => {
    const f = noConflicts(fixture());
    const intoData = join(home, ".local", "share", "tether");
    expect(existsSync(intoData)).toBe(false);
    const before = tree(f.into);
    expect(main(args(f, "--into-data", intoData, "--apply"), deps(), home)).toBe(0);
    const s = said();
    expect(s).toContain(`${intoData} isn't there yet: the merge creates it.`);
    expect(read(join(intoData, "costs.json")).sessions.onlyOld).toBeDefined();
    const rec = read(join(f.into, RECORD));
    expect(rec.createdData).toEqual([intoData]);
    const backup = rec.backup;
    expect(readdirSync(backup).sort()).toEqual(["config", "manifest.json"]);
    const printed = s.split("is lost.\n")[1]!.split("\n").map((l) => l.trim());
    expect(printed).toEqual([
      `mv ${f.into} ${f.into}.after-merge &&`,
      `cp -a ${backup}/config ${f.into} &&`,
      `if [ -e ${intoData} ]; then mv ${intoData} ${intoData}.after-merge; fi`,
    ]);
    // Run as printed (systemctl stood in for by true): both folders as before the merge.
    const r = Bun.spawnSync(["sh", "-c", printed.join("\n").replaceAll("systemctl --user", "true")]);
    expect(r.exitCode).toBe(0);
    expect(tree(f.into)).toEqual(before);
    expect(existsSync(intoData)).toBe(false);
    expect(existsSync(`${intoData}.after-merge`)).toBe(true);
    // A step that fails stops the rest: the runner isn't started on half-restored folders.
    const stops = Bun.spawnSync(["sh", "-c", chained(["false", "touch " + join(root, "started")]).join("\n")]);
    expect(stops.exitCode).not.toBe(0);
    expect(existsSync(join(root, "started"))).toBe(false);
  });

  test("restoreCommands: a created folder that isn't there (the merge failed before it) is skipped, not an error; null: no unit", () => {
    const gone = join(root, "never-made");
    expect(restoreCommands(join(root, "b"), [], null, [gone]).some((c) => c.includes("systemctl"))).toBe(false);
    const r = Bun.spawnSync(["sh", "-c", chained(restoreCommands(join(root, "b"), [], null, [gone])).join("\n")]);
    expect(r.exitCode).toBe(0);
    expect(existsSync(`${gone}.after-merge`)).toBe(false);
  });
});

describe("staged copies in $TMPDIR go on SIGINT/SIGTERM too (review round 4)", () => {
  test("while a temporary folder is in use the signal handlers are on; the handler removes it and exits as the signal would", () => {
    const outside = process.listenerCount("SIGTERM");
    let dir = "";
    let code = -1;
    withTemp((d) => {
      dir = d;
      writeFileSync(join(d, "credentials.json"), SECRET);
      for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) expect(process.listenerCount(sig)).toBeGreaterThan(0);
      expect(process.listenerCount("SIGTERM")).toBe(outside + 1);
      onSignal("SIGINT", (c) => (code = c));
      expect(existsSync(d)).toBe(false);
    });
    expect(code).toBe(130);
    expect(existsSync(dir)).toBe(false);
    expect(process.listenerCount("SIGTERM")).toBe(outside);
  });

  test("a SIGTERM while keys are staged doesn't leave them behind (a real process)", () => {
    const script = join(root, "stage-and-signal.ts");
    writeFileSync(
      script,
      `import { withTemp } from ${JSON.stringify(join(import.meta.dir, "merge-runner-state.ts"))};
import { writeFileSync } from "node:fs";
withTemp((d) => {
  console.log(d);
  writeFileSync(d + "/credentials.json", "secret");
  process.kill(process.pid, "SIGTERM");
  const t = Date.now();
  while (Date.now() - t < 300) {}
});
`,
    );
    const tmp = join(root, "tmp");
    mkdirSync(tmp);
    const r = Bun.spawnSync([process.execPath, script], { env: { ...process.env, TMPDIR: tmp } });
    const dir = r.stdout.toString().trim().split("\n")[0]!;
    expect(dir.startsWith(tmp)).toBe(true);
    expect(existsSync(dir)).toBe(false);
    expect(readdirSync(tmp)).toEqual([]);
  });
});

describe("--remove-old under modules/, sessions in the old folders, units by folder, temps (review round 5)", () => {
  const merged = (more: string[] = []) => {
    const f = noConflicts(fixture());
    expect(main(args(f, "--apply", ...more), deps(), home)).toBe(0);
    out = [];
    return f;
  };
  const mod = (f: ReturnType<typeof fixture>, ...p: string[]) => join(f.from, "modules", ...p);

  test("each module's own files (and their temps) go, file by file; checkpoints and moved history stay", () => {
    const f = merged();
    put(mod(f, "peers", "secret"), "ab".repeat(32));
    put(mod(f, "peers", "children.json.tmp"), "{}");
    put(mod(f, "updates", "auto.json"), { enabled: true });
    put(mod(f, "updates", "antigravity-compat.json.4242.tmp"), "{}");
    put(mod(f, "usage", "cache.json"), {});
    put(mod(f, "git", "prs.json"), {});
    put(mod(f, "git", "agent-diff-AbC123", "a"), "index");
    put(mod(f, "links", "links.json.corrupt-1765000000000"), "{broken");
    put(mod(f, "push", `push.json.${"0123abcd".repeat(1)}-0000-4000-8000-0123456789ab.tmp`), "{}");
    put(mod(f, "git", "checkpoints", "s1.json"), { sessionId: "s1" });
    mkdirSync(mod(f, "fork"));
    mkdirSync(mod(f, "worktrees"));
    put(mod(f, "move", "s1", "history.md"), "history");
    expect(main(args(f, "--remove-old"), deps(), home)).toBe(0);
    const s = said();
    for (const p of [["peers", "secret"], ["peers", "children.json.tmp"], ["updates", "auto.json"], ["git", "prs.json"], ["git", "agent-diff-AbC123"], ["links", "links.json.corrupt-1765000000000"]]) expect(s).toContain(`remove  ${mod(f, ...p)}\n`);
    expect(s).toContain(`keep    ${mod(f, "git", "checkpoints")} (turn checkpoints' index of the merged sessions; the checkpoints themselves are refs in their repos)`);
    expect(s).toContain(`keep    ${mod(f, "move")} (moved sessions' history`);
    out = [];
    expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(0);
    expect(readdirSync(mod(f)).sort()).toEqual(["git", "move"]);
    expect(readdirSync(mod(f, "git"))).toEqual(["checkpoints"]);
    expect(read(mod(f, "git", "checkpoints", "s1.json"))).toEqual({ sessionId: "s1" });
    expect(readFileSync(mod(f, "move", "s1", "history.md"), "utf8")).toBe("history");
  });

  test("anything else under modules/ stops it: an unknown module folder, an unknown file in a known one, a file in modules/ itself", () => {
    const cases: [string[], string][] = [
      [["homeAgent", "workspace", "notes.md"], "homeAgent"],
      [["push", "notes.txt"], "push/notes.txt"],
      [["stray.txt"], "stray.txt"],
      [["peers", "secret.bak"], "peers/secret.bak"],
      [["git", "agent-diff-AbC123", "other"], "git/agent-diff-AbC123"],
    ];
    for (const [p, refused] of cases) {
      const f = merged();
      put(mod(f, ...p), "mine");
      const before = tree(f.from);
      expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(1);
      expect(said()).toContain(`${mod(f, ...refused.split("/"))} isn't the runner's`);
      expect(tree(f.from)).toEqual(before);
      rmSync(root, { recursive: true, force: true });
      mkdirSync(home, { recursive: true });
      out = [];
    }
  });

  test("a session whose folder or worktree is inside the old folders stops it", () => {
    const f = merged();
    const cfg = read(join(f.into, "runner.json"));
    cfg.sessions.inOld = { projectPath: join(f.from, "modules", "homeAgent", "workspace"), at: NOW };
    cfg.sessions.wtInData = { projectPath: "/home/me/p", worktree: { path: join(f.fromData, "wt"), branch: "b", repo: "/home/me/p" }, at: NOW };
    put(join(f.into, "runner.json"), cfg);
    expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(1);
    const s = said();
    expect(s).toContain(`session inOld's projectPath ${join(f.from, "modules", "homeAgent", "workspace")} is inside ${f.from}: nothing is removed while a session works there`);
    expect(s).toContain(`session wtInData's worktree ${join(f.fromData, "wt")} is inside ${f.fromData}`);
    expect(existsSync(join(f.from, "runner.json"))).toBe(true);
  });

  test("tether-runner's unit counts only when --into is its folder (its runner.env's, else ~/.config/tether); nothing printed names systemctl", () => {
    const f = fixture();
    const cloud = join(root, "cloud");
    cpSync(f.into, cloud, { recursive: true });
    const asked: string[] = [];
    const fake = (): Deps => ({ ...deps(), unitActive: (u) => (asked.push(u), u === "tether-runner.service") });
    const elsewhere = ["--from", f.from, "--from-data", f.fromData, "--into", cloud];
    expect(main(elsewhere, fake(), home)).toBe(0);
    expect(asked).not.toContain("tether-runner.service");
    // The default folder: refused.
    out = [];
    expect(main(args(f), fake(), home)).toBe(1);
    expect(said()).toContain(`tether-runner.service is running on ${f.into}: stop it first`);
    // runner.env names the other folder as the runner's: now that one is its.
    put(join(home, ".config", "tether", "runner.env"), `TETHER_CONFIG_DIR=${cloud}\n`);
    out = [];
    expect(main(elsewhere, fake(), home)).toBe(1);
    expect(said()).toContain(`tether-runner.service is running on ${cloud}: stop it first`);
    expect(said()).not.toContain("systemctl");
  });

  test("tether-desktop-runner's unit counts only for ~/.tether's folders", () => {
    const f = fixture();
    const old = join(root, "old");
    cpSync(f.from, join(old, "config"), { recursive: true });
    cpSync(f.fromData, join(old, "data"), { recursive: true });
    units = new Set(["tether-desktop-runner.service"]);
    expect(main(["--from", join(old, "config"), "--from-data", join(old, "data"), "--into", f.into], deps(), home)).toBe(0);
    out = [];
    expect(main(args(f), deps(), home)).toBe(1);
    expect(said()).toContain(`tether-desktop-runner.service is running on ${f.from} and ${f.fromData}: stop it first`);
  });

  test("temps: only plain files, of the runner's own files, in the forms it writes; a stored key's temp stays unless --credentials", () => {
    const f = merged(["--credentials"]);
    rmSync(join(f.fromData, "codex-keys"), { recursive: true });
    const uuid = "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0";
    put(join(f.fromData, `credentials.json.${uuid}.tmp`), "{}");
    put(join(f.fromData, `costs.json.${uuid}.tmp`), "{}");
    put(join(f.from, "terminal-cost.key"), "k");
    put(join(f.from, "terminal-cost.key.0a1b2c3d4e5f.tmp"), "k");
    put(join(f.from, "runner.json.4242.tmp"), "{}");
    expect(main(args(f, "--remove-old"), deps(), home)).toBe(0);
    let s = said();
    expect(s).toContain(`keep    ${join(f.fromData, `credentials.json.${uuid}.tmp`)} (stored keys`);
    for (const p of [join(f.fromData, `costs.json.${uuid}.tmp`), join(f.from, "terminal-cost.key.0a1b2c3d4e5f.tmp"), join(f.from, "runner.json.4242.tmp")]) expect(s).toContain(`remove  ${p}\n`);
    out = [];
    expect(main(args(f, "--remove-old", "--credentials"), deps(), home)).toBe(0);
    expect(said()).toContain(`remove  ${join(f.fromData, `credentials.json.${uuid}.tmp`)}\n`);
    // Not a plain file, or not a form the runner writes: someone else's.
    for (const [p, dir] of [[join(f.from, "runner.json.tmp"), true], [join(f.from, "runner.json.xyz.tmp"), false], [join(f.from, "notes.json.4242.tmp"), false]] as const) {
      if (dir) mkdirSync(p);
      else put(p, "x");
      out = [];
      expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(1);
      s = said();
      expect(s).toContain(`${p} isn't the runner's`);
      rmSync(p, { recursive: true });
    }
    expect(existsSync(join(f.from, "runner.json"))).toBe(true);
  });
});
