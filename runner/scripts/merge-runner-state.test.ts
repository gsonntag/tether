// merge-runner-state.ts over fixture folders: an old desktop runner's ~/.tether/{config,data} and a
// joined runner's ~/.config/tether, built fresh in a temporary folder for each test. Nothing here
// looks at a real runner: the process and unit checks are the test's own.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { CredentialStore } from "../src/credentials";
import { CostLedger } from "../src/costs";
import { applyMerge, AZURE_NAMED_MAX, canonical, carry, findRunnerProcesses, main, MergeFailed, overlapRefusals, parseArgs, planMerge, PROCESS_FIELDS, RECORD, runnerChecks, verifyBackup, writeRefusal, type Deps, type Options, type RunnerProcess } from "./merge-runner-state";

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
    expect(rec).toMatchObject({ at: NOW, from: f.from, fromData: f.fromData, backup, credentials: false, leftOut: [] });
    // What the old folders held when the merge read them: --remove-old compares with it.
    expect(rec.sources["config/runner.json"]).toMatch(/^\d+:/);
    expect(rec.sources["data/claude-accounts/acc1/projects"]).toBe(`link:${join(home, ".claude", "projects")}`);
    expect(Object.keys(rec.sources).some((k) => k.includes("codex-keys") || k.includes("endpoint"))).toBe(false);
    expect(said()).not.toContain("SECRET");
    expect(said()).toContain(`backed up to ${backup}`);
    // How to undo it, with the real paths.
    expect(said()).toContain(`To undo the merge later, put the backup back:\n  systemctl --user stop tether-runner\n  mv ${f.into} ${f.into}.after-merge\n  cp -a ${backup}/config ${f.into}\n  systemctl --user start tether-runner`);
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
      expect(said()).toContain(`${unit} is active: stop it first`);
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
    expect(existsSync(join(home, ".tether.bak-old-20261216-120000"))).toBe(false);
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
    const f = fixture();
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

  test("--apply: a verified backup of both folders first; the runner's files go, keys and accounts stay", () => {
    const f = merged();
    const before = [tree(f.from), tree(f.fromData)];
    expect(main(args(f, "--remove-old", "--apply"), deps(), home)).toBe(0);
    const backup = join(home, ".tether.bak-old-20261216-120000");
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
    expect(main(args(f, "--remove-old", "--apply", "--credentials"), deps(), home)).toBe(0);
    expect(existsSync(f.from)).toBe(false);
    expect(existsSync(f.fromData)).toBe(false);
    expect(readdirSync(join(home, ".tether"))).toEqual(["runtime"]);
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
    expect(said()).toContain("tether-desktop-runner.service is active");
    expect(existsSync(join(f.from, "runner.json"))).toBe(true);
  });
});

describe("pieces", () => {
  test("parseArgs: this layout by default, ~ expanded, unknown options and both modes refused", () => {
    expect(parseArgs([], "/home/me")).toEqual({ from: "/home/me/.tether/config", fromData: "/home/me/.tether/data", into: "/home/me/.config/tether", intoData: "/home/me/.config/tether", apply: false, credentials: false, removeOld: false });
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
    const f = fixture();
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
    expect(rec.leftOut).toEqual([{ path: join(f.fromData, "credentials.json"), why: expect.stringContaining('Azure keys not copied (the joined runner is full): azure key "Old 9"') }]);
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
    chmodSync(unreadable, 0o000);
    try {
      expect(main(args(f, "--apply", "--credentials"), deps(), home)).toBe(1);
    } finally {
      chmodSync(unreadable, 0o600);
    }
    const s = said();
    expect(s).toMatch(/^Failed: .*EACCES/m);
    const backup = join(home, ".config", backups()[0]!);
    expect(s).toContain(`The backup ${backup} has the folders as they were before this run (verified).`);
    expect(s).toContain(`To put it back:\n  systemctl --user stop tether-runner\n  mv ${f.into} ${f.into}.after-merge\n  cp -a ${backup}/config ${f.into}\n  systemctl --user start tether-runner`);
    // No half account under its real name, no temporary copy, no record.
    expect(existsSync(join(f.into, "claude-accounts", "acc1"))).toBe(false);
    expect(readdirSync(join(f.into, "claude-accounts"))).toEqual([]);
    expect(existsSync(join(f.into, RECORD))).toBe(false);
    // A run again copies the account (it isn't taken for the joined runner's own).
    out = [];
    expect(main(args(f, "--credentials"), deps(), home)).toBe(0);
    expect(said()).toContain("Claude account acc1 (work@example.com): copied");
    // The printed commands (but systemctl) put the folder back as it was.
    const cmds = s.split("To put it back:\n")[1]!.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("systemctl"));
    const r = Bun.spawnSync(["sh", "-ec", cmds.join("\n")]);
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
    const f = fixture();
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
    expect(said()).not.toContain("tether-runner.service is active");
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
