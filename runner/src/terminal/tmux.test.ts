// Real tmux, on a socket of the test's own (never Tether's).

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnv, forProgram, LEAVE_KEY, projectKey, SERVER_OPTIONS, shellName, swipeKeys, Tmux, tuiName } from "./tmux";
import { spawnPty } from "./pty";

const tmux = new Tmux({ socket: `tether-test-${process.pid}` });
const dir = mkdtempSync(join(tmpdir(), "tether-tmux-"));
afterAll(() => tmux.killServer());

const until = async (f: () => Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(30);
  }
};

test("names are valid tmux session names", () => {
  expect(tuiName("claude:0bf.a:x")).toBe("t-claude-0bf-a-x");
  expect(shellName(projectKey("/a/b"), 2)).toMatch(/^sh-[0-9a-f]{10}-2$/);
  expect(projectKey("/a/b")).toBe(projectKey("/a/b"));
});

test("the environment loses Tether's secrets and tmux's nesting markers", () => {
  const env = cleanEnv({ PATH: "/bin", TETHER_TOKEN: "secret", TETHER_URL: "u", TMUX: "x", HOME: "/h", OPENAI_API_KEY: "outside-key", AZURE_OPENAI_API_KEY: "outside-key", ANTHROPIC_API_KEY: "outside-key", CODEX_API_KEY: "outside-key" });
  expect(env).toEqual({ PATH: "/bin", HOME: "/h" });
});

test("sessions are created tagged, listed, typed into, and killed", async () => {
  expect(await tmux.list()).toEqual([]);
  expect(await tmux.running()).toBe(false);
  await tmux.create({ name: "sh-test-1", cwd: dir, argv: ["sh"], cols: 90, rows: 20, tags: { kind: "shell", project: dir, n: "1" } });
  await tmux.create({ name: "t-claude-x", cwd: dir, argv: ["sh"], tags: { kind: "tui", session: "claude:x", project: dir } });
  const list = await tmux.list();
  expect(list.map((t) => [t.name, t.kind, t.sessionId, t.projectPath, t.n])).toEqual([
    ["sh-test-1", "shell", undefined, dir, 1],
    ["t-claude-x", "tui", "claude:x", dir, undefined],
  ]);
  expect(await tmux.has("sh-test-1")).toBe(true);
  expect(await tmux.has("sh-test")).toBe(false); // exact names only

  await tmux.type("sh-test-1", "echo hel''lo $((40+2))");
  await tmux.keys("sh-test-1", "Enter");
  await until(async () => (await tmux.capture("sh-test-1")).includes("hello 42"));
  // A trailing ";" is kept (tmux would read it as a command separator).
  await tmux.type("sh-test-1", "echo semi;");
  await tmux.type("sh-test-1", " echo colon;");
  await tmux.keys("sh-test-1", "Enter");
  await until(async () => /^semi\ncolon$/m.test(await tmux.capture("sh-test-1")));
  await tmux.tag("sh-test-1", "launch", "claude:x0");
  expect((await tmux.list()).find((t) => t.name === "sh-test-1")?.launchedFor).toBe("claude:x0");
  await tmux.tag("sh-test-1", "launch", undefined);
  expect((await tmux.list()).find((t) => t.name === "sh-test-1")?.launchedFor).toBeUndefined();

  // The server is set up for a browser client.
  const p = Bun.spawn(tmux.argv("show-options", "-g", "window-size"), { stdout: "pipe" });
  expect(await new Response(p.stdout).text()).toContain("latest");

  // A shell that exits ends its session.
  await tmux.type("sh-test-1", "exit");
  await tmux.keys("sh-test-1", "Enter");
  await until(async () => !(await tmux.has("sh-test-1")));
  await tmux.kill("t-claude-x");
  expect(await tmux.list()).toEqual([]);
});

test("the server is started on its own, stays up between sessions, and looks like tmux, not like what runs in it", async () => {
  await tmux.killServer();
  const t = new Tmux({ socket: tmux.socket, wrapStart: (argv) => ["env", "INVOCATION_ID=x", "JOURNAL_STREAM=1:2", ...argv] });
  await t.create({ name: "t-claude-title", cwd: dir, argv: ["sh", "-c", "sleep 30 # claude --resume x"], tags: { kind: "tui", session: "claude:x", project: dir } });
  const pid = Bun.spawnSync(t.argv("display", "-p", "#{pid}")).stdout.toString().trim();
  const title = process.platform === "linux" ? (await Bun.file(`/proc/${pid}/cmdline`).text()).replace(/\0/g, " ") : Bun.spawnSync(["ps", "-ww", "-o", "command=", "-p", pid]).stdout.toString().trim();
  expect(title).toContain("start-server");
  expect(title).not.toContain("claude");
  // No systemd markers for the shells and TUIs it runs.
  const env = Bun.spawnSync(t.argv("show-environment", "-g")).stdout.toString();
  expect(env).not.toMatch(/^INVOCATION_ID=/m);
  expect(env).not.toMatch(/^JOURNAL_STREAM=/m);
  await t.kill("t-claude-title");
  // Still up with no session left: the next session's command is only a client.
  expect(await t.running()).toBe(true);
  expect(Bun.spawnSync(t.argv("show-options", "-gv", "exit-empty")).stdout.toString().trim()).toBe("off");
  await t.create({ name: "sh-semi-1", cwd: `${dir}`, argv: ["sh"], tags: { kind: "shell", project: `${dir};`, n: "1" } });
  expect((await t.list()).find((x) => x.name === "sh-semi-1")?.projectPath).toBe(`${dir};`);
  await t.killServer();
});

test("two sessions started at once share one server", async () => {
  await Promise.all([1, 2, 3].map((n) => tmux.create({ name: `sh-race-${n}`, cwd: dir, argv: ["sh"], tags: { kind: "shell", project: dir, n: String(n) } })));
  expect((await tmux.list()).map((t) => t.name).sort()).toEqual(["sh-race-1", "sh-race-2", "sh-race-3"]);
  for (const n of [1, 2, 3]) await tmux.kill(`sh-race-${n}`);
});

test("an option this tmux refuses is skipped and logged; the rest apply and terminals open", async () => {
  await tmux.killServer();
  const logged: string[] = [];
  SERVER_OPTIONS.push(["set", "-g", "no-such-option-tether", "1"]);
  try {
    const t = new Tmux({ socket: tmux.socket, log: (l) => logged.push(l) });
    await t.create({ name: "sh-opt-1", cwd: dir, argv: ["sh"], tags: { kind: "shell", project: dir, n: "1" } });
    expect(await t.has("sh-opt-1")).toBe(true);
    expect(logged.join("\n")).toContain("no-such-option-tether");
    expect(Bun.spawnSync(t.argv("show-options", "-gv", "window-size")).stdout.toString().trim()).toBe("latest");
    expect(Bun.spawnSync(t.argv("show-options", "-gv", "status")).stdout.toString().trim()).toBe("off");
    await t.killServer();
  } finally {
    SERVER_OPTIONS.pop();
  }
});

test("tags and typing target a session by its exact name, never a sibling by prefix", async () => {
  await tmux.create({ name: "t-claude-y-ab12", cwd: dir, argv: ["sh"], tags: { kind: "tui", session: "claude:y2", project: dir } });
  await expect(tmux.tag("t-claude-y", "launch", "claude:z")).rejects.toThrow();
  expect((await tmux.list()).find((t) => t.name === "t-claude-y-ab12")?.launchedFor).toBeUndefined();
  await tmux.type("t-claude-y-ab12", "echo pasted-$((6*7))");
  await tmux.keys("t-claude-y-ab12", "Enter");
  await until(async () => (await tmux.capture("t-claude-y-ab12")).includes("pasted-42"));
  await tmux.kill("t-claude-y-ab12");
});

test("history: the scrollback and the screen as text (the panel's Copy)", async () => {
  await tmux.create({ name: "sh-hist-1", cwd: dir, argv: ["sh"], cols: 40, rows: 5, tags: { kind: "shell", project: dir, n: "9" } });
  await tmux.type("sh-hist-1", "seq 1 200; echo LONG-$(printf 'x%.0s' $(seq 1 60))");
  await tmux.keys("sh-hist-1", "Enter");
  // The typed command itself says "LONG-": wait for the output (the 60 x's), not the echo of the command.
  await until(async () => /LONG-x{60}/.test(await tmux.history("sh-hist-1")));
  const h = await tmux.history("sh-hist-1");
  // Lines long since scrolled off the 5-row screen are there, and a wrapped line is one line.
  expect(h).toMatch(/^1$/m);
  expect(h).toMatch(/^200$/m);
  expect(h).toMatch(/LONG-x{60}/);
  expect(await tmux.capture("sh-hist-1")).not.toMatch(/^1$/m);
  expect(await tmux.historyFull("sh-hist-1")).toBe(false);
  // A small history, filled: tmux let older lines go.
  // (history-limit counts when a window is made: set on the test's own server first.)
  await (tmux as any).run(["set-option", "-g", "history-limit", "50"]);
  await tmux.create({ name: "sh-hist-2", cwd: dir, argv: ["sh"], cols: 40, rows: 5, tags: { kind: "shell", project: dir, n: "10" } });
  await tmux.type("sh-hist-2", "seq 1 500");
  await tmux.keys("sh-hist-2", "Enter");
  await until(async () => (await tmux.history("sh-hist-2")).includes("500"));
  await until(() => tmux.historyFull("sh-hist-2"));
}, 20_000);

test("leaving copy mode: keys reach the program again; outside it, nothing happens", async () => {
  await tmux.create({ name: "sh-copy-1", cwd: dir, argv: ["sh"], tags: { kind: "shell", project: dir, n: "9" } });
  const inMode = () => Bun.spawnSync(tmux.argv("display", "-p", "-t", "=sh-copy-1:", "#{pane_in_mode}")).stdout.toString().trim();
  await tmux.leaveCopyMode("sh-copy-1");
  Bun.spawnSync(tmux.argv("copy-mode", "-t", "=sh-copy-1:"));
  expect(inMode()).toBe("1");
  await tmux.leaveCopyMode("sh-copy-1");
  expect(inMode()).toBe("0");
  await tmux.kill("sh-copy-1");
});

const bytes = (s: string) => new TextEncoder().encode(s);

test("what's meant for the program, and what stays with copy mode", () => {
  for (const k of ["a", "ls -l", "\r", "\x03", "\x7f", "\t", "\x1b", "\x1b[Z", "\x1b[3~", "\x1bf", "\x1b\r", "\x1b[200~text\x1b[201~"]) expect([k, forProgram(bytes(k))]).toEqual([k, true]);
  for (const k of ["", "\x1b[A", "\x1b[B", "\x1bOA", "\x1b[5~", "\x1b[6~", "\x1b[H", "\x1b[1;5A", "\x1b[<64;1;1M", "\x1b[<0;3;4m", "\x1b[I", "\x1b[O", "\x1b[?1;2c", "\x1b[>0;276;0c", "\x1b]11;rgb:1616/1717/1a1a\x1b\\", "\x1bP>|xterm\x1b\\", "\x1b[12;40R"]) expect([k, forProgram(bytes(k))]).toEqual([k, false]);
});

test("through a real attach: a swipe moves line by line, and Tether's leave key quits copy mode ahead of the keys, never reaching the program", async () => {
  const name = "sh-test-copy";
  await tmux.create({ name, cwd: dir, argv: ["bash", "--norc"], cols: 80, rows: 24, tags: { kind: "shell", project: dir, n: "7" } });
  const pty = spawnPty(tmux.argv("attach-session", "-t", `=${name}`), { cols: 80, rows: 24, env: { ...cleanEnv(), TERM: "xterm-256color" }, onData: () => {}, onExit: () => {} });
  const show = async () => {
    const p = Bun.spawn(tmux.argv("display", "-p", "-t", `=${name}:`, "#{pane_in_mode} #{scroll_position}"), { stdout: "pipe" });
    return (await new Response(p.stdout).text()).trim();
  };
  const hist = () => tmux.history(name);
  const type = (s: string) => pty.write(bytes(s));
  try {
    await until(async () => /[$#] *$/m.test(await tmux.capture(name)));
    type("seq 1 300\r");
    await until(async () => (await tmux.capture(name)).includes("300"));
    const older = (n: number) => swipeKeys("\x1b[<64;1;1M".repeat(n));
    // Out of copy mode the leave key is nothing: the text arrives whole.
    type(`${LEAVE_KEY}echo PLAIN-$((1+1))\r`);
    await until(async () => /^PLAIN-2$/m.test(await hist()));
    // The first line enters copy mode, the others scroll one line each, sent in one write.
    type(older(1));
    await until(async () => (await show()).startsWith("1 "));
    type(older(5));
    await until(async () => (await show()) === "1 5");
    type(swipeKeys("\x1b[<65;1;1M".repeat(2)));
    await until(async () => (await show()) === "1 3");
    // Text after the leave key, in the same write and right after scrolling: it runs.
    type(`${older(2)}${LEAVE_KEY}echo SCROLLED-$((2+2))\r`);
    await until(async () => /^SCROLLED-4$/m.test(await hist()));
    expect((await show()).trim()).toBe("0");
    // A program never sees the key; one that takes the mouse gets a swipe as the wheel.
    type("printf '\\033[?1000h\\033[?1006h'; cat -v\r");
    await until(async () => (await tmux.capture(name)).includes("cat -v"));
    await Bun.sleep(100);
    type(`${older(2)}${LEAVE_KEY}x\r`);
    await until(async () => /\^\[\[<64;1;1M\^\[\[<64;1;1Mx$/m.test(await tmux.capture(name)));
    expect(await tmux.capture(name)).not.toContain("59990");
    // Esc while scrolled back: it leaves copy mode and reaches the program (it stops a Claude turn).
    type("\x04");
    type("printf '\\033[?1000l\\033[?1006l'; echo READY-$((3+3)); cat -v\r");
    await until(async () => /^READY-6$/m.test(await tmux.capture(name)));
    await Bun.sleep(100);
    type(older(3));
    await until(async () => (await show()).startsWith("1 "));
    type(`${LEAVE_KEY}\x1b`);
    type("ESC-SEEN\r");
    await until(async () => /\^\[ESC-SEEN$/m.test(await tmux.capture(name)));
    expect((await show()).trim()).toBe("0");
  } finally {
    pty.close();
    await tmux.kill(name);
  }
}, 20_000);
