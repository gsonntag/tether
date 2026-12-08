import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { statSync } from "node:fs";
import { hookCommand, hookSettings, HookServer, hookSocketPath, HOOK_EVENTS, parseHook, shq, SOCKET_PATH_MAX, type HookReport } from "./hooks";

const dir = mkdtempSync(join(tmpdir(), "tether-hooks-"));
const servers: HookServer[] = [];
afterAll(() => servers.forEach((s) => s.stop()));

test("shell quoting survives quotes", () => {
  expect(shq("it's")).toBe(`'it'\\''s'`);
});

test("the settings add one command hook per event, and nothing else", () => {
  const s = JSON.parse(hookSettings("/x/hooks.sock", "claude:abc", "/usr/bin/curl"));
  expect(Object.keys(s)).toEqual(["hooks"]);
  expect(Object.keys(s.hooks)).toEqual([...HOOK_EVENTS]);
  const h = s.hooks.Stop[0].hooks[0];
  expect(h.type).toBe("command");
  expect(h.command).toContain("--unix-socket '/x/hooks.sock'");
  expect(h.command).toContain("s=claude%3Aabc");
  // A hook must never fail (exit 2 from a Stop hook would keep Claude going).
  expect(h.command).toEndWith("exit 0");
  // The POST is capped at 3 s; Claude's own limit leaves room to start curl on a loaded machine.
  expect(h.command).toContain(" -m 3 ");
  expect(h.timeout).toBeGreaterThanOrEqual(10);
});

test("a subagent's hook says so", () => {
  expect(parseHook("claude:a", { hook_event_name: "PreToolUse", permission_mode: "bypassPermissions", agent_id: "ag1" })).toMatchObject({ agentId: "ag1" });
});

test("a PermissionRequest names its tool", () => {
  expect(parseHook("claude:a", { hook_event_name: "PermissionRequest", session_id: "a", tool_name: "AskUserQuestion" })).toMatchObject({ event: "PermissionRequest", toolName: "AskUserQuestion" });
  expect(HOOK_EVENTS).toContain("PermissionRequest");
  expect(HOOK_EVENTS).toContain("PreToolUse");
});

test("a hook's payload becomes a report", () => {
  expect(parseHook("claude:a", { hook_event_name: "Notification", session_id: "a", notification_type: "permission_prompt", message: "Claude needs your permission to use Bash" })).toEqual({
    sessionId: "claude:a",
    event: "Notification",
    nativeId: "a",
    notificationType: "permission_prompt",
    message: "Claude needs your permission to use Bash",
  });
  expect(parseHook("claude:a", { hook_event_name: "SessionStart", source: "clear", session_id: "b" })).toMatchObject({ source: "clear", nativeId: "b" });
  expect(parseHook(null, { hook_event_name: "Stop" })).toBeNull();
  expect(parseHook("claude:a", { nope: 1 })).toBeNull();
  expect(parseHook("claude:a", "x")).toBeNull();
});

for (const via of ["curl", "bun"] as const)
  test(`the hook command reaches the runner's socket (${via})`, async () => {
    const got: HookReport[] = [];
    const sock = join(dir, `${via}.sock`);
    const srv = new HookServer(sock, (r) => got.push(r));
    servers.push(srv);
    srv.start();
    // The TUI's tmux name goes along, so the runner knows exactly which TUI reported.
    const cmd = hookCommand(sock, "claude:x y", via === "curl" ? Bun.which("curl") : null, "t-claude-x-y-ab12");
    const p = Bun.spawn(["sh", "-c", cmd], { stdin: new TextEncoder().encode(JSON.stringify({ hook_event_name: "Stop", session_id: "x" })) });
    expect(await p.exited).toBe(0);
    expect(got).toEqual([{ sessionId: "claude:x y", tui: "t-claude-x-y-ab12", event: "Stop", nativeId: "x" }]);
  });

test("a hook whose runner is down still exits 0", async () => {
  const p = Bun.spawn(["sh", "-c", hookCommand(join(dir, "nobody.sock"), "claude:x")], { stdin: new TextEncoder().encode("{}") });
  expect(await p.exited).toBe(0);
});

test("a stale socket file from a crashed runner is replaced", async () => {
  const sock = join(dir, "stale.sock");
  await Bun.write(sock, "");
  const got: HookReport[] = [];
  const srv = new HookServer(sock, (r) => got.push(r));
  servers.push(srv);
  srv.start();
  const res = await fetch("http://tether/hook?s=claude%3Az", { method: "POST", unix: sock, body: JSON.stringify({ hook_event_name: "UserPromptSubmit" }) } as any);
  expect(res.status).toBe(204);
  expect(got).toEqual([{ sessionId: "claude:z", event: "UserPromptSubmit" }]);
});

test("the socket is private to the user", () => {
  const srv = new HookServer(join(dir, "mode.sock"), () => {});
  servers.push(srv);
  srv.start();
  expect(statSync(srv.socketPath).mode & 0o777).toBe(0o600);
});

test("a path too long for a Unix socket falls back to a short, stable one, and says so", async () => {
  const long = join(dir, "x".repeat(120), "hooks.sock");
  const logs: string[] = [];
  const p = hookSocketPath(long, (l) => logs.push(l));
  expect(Buffer.byteLength(p)).toBeLessThanOrEqual(SOCKET_PATH_MAX);
  expect(hookSocketPath(long, () => {})).toBe(p);
  expect(logs[0]).toMatch(/too long/);
  const got: HookReport[] = [];
  const srv = new HookServer(long, (r) => got.push(r), () => {});
  servers.push(srv);
  srv.start();
  expect(srv.socketPath).toBe(p);
  const res = await fetch("http://tether/hook?s=claude%3Aq", { method: "POST", unix: p, body: JSON.stringify({ hook_event_name: "Stop" }) } as any);
  expect(res.status).toBe(204);
  expect(hookSocketPath(join(dir, "short.sock"))).toBe(join(dir, "short.sock"));
});

test("the fallback directory must be private, owned by this user, and not a link", () => {
  const long = join(dir, "y".repeat(120), "hooks.sock");
  const was = process.env.XDG_RUNTIME_DIR;
  try {
    const loose = join(dir, "loose");
    require("node:fs").mkdirSync(loose, { mode: 0o755 });
    require("node:fs").chmodSync(loose, 0o755);
    process.env.XDG_RUNTIME_DIR = loose;
    expect(() => hookSocketPath(long, () => {})).toThrow(/private directory/);
    const link = join(dir, "link");
    require("node:fs").symlinkSync(dir, link);
    process.env.XDG_RUNTIME_DIR = link;
    expect(() => hookSocketPath(long, () => {})).toThrow(/private directory/);
  } finally {
    if (was === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = was;
  }
});

test("a hook's permission_mode is read (and nothing odd passes)", () => {
  const { parseHook } = require("./hooks");
  expect(parseHook("claude:s1", { hook_event_name: "Stop", permission_mode: "acceptEdits" })).toMatchObject({ event: "Stop", permissionMode: "acceptEdits" });
  expect(parseHook("claude:s1", { hook_event_name: "Stop", permission_mode: "a b; rm" }).permissionMode).toBeUndefined();
});

test("a terminal's cost token survives a runner restart: its key is a private file beside the socket", async () => {
  const { terminalCostToken } = await import("./hooks");
  const sock = join(dir, "cost.sock");
  const here = terminalCostToken(sock, "claude:s", "t-a");
  expect(statSync(join(dir, "terminal-cost.key")).mode & 0o777).toBe(0o600);
  // Another process (the next runner) gets the same token for the session, and another session's differs.
  const p = Bun.spawn([process.execPath, "-e", `const { terminalCostToken } = await import(${JSON.stringify(join(import.meta.dir, "hooks.ts"))}); process.stdout.write(terminalCostToken(${JSON.stringify(sock)}, "claude:s", "t-a"));`], { stdout: "pipe" });
  expect(await new Response(p.stdout).text()).toBe(here);
  expect(terminalCostToken(sock, "claude:other", "t-a")).not.toBe(here);
  expect(terminalCostToken(sock, "claude:s", "t-b")).not.toBe(here);
});

test("a cost key file that isn't private: reports are refused, nothing throws; one that isn't whole is replaced; stale token files are swept", async () => {
  const { terminalCostTokenFile, sweepCostTokenFiles } = await import("./hooks");
  const { writeFileSync, chmodSync, existsSync, utimesSync, mkdirSync, readFileSync } = await import("node:fs");
  const bad = join(dir, "badkey");
  mkdirSync(bad, { mode: 0o700 });
  writeFileSync(join(bad, "terminal-cost.key"), "a".repeat(64));
  chmodSync(join(bad, "terminal-cost.key"), 0o644);
  const sock = join(bad, "h.sock");
  expect(() => terminalCostTokenFile(sock, "claude:s", "t")).toThrow("private");
  const got: unknown[] = [];
  const srv = new HookServer(sock, () => {}, () => {}, (r) => { got.push(r); });
  servers.push(srv);
  srv.start();
  const res = await fetch("http://tether/cost?s=claude%3As&t=t", { method: "POST", unix: sock, body: JSON.stringify({ id: "azure-1", token: "x".repeat(64), cost: { usd: 1, estimated: true, complete: true } }) } as any);
  expect(res.status).toBe(204);
  expect(got).toEqual([]);
  // Ours, but cut short (a crash mid-write): replaced with a whole one.
  const torn = join(dir, "tornkey");
  mkdirSync(torn, { mode: 0o700 });
  writeFileSync(join(torn, "terminal-cost.key"), "abc", { mode: 0o600 });
  expect(existsSync(terminalCostTokenFile(join(torn, "h.sock"), "claude:s", "t"))).toBe(true);
  expect(readFileSync(join(torn, "terminal-cost.key"), "utf8")).toMatch(/^[0-9a-f]{64}$/);
  // Sweep: a token file older than a minute goes, a fresh one stays.
  const good = join(dir, "sweep");
  mkdirSync(good, { mode: 0o700 });
  const gsock = join(good, "h.sock");
  const old = terminalCostTokenFile(gsock, "claude:a", "t"), fresh = terminalCostTokenFile(gsock, "claude:b", "t");
  utimesSync(old, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
  sweepCostTokenFiles(gsock);
  expect([existsSync(old), existsSync(fresh)]).toEqual([false, true]);
});
