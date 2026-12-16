// merge-runner-state.ts over fixture folders: an old desktop runner's ~/.tether/{config,data} and a
// joined runner's ~/.config/tether, built fresh in a temporary folder for each test. Nothing here
// looks at a real runner: the process and unit checks are the test's own.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { carry, main, parseArgs, planMerge, RECORD, verifyBackup, type Deps, type Options, type RunnerProcess } from "./merge-runner-state";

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
  put(join(into, "credentials.json"), { version: 3, openai: { key: "sk-cloud-openai", revision: "rev-c" } });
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
    expect(read(join(f.into, "credentials.json"))).toEqual({ version: 3, openai: { key: "sk-cloud-openai", revision: "rev-c" } });
    expect(existsSync(join(f.into, "claude-accounts"))).toBe(false);
    expect(existsSync(join(f.into, "codex-keys"))).toBe(false);

    const rec = read(join(f.into, RECORD));
    expect(rec).toEqual({ at: NOW, from: f.from, fromData: f.fromData, backup, credentials: false });
    expect(said()).not.toContain("SECRET");
    expect(said()).toContain(`backed up to ${backup}`);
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
    expect(creds.openai).toEqual({ key: "sk-cloud-openai", revision: "rev-c" });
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
    expect(said()).toContain("--from and --into are the same folder");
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
    expect(said()).toContain("is or holds the joined runner's folder");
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
