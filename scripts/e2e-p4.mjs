// P4 end-to-end (Codex) against a local dev stack and the REAL shared Codex daemon, desktop (1280)
// and phone (375):
//   PLAYWRIGHT=/path/to/playwright/index.mjs node scripts/e2e-p4.mjs [step…]
// Needs a server, a dev runner (with TETHER_TMUX_SOCKET) and vite (docs/acceptance/P4.md Setup).
// Environment:
//   BASE            the web app (default http://127.0.0.1:5183)
//   RUNNER          the dev runner's id (default tether-dev-p4)
//   SCRATCH         a scratch project folder (default ~/.local/share/tether-dev-p4/projects/scratch)
//   TMUX_SOCKET     the dev runner's tmux socket (default tether-dev-p4)
//   MODEL           the Codex model (default gpt-6-luna: the cheapest the daemon lists); effort Low
//   RESTART_RUNNER  a command that restarts the dev runner (for `restart`)
//   SHOTS           where screenshots go
// Steps (in order; later ones use the session `new` makes):
//   new stream approve deny steer midturn context terminal tuiApprove tetherApprove phone subagent restart quit fresh settings
//   storedInject restartMid subOutlive subNewTurn subRestart subKill9 reviewerAuto netRoots bgStop bgNote nestedStop tuiPermissions claudeShiftTab
//   commands subMessage startConfirmed bgStored tuiReadOnly tuiSteer tuiAnswerAway folderTrust stored
// subKill9 needs KILL9_RUNNER (kill -9 the dev runner and start it again). tuiAnswerAway needs
// STOP_RUNNER and START_RUNNER. folderTrust runs a private app-server (scripts/check-codex-folder-trust.sh).
// The steps that type in Codex's TUI need SCRATCH already trusted in Codex's config: they stop otherwise.
// claudeShiftTab needs CLAUDE_SCRATCH: a folder Claude already trusts (its trust dialog is never accepted).
// It only ever creates threads in SCRATCH and only drives those. Each real turn is small.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";

const { chromium } = await import(process.env.PLAYWRIGHT ?? "/home/ubuntu/foliation/web/site/node_modules/playwright/index.mjs");
// The session's title line and its settings (Model, Effort, Mode and the source sit in the composer's
// bar, [data-testid=session-settings]); textContent there keeps a chip's name when a narrow bar hides it.
const headText = (p) => p.evaluate(() => [document.querySelector(".t-header")?.innerText ?? "", document.querySelector('[data-testid="session-settings"]')?.textContent ?? ""].join("\n"));
const BASE = process.env.BASE ?? "http://127.0.0.1:5183";
const RUNNER = process.env.RUNNER ?? "tether-dev-p4";
const SOCKET = process.env.TMUX_SOCKET ?? "tether-dev-p4";
const SHOTS = process.env.SHOTS ?? "/tmp/tether-e2e-p4";
const SCRATCH = process.env.SCRATCH ?? `${process.env.HOME}/.local/share/tether-dev-p4/projects/scratch`;
const MODEL = process.env.MODEL ?? "gpt-6-luna";
const RESTART = process.env.RESTART_RUNNER;
mkdirSync(SHOTS, { recursive: true });

const browser = await chromium.launch();
const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const phone = await browser.newContext({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });
const errors = [];
const page = async (ctx, url = BASE) => {
  const p = await ctx.newPage();
  p.on("pageerror", (e) => errors.push(String(e)));
  await p.goto(url);
  return p;
};
const shot = (p, name) => p.screenshot({ path: `${SHOTS}/${name}.png` });
const ok = (msg) => console.log(`ok  ${msg}`);
const fail = (msg) => {
  throw new Error(msg);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const noOverflow = async (p, where) => {
  const w = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (w > 1) fail(`${where}: page scrolls sideways by ${w}px`);
};
const composer = (p) => p.locator("textarea.t-input[aria-label=Message]");
const idle = (p, ms = 120_000) => p.locator('button[aria-label="Send"]').waitFor({ timeout: ms });
async function send(p, text) {
  await composer(p).fill(text);
  await composer(p).press("Enter");
}
// The turn is over: its reply is there, then Send is back (right after Enter Send still shows, and a
// message sent then would steer into the turn).
const replied = async (p, word, ms = 180_000) => {
  await p.locator(".t-msg.assistant", { hasText: word }).last().waitFor({ timeout: ms }).catch(() => {});
  await idle(p, ms);
};
const card = (p) => p.locator(".t-req").first();
const button = (scope, name) => scope.getByRole("button", { name, exact: true });
const MOD = (name) => `(performance.getEntriesByType("resource").map((e) => e.name).find((n) => n.includes("/src/${name}")) ?? "/src/${name}")`;
const scratch = (f) => `${SCRATCH}/${f}`;
const waitFile = async (f, ms = 90_000) => {
  const t = Date.now();
  while (!existsSync(scratch(f))) {
    if (Date.now() - t > ms) fail(`${f} never appeared`);
    await sleep(500);
  }
  return readFileSync(scratch(f), "utf8");
};

let session; // the session URL made in `new`
const sessionId = () => decodeURIComponent(session.split("/").pop());
const tuiName = (id = sessionId()) => `t-${id.replace(/[^A-Za-z0-9_-]/g, "-")}`;

/** The session's live state as the page has it. */
const liveState = (p) =>
  p.evaluate(async ([store, route]) => {
    const { useStore } = await import(eval(store));
    // The bar shows a session by its short link (#/l/<code>) once the code is known: resolved here.
    const { parseRoute, resolveRoute } = await import(eval(route));
    const r = resolveRoute(parseRoute(location.hash));
    const id = r.page === "session" ? r.sessionId : decodeURIComponent(location.hash.split("/").pop());
    const v = Object.entries(useStore.getState().views).find(([k]) => k.endsWith(`\u0000${id}`))?.[1];
    return v?.state ?? null;
  }, [MOD("store.ts"), MOD("route.ts")]);
const waitState = async (p, pred, what, ms = 60_000) => {
  const end = Date.now() + ms;
  let st;
  while (Date.now() < end) {
    st = await liveState(p);
    if (st && pred(st)) return st;
    await sleep(300);
  }
  fail(`${what}: state is ${JSON.stringify(st && { mode: st.mode, status: st.status, terminal: st.terminal, requests: st.requests?.length })}`);
};
/** An op straight through the page's connection. */
const rpcVia = (p, op, args) =>
  p.evaluate(
    async ([runnerId, op, args, conn]) => {
      const { rpc } = await import(eval(conn));
      try {
        return { ok: await rpc(runnerId, op, args) };
      } catch (e) {
        return { error: e.message };
      }
    },
    [RUNNER, op, args, MOD("connection.ts")],
  );
const screen = (p, key) =>
  p.evaluate((key) => {
    const t = globalThis.__tetherTerms?.get(key);
    if (!t) return null;
    const b = t.buffer.active;
    const out = [];
    for (let i = 0; i < t.rows; i++) out.push(b.getLine(b.viewportY + i)?.translateToString(true) ?? "");
    return { lines: out, cols: t.cols, rows: t.rows };
  }, key);
const waitScreen = async (p, key, re, what, ms = 60_000) => {
  const end = Date.now() + ms;
  let s;
  while (Date.now() < end) {
    s = await screen(p, key);
    if (s && re.test(s.lines.join("\n"))) return s;
    await sleep(250);
  }
  fail(`${what}: the terminal shows:\n${s?.lines.filter((l) => l.trim()).join("\n") ?? "(no terminal)"}`);
};
const tmux = (...args) => spawnSync("tmux", ["-L", SOCKET, ...args], { encoding: "utf8" });
const capture = (name = tuiName()) => tmux("capture-pane", "-p", "-t", `=${name}:`).stdout;
const waitCapture = async (re, what, ms = 60_000, name = tuiName()) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (re.test(capture(name))) return;
    await sleep(300);
  }
  fail(`${what}: tmux shows:\n${capture(name).split("\n").filter((l) => l.trim()).slice(-15).join("\n")}`);
};
/**
 * The agent's own terminal UI (P5b): ❯_ opens the panel on a project shell; the agent's entry in its
 * list ("Claude Code", "Codex") is what drives the agent from its terminal.
 */
const pickTerminal = async (p, tap = false) => {
  const chip = p.getByRole("button", { name: "Terminal", exact: true });
  if ((await chip.getAttribute("aria-pressed")) !== "true") await (tap ? chip.tap() : chip.click());
  // The panel opens on a project shell; once it's there (a click on the agent's entry while the
  // shell is still opening is taken back when it opens).
  await p.waitForFunction(() => [...(globalThis.__tetherTerms?.keys() ?? [])].some((k) => k.startsWith("sh-")), null, { timeout: 30_000 }).catch(() => {});
  const entry = p.locator(".t-term-agent");
  await (tap ? entry.tap() : entry.click());
};
const openPanel = async (p) => {
  const chip = p.getByRole("button", { name: "Terminal", exact: true });
  void chip;
  await pickTerminal(p);
  await p.locator(".t-term-panel").waitFor();
};
// Nothing here may make the daemon trust SCRATCH in Codex's config (P4.md, Folder trust; only read).
const codexConfig = `${process.env.CODEX_HOME ?? `${process.env.HOME}/.codex`}/config.toml`;
// A folder explicitly identified as already trusted by the owner needs no config inspection.
// This does not accept a trust prompt or create trust; the TUI is still checked before input.
const trustsScratch = () => process.env.TRUSTED_CODEX_PROJECT === SCRATCH || (existsSync(codexConfig) && readFileSync(codexConfig, "utf8").includes(`[projects."${SCRATCH}"]`));
const trustedBefore = trustsScratch();

const typeInTerm = async (p, text, enter = true) => {
  // In a folder it doesn't trust, Codex's TUI asks once it has resumed, a moment after its prompt is
  // drawn, and Enter there says yes and writes to the config. So no key goes to it at all.
  if (!trustsScratch()) fail(`${SCRATCH} isn't trusted in ${codexConfig}: Codex's TUI would ask (never accepted here). Trust it yourself to run the TUI steps.`);
  // Forced: on a loaded machine the terminal box can keep refitting, and it's never covered.
  await p.locator(".t-term-box").click({ force: true });
  await p.keyboard.type(text, { delay: 15 });
  if (enter) {
    await sleep(200);
    await p.keyboard.press("Enter");
  }
};
const transcriptText = (p) => p.locator(".t-scroll").innerText();
/** The messages as the page renders them (to compare devices). */
const rendered = (p) => p.locator(".t-msg").allInnerTexts();

/** A new Codex session through the dialog: cheap model, Ask first, effort Low before any turn. */
async function newCodexSession(p, { terminal = false } = {}) {
  await p.getByRole("button", { name: "New session" }).first().click();
  const runnerSelect = p.locator(".t-form select.t-select", { has: p.locator(`option[value="${RUNNER}"]`) });
  if (await runnerSelect.count()) await runnerSelect.selectOption(RUNNER);
  await p.getByRole("radio", { name: "Codex" }).click();
  await p.locator("#t-new-path").fill(SCRATCH);
  await p.waitForFunction((m) => [...document.querySelectorAll(".t-form select option")].some((o) => o.value === m), MODEL, { timeout: 30_000 });
  await p.locator(".t-form select.t-select", { has: p.locator(`option[value="${MODEL}"]`) }).selectOption(MODEL);
  await p.locator(".t-form select.t-select", { has: p.locator('option[value="untrusted"]') }).selectOption("untrusted");
  if (terminal) await p.locator(".t-check input").check();
  await shot(p, terminal ? "new-terminal-dialog" : "new-dialog");
  await button(p, "Create").click();
  await p.waitForURL(/#\/s\/.*codex/, { timeout: 60_000 });
  const url = p.url();
  const id = decodeURIComponent(url.split("/").pop());
  // Low effort before anything runs (the folder's Codex config may say otherwise).
  const r = await rpcVia(p, "setEffort", { sessionId: id, effort: "low" });
  if (r.error) fail(`setEffort: ${r.error}`);
  await waitState(p, (s) => s.effort === "low", "effort low");
  return url;
}

const helper = (...args) => execFileSync("bun", ["scripts/codex-e2e-helper.ts", ...args], { cwd: new URL("../runner/", import.meta.url).pathname, encoding: "utf8" }).trim();

/** A Codex session whose subagent outlives the turn that spawned it, on Full access, then shown Read only (undefined: the model waited). */
async function outliveSubagent(p, file) {
  rmSync(scratch(file), { force: true });
  const r = await rpcVia(p, "newSession", { harness: "codex", projectPath: SCRATCH, model: MODEL, permissionMode: "full-access" });
  if (r.error) fail(r.error);
  const id = r.ok.sessionId;
  await rpcVia(p, "setEffort", { sessionId: id, effort: "low" });
  await p.goto(`${BASE}/#/s/${encodeURIComponent(RUNNER)}/${encodeURIComponent(id)}`);
  await composer(p).waitFor({ timeout: 30_000 });
  await send(p, `Spawn exactly one subagent with your agent tool, with the task: run exactly \`sleep 50; echo sub > ${file}\` in the shell, then report done. Do NOT wait for the subagent: as soon as it is spawned, reply with just the word SPAWNED and end your turn.`);
  await waitState(p, (x) => x.status === "running", "the parent's turn", 60_000).catch(() => {});
  await waitState(p, (x) => x.status === "idle", "the parent's turn over", 180_000);
  const kids = (await rpcVia(p, "listSessions", { parentSessionId: id })).ok?.sessions ?? [];
  if (!kids.some((k) => k.status === "running")) return undefined;
  if ((await rpcVia(p, "setPermissionMode", { sessionId: id, mode: "read-only" })).error) fail("setPermissionMode");
  const st = await waitState(p, (x) => x.turnSettings?.who === "subagent" && x.turnSettings?.permissionMode === "full-access", "the subagent's note", 15_000);
  if (!st.turnSettings.looser) fail("not looser");
  if (!/A subagent still runs with Mode Full access/.test(await headText(p))) fail("the note doesn't name the subagent");
  return id;
}

/** Stop this turn stops the subagent: the note goes and its file never comes. */
async function stopsSubagent(p, file) {
  // The note is the subagent's: its button stops just it.
  await button(p.locator(".t-turn-settings"), "Stop the subagent").click();
  await waitState(p, (x) => !x.turnSettings, "the note gone once the subagent stopped", 30_000);
  await sleep(55_000);
  if (existsSync(scratch(file))) fail(`the subagent went on and wrote ${file}`);
}

const sessionUrl = (id) => `${BASE}/#/s/${encodeURIComponent(RUNNER)}/${encodeURIComponent(id)}`;

/** A live session on `mode`, Low, open in `p`. */
async function liveSession(p, mode) {
  const r = await rpcVia(p, "newSession", { harness: "codex", projectPath: SCRATCH, model: MODEL, permissionMode: mode });
  if (r.error) fail(r.error);
  const id = r.ok.sessionId;
  await rpcVia(p, "setEffort", { sessionId: id, effort: "low" });
  await p.goto(sessionUrl(id));
  await composer(p).waitFor({ timeout: 30_000 });
  return id;
}

/** The session's subagent (undefined: none showed in 90 s). */
async function runningChild(p, id, pick = (k) => k.status === "running") {
  const known = runningChild.seen ??= new Set();
  for (let i = 0; i < 180; i++) {
    const kid = ((await rpcVia(p, "listSessions", { parentSessionId: id })).ok?.sessions ?? []).find((k) => !known.has(k.id) && pick(k));
    if (kid) return known.add(kid.id), kid;
    await sleep(500);
  }
}

/** Codex's TUI open beside Tether, past the seconds it loses keys in. */
async function openTui(p, id) {
  await pickTerminal(p);
  await p.locator(".t-term-panel").waitFor();
  await waitScreen(p, id, /Ask Codex/, "Codex's TUI", 60_000);
  await sleep(3000);
}

const steps = {
  async new() {
    for (const f of ["approved.txt", "denied.txt", "tui.txt", "tether.txt", "restart.txt"]) rmSync(scratch(f), { force: true });
    const p = await page(desktop);
    session = await newCodexSession(p);
    const head = await headText(p);
    if (!/GPT-6-Luna|gpt-6-luna/i.test(head) || !/Ask first/.test(head) || !/Low/.test(head)) fail(`header: ${head}`);
    if (!(await composer(p).getAttribute("placeholder")).includes("Message")) fail("no composer");
    await p.getByText("What should Codex do?").waitFor({ timeout: 10_000 });
    await shot(p, "new-desktop");
    ok(`new Codex session (Codex picked in New session; header Model GPT-6-Luna, Effort Low, Mode Ask first): ${sessionId()}`);
    await p.close();
  },

  // Commands as Codex's own calls, and its skills, from the menu (SPEC §9 Commands). Small turns.
  async commands() {
    const p = await page(desktop, session);
    await composer(p).waitFor();
    await composer(p).pressSequentially("/com");
    await p.locator(".t-command").first().waitFor({ timeout: 20_000 });
    await shot(p, "commands-menu");
    await composer(p).fill("");
    await send(p, "/goal reply with the word mango");
    await p.getByText(/Goal met/).first().waitFor({ timeout: 90_000 });
    await idle(p);
    await send(p, "/goal clear");
    await p.getByText("Goal cleared").first().waitFor({ timeout: 10_000 });
    await idle(p);
    await send(p, "/compact");
    await p.getByText("Context compacted.").first().waitFor({ timeout: 90_000 });
    await idle(p);
    await send(p, "/review say only: nothing to review.");
    await sleep(1500);
    await idle(p, 90_000);
    await send(p, "/status");
    await p.getByText("/status needs the terminal.").first().waitFor({ timeout: 10_000 });
    await shot(p, "commands-chat");
    ok("commands: menu, /goal, /compact, /review end; /status says it needs the terminal");
    await p.close();
  },
  async stream() {
    // P1 acceptance on Codex: start on desktop, close the tab, open on the phone mid-turn and see it
    // stream; both devices show identical transcripts after the turn.
    const a = await page(desktop, session);
    await composer(a).waitFor();
    await send(a, "Count from 1 to 60, one number per line, nothing else.");
    await a.locator('button[aria-label="Stop"]').waitFor({ timeout: 30_000 });
    await a.close();
    const b = await page(phone, session);
    await waitState(b, (s) => s.status === "running", "running on the phone", 30_000).catch(() => {});
    await b.getByText("60", { exact: false }).first().waitFor({ timeout: 90_000 });
    await idle(b);
    await noOverflow(b, "phone transcript");
    await shot(b, "stream-phone");
    const d = await page(desktop, session);
    await idle(d);
    await sleep(500);
    const [x, y] = [await rendered(d), await rendered(b)];
    if (JSON.stringify(x) !== JSON.stringify(y)) fail(`transcripts differ:\n${x.join("\n---\n")}\n===\n${y.join("\n---\n")}`);
    ok(`started on desktop, tab closed, the phone picked it up and saw it finish; ${x.length} messages identical on both`);
    await b.close();
    await d.close();
  },

  async approve() {
    // P2 acceptance on Codex: a request on both devices; answered on the phone, it clears on desktop;
    // a second answer says Already answered.
    const a = await page(desktop, session);
    const b = await page(phone, session);
    await composer(a).waitFor();
    await send(a, "Use the shell to run exactly: echo approved > approved.txt   Then reply with one word: done.");
    await card(a).waitFor({ timeout: 90_000 });
    await card(b).waitFor({ timeout: 10_000 });
    const title = await card(a).locator(".t-req-title").innerText();
    if (!/Codex wants to run a command/.test(title)) fail(`request title: ${title}`);
    if (!(await card(a).innerText()).includes("echo approved > approved.txt")) fail("the card doesn't show the command");
    const [ra] = (await liveState(a)).requests;
    await shot(a, "approve-desktop");
    await shot(b, "approve-phone");
    await noOverflow(b, "phone with a request");
    await button(card(b), "Approve").tap();
    await card(a).waitFor({ state: "detached", timeout: 10_000 });
    const again = await rpcVia(a, "answerRequest", { sessionId: sessionId(), requestId: ra.id, allow: true });
    if (!/^Already answered/.test(again.error ?? "")) fail(`a second answer said: ${JSON.stringify(again)}`);
    await idle(a);
    if (!/approved/.test(await waitFile("approved.txt"))) fail("approved.txt is wrong");
    ok(`"${title}" showed on desktop and phone; approved on the phone, it cleared on desktop; a second answer: "${again.error}"; Codex ran the command`);
    await a.close();
    await b.close();
  },

  async deny() {
    const p = await page(desktop, session);
    await composer(p).waitFor();
    await send(p, "Use the shell to run exactly: echo no > denied.txt   Then reply in one short sentence.");
    await card(p).waitFor({ timeout: 90_000 });
    await button(card(p), "Deny with reason").click();
    await card(p).getByRole("textbox", { name: "Reason" }).fill("Not this one, just for now: skip it and reply with just the word UNDERSTOOD.");
    await card(p).getByRole("textbox", { name: "Reason" }).press("Enter");
    await card(p).waitFor({ state: "detached", timeout: 10_000 });
    await p.locator(".t-msg", { hasText: "Not this one, just for now" }).first().waitFor({ timeout: 30_000 });
    await idle(p, 120_000);
    if (existsSync(scratch("denied.txt"))) fail("denied.txt exists after the denial");
    if (!/UNDERSTOOD/.test(await transcriptText(p))) fail("Codex didn't read the reason");
    // A plain Deny stops the turn.
    await send(p, "Use the shell to run exactly: echo no > denied.txt");
    await card(p).waitFor({ timeout: 90_000 });
    await button(card(p), "Deny").click();
    await card(p).waitFor({ state: "detached", timeout: 10_000 });
    await idle(p, 60_000);
    if (existsSync(scratch("denied.txt"))) fail("denied.txt exists after Deny");
    ok("Deny with reason: the reason went into the turn (shown as Tether's) and Codex followed it; a plain Deny ended the turn");
    await p.close();
  },

  async steer() {
    // turn/steer: a message into the running turn (the op the P5 composer will use).
    const p = await page(desktop, session);
    await composer(p).waitFor();
    await send(p, "Use the shell to run exactly: sleep 4 && echo slept   Then reply with one short sentence.");
    await card(p).waitFor({ timeout: 90_000 });
    const r = await rpcVia(p, "steer", { sessionId: sessionId(), text: "Also end your reply with the word BANANA." });
    if (r.error) fail(`steer: ${r.error}`);
    await button(card(p), "Approve").click();
    await idle(p);
    const t = await transcriptText(p);
    const last = t.slice(t.lastIndexOf("sleep 4"));
    if (!last.includes("Also end your reply with the word BANANA.")) fail("the steer isn't in the transcript");
    if (!/BANANA\W*$/m.test(last)) fail(`the reply didn't follow the steer:\n${last}`);
    const idleSteer = await rpcVia(p, "steer", { sessionId: sessionId(), text: "x" });
    if (!/Nothing is running/.test(idleSteer.error ?? "")) fail(`steer while idle: ${JSON.stringify(idleSteer)}`);
    ok("steered into the running turn: the message shows in place and the reply follows it; steering an idle session is refused");
    await p.close();
  },

  async midturn() {
    // Codex fixes a turn's settings when it starts (capabilities.settingsApply "nextTurn"): a change
    // made mid-turn shows as counting from the next turn, with the turn's own value, and Stop offered
    // when it tightens.
    const p = await page(desktop, session);
    await composer(p).waitFor();
    if ((await rpcVia(p, "setPermissionMode", { sessionId: sessionId(), mode: "auto" })).error) fail("setPermissionMode auto");
    await send(p, "Run `sleep 12` in the shell, then reply with just: SLEPT");
    await p.locator('button[aria-label="Stop"]').waitFor({ timeout: 30_000 });
    await p.getByRole("button", { name: /^Mode:/ }).click();
    await p.getByRole("menuitemradio", { name: /Read only/ }).click();
    const note = p.locator(".t-turn-settings");
    await note.waitFor({ timeout: 15_000 });
    const head = await headText(p);
    if (!/Read only from the next turn/.test(head) || !/This turn still runs with Mode Auto/.test(head)) fail(`header mid-turn: ${head}`);
    await button(note, "Stop this turn").waitFor();
    await shot(p, "midturn-desktop");
    await idle(p, 120_000);
    await note.waitFor({ state: "detached", timeout: 10_000 });
    if (!/Mode\s*Read only/.test(await headText(p))) fail("after the turn the header isn't Read only");
    await rpcVia(p, "setPermissionMode", { sessionId: sessionId(), mode: "untrusted" });
    ok('Read only picked mid-turn shows "Read only from the next turn", "This turn still runs with Mode Auto" and Stop this turn; after the turn it is just Read only');
    await p.close();
  },

  async terminal() {
    // P3 on Codex (shared): the Terminal button opens `codex resume` beside Tether, with no handoff;
    // typing in the TUI and in Tether both work.
    const p = await page(desktop, session);
    await composer(p).waitFor();
    await pickTerminal(p);
    if (await p.locator(".t-term-ask").count()) fail("a shared terminal asked before opening");
    await p.locator(".t-term-panel").waitFor();
    await waitScreen(p, sessionId(), /Ask Codex|›/, "Codex's TUI in the panel", 60_000);
    await waitState(p, (s) => s.mode === "live" && s.terminal?.kind === "shared", "live with a shared terminal");
    const argv = tmux("display", "-p", "-t", `=${tuiName()}:`, "#{pane_start_command}").stdout;
    if (!argv.includes(`resume --remote unix:// ${sessionId().split(":")[1]}`)) fail(`TUI command: ${argv}`);
    if (await p.locator(".t-term-banner").count()) fail("a handoff banner shows for a shared terminal");
    if ((await composer(p).getAttribute("placeholder")) !== "Message") fail("the composer isn't Tether's own");
    await shot(p, "terminal-desktop");
    await noOverflow(p, "desktop with the terminal");
    // Typed in the TUI: Tether sees the turn (user message and reply).
    await typeInTerm(p, "Reply with just: FROM-TUI-OK");
    await p.locator(".t-msg", { hasText: "Reply with just: FROM-TUI-OK" }).first().waitFor({ timeout: 30_000 });
    await waitState(p, (s) => s.status === "running", "running (a turn started in the TUI)", 30_000).catch(() => {});
    await idle(p);
    await p.locator(".t-msg.assistant", { hasText: "FROM-TUI-OK" }).first().waitFor({ timeout: 30_000 });
    // Typed in Tether: the TUI shows it.
    await send(p, "Reply with just: FROM-TETHER-OK");
    await idle(p);
    await waitCapture(/FROM-TETHER-OK[\s\S]*FROM-TETHER-OK/, "the TUI shows Tether's message and the reply");
    ok(`Terminal opens Codex's TUI beside Tether (${argv.trim().split(" ").slice(1, 5).join(" ")} …), no prompt, no handoff, mode stays live; a turn typed in the TUI shows in Tether and one sent from Tether shows in the TUI`);
    await p.close();
  },

  // The context chip against the rollout's own token_count (the same report Codex's TUI reads).
  async context() {
    const p = await page(desktop, session);
    await composer(p).waitFor();
    await send(p, "Reply with just: CTX-OK");
    await replied(p, "CTX-OK");
    const chip = p.locator(".t-header .t-context-chip");
    await chip.waitFor({ timeout: 30_000 });
    const st = await waitState(p, (s) => !!s.context, "a context in the state");
    const [text, title] = [await chip.innerText(), await chip.getAttribute("title")];
    if (text !== `Context ${Math.round((st.context.used / st.context.total) * 100)}%` || !/^[\d.]+k? of [\d.]+k context$/.test(title)) fail(`chip: ${text} / ${title}`);
    const find = spawnSync("find", [`${process.env.HOME}/.codex/sessions`, "-name", `*${sessionId().split(":")[1]}.jsonl`], { encoding: "utf8" }).stdout.trim();
    const last = readFileSync(find, "utf8").split("\n").filter((l) => l.includes('"token_count"')).map((l) => JSON.parse(l).payload?.info).filter(Boolean).at(-1);
    if (st.context.used !== last.last_token_usage.total_tokens || st.context.total !== last.model_context_window) fail(`state ${JSON.stringify(st.context)}, rollout ${JSON.stringify(last)}`);
    // The plan chip, from the daemon's account/rateLimits/read: this account reports both windows.
    const plan = p.locator('[data-testid="session-settings"] .t-usage-chip');
    await plan.waitFor({ timeout: 10_000 });
    const planTitle = await plan.getAttribute("title");
    if (!/^ChatGPT plan · (5h|Week) \d+%$/.test(await plan.innerText()) || !/5-hour \d+%, resets .+ · Weekly \d+%, resets /.test(planTitle)) fail(`plan chip: ${await plan.innerText()} / ${planTitle}`);
    await shot(p, "context-desktop");
    const narrow = await page(phone, session);
    await composer(narrow).waitFor();
    await noOverflow(narrow, "phone with the context chip");
    await shot(narrow, "context-phone");
    await narrow.close();
    ok(`chip ${text} (${title}) is the rollout's last_token_usage against model_context_window; plan ${await plan.innerText()} (${planTitle})`);
    await p.close();
  },

  async tuiApprove() {
    // An approval answered in the TUI clears in Tether.
    const p = await page(desktop, session);
    await composer(p).waitFor();
    await send(p, "Use the shell to run exactly: echo tui > tui.txt   Then reply with one word: done.");
    await card(p).waitFor({ timeout: 90_000 });
    await waitCapture(/Would you like to run|Yes, proceed/, "the TUI asks too");
    await shot(p, "tui-approve-before");
    tmux("send-keys", "-t", `=${tuiName()}:`, "y");
    await card(p).waitFor({ state: "detached", timeout: 15_000 });
    await idle(p);
    if (!/tui/.test(await waitFile("tui.txt"))) fail("tui.txt is wrong");
    ok("the approval showed in Tether and in the TUI; answered in the TUI (y), it cleared in Tether and the command ran");
    await p.close();
  },

  async tetherApprove() {
    // An approval answered in Tether clears in the TUI.
    const p = await page(desktop, session);
    await composer(p).waitFor();
    await send(p, "Use the shell to run exactly: echo tether > tether.txt   Then reply with one word: done.");
    await card(p).waitFor({ timeout: 90_000 });
    await waitCapture(/Would you like to run/, "the TUI asks too");
    await button(card(p), "Approve").click();
    await card(p).waitFor({ state: "detached", timeout: 10_000 });
    await idle(p);
    const end = Date.now() + 15_000;
    while (/Would you like to run/.test(capture()) && Date.now() < end) await sleep(300);
    if (/Would you like to run/.test(capture())) fail("the TUI still asks after Tether answered");
    if (!/tether/.test(await waitFile("tether.txt"))) fail("tether.txt is wrong");
    ok("answered in Tether: the TUI's prompt went away and the command ran");
    await p.close();
  },

  async phone() {
    // The shared terminal on a phone, beside desktop.
    const d = await page(desktop, session);
    await openPanel(d);
    await waitScreen(d, sessionId(), /›/, "desktop TUI");
    const ph = await page(phone, session);
    await composer(ph).waitFor();
    await pickTerminal(ph, true);
    await ph.locator(".t-term-panel").waitFor();
    await waitScreen(ph, sessionId(), /›/, "phone TUI");
    await ph.locator(".t-keybar").waitFor();
    await noOverflow(ph, "phone terminal");
    await shot(ph, "terminal-phone");
    await button(ph.locator(".t-term-panel"), "Close terminal panel").tap();
    await composer(ph).waitFor();
    await noOverflow(ph, "phone session");
    await shot(ph, "session-phone");
    ok("the shared TUI opens full screen on the phone beside desktop's, with the key bar, and no sideways scroll");
    await ph.close();
    await d.close();
  },

  async subagent() {
    // Subagents are child threads: a child session with its own turns, linked from the parent.
    const p = await page(desktop, session);
    await composer(p).waitFor();
    // Auto: `ls` runs without asking. (In Ask first, Codex 0.165 fails a subagent's approval
    // requests at once: docs/acceptance/P4.md, known gaps.)
    if ((await rpcVia(p, "setPermissionMode", { sessionId: sessionId(), mode: "auto" })).error) fail("setPermissionMode auto");
    await waitState(p, (s) => s.permissionMode === "auto", "mode Auto");
    await send(p, "Spawn exactly one subagent with your agent tool, with the task: list the files in this folder with `ls` and report their names. Wait for it, then reply with its report in one line.");
    const childOf = () =>
      p.evaluate(async ([store, route]) => {
        const { useStore } = await import(eval(store));
        const { parseRoute, resolveRoute } = await import(eval(route));
        const r = resolveRoute(parseRoute(location.hash));
        const id = r.page === "session" ? r.sessionId : decodeURIComponent(location.hash.split("/").pop());
        const v = Object.entries(useStore.getState().views).find(([k]) => k.endsWith(`\u0000${id}`))?.[1];
        return v?.window?.messages.flatMap((m) => m.parts).find((x) => x.type === "tool" && x.childSessionId)?.childSessionId;
      }, [MOD("store.ts"), MOD("route.ts")]);
    let child;
    for (let i = 0; i < 240 && !(child = await childOf()); i++) await sleep(500);
    if (!child) fail("no subagent card linked to a child session");
    // Approvals the subagent asks for (ls is safe, but just in case) are answered here.
    while (!(await p.locator('button[aria-label="Send"]').isVisible())) {
      if (await card(p).isVisible()) await button(card(p), "Approve").click();
      await sleep(500);
    }
    const c = await page(desktop, `${BASE}/#/s/${encodeURIComponent(RUNNER)}/${encodeURIComponent(child)}`);
    await c.locator(".t-msg", { hasText: "ls" }).first().waitFor({ timeout: 30_000 });
    await shot(c, "subagent-desktop");
    const list = await rpcVia(c, "listSessions", { parentSessionId: sessionId() });
    if (!list.ok?.sessions.some((s) => s.id === child)) fail(`the subagent isn't listed under its parent: ${JSON.stringify(list)}`);
    const steerDone = await rpcVia(c, "steer", { sessionId: child, text: "x" });
    if (!/finished|Nothing is running/.test(steerDone.error ?? "")) fail(`steering a finished subagent: ${JSON.stringify(steerDone)}`);
    await rpcVia(p, "setPermissionMode", { sessionId: sessionId(), mode: "untrusted" });
    ok(`a subagent thread (${child}) is a child session: linked from the parent's card, listed under it, its own transcript shows its ls; a finished one takes no steer`);
    await c.close();
    await p.close();
  },

  async restart() {
    // A runner restart with an approval open: the thread lives on in the daemon, the runner rejoins
    // it, the daemon asks again, and answering it lets the same turn go on.
    if (!RESTART) return console.log("skip restart (set RESTART_RUNNER)");
    const p = await page(desktop, session);
    await composer(p).waitFor();
    await send(p, "Use the shell to run exactly: echo restart > restart.txt   Then reply with one word: done.");
    await card(p).waitFor({ timeout: 90_000 });
    const [before] = (await liveState(p)).requests;
    execFileSync("sh", ["-c", RESTART], { stdio: "inherit" });
    await sleep(3000);
    await card(p).waitFor({ timeout: 60_000 });
    const st = await waitState(p, (s) => s.requests.length === 1 && s.mode === "live", "the request back, live", 60_000);
    if (st.requests[0].id !== before.id) fail("the request came back with another id");
    if (/runner restarted/.test(await transcriptText(p))) fail("a cut-off notice for a turn that went on");
    await button(card(p), "Approve").click();
    await idle(p);
    if (!/restart/.test(await waitFile("restart.txt"))) fail("restart.txt is wrong");
    const t = await transcriptText(p);
    if (/From Tether|approved your request/.test(t.slice(t.lastIndexOf("echo restart")))) fail("the answer went as a message, not to the waiting turn");
    ok("runner restarted mid-approval: rejoined the thread, the same request showed again (same id), approving it let the same turn finish");
    // The TUI outlived the restart and is still shared.
    if (tmux("has-session", "-t", `=${tuiName()}`).status === 0) await waitState(p, (s) => s.terminal?.kind === "shared", "the TUI readopted", 30_000);
    await p.close();
  },

  async quit() {
    const p = await page(desktop, session);
    await openPanel(p);
    await waitScreen(p, sessionId(), /›/, "the TUI");
    await button(p.locator(".t-term-panel"), "Quit Codex").click();
    await waitState(p, (s) => !s.terminal, "no terminal after Quit Codex", 30_000);
    if (tmux("has-session", "-t", `=${tuiName()}`).status === 0) fail("the TUI's tmux session is still there");
    await send(p, "Reply with just: STILL-HERE");
    await idle(p);
    await p.locator(".t-msg.assistant", { hasText: "STILL-HERE" }).first().waitFor({ timeout: 30_000 });
    ok("Quit Codex: the TUI quit and Tether went on driving the same thread");
    await p.close();
  },

  async fresh() {
    // A new session started in the terminal: Tether makes the thread, the TUI joins it at once.
    const p = await page(desktop);
    const url = await newCodexSession(p, { terminal: true });
    const id = decodeURIComponent(url.split("/").pop());
    await p.locator(".t-term-panel").waitFor({ timeout: 30_000 });
    // Ready for input: its prompt line is drawn (Enter before that is lost).
    await waitScreen(p, id, /Ask Codex to do anything/, "the TUI on a new thread", 60_000);
    await sleep(1000);
    // Seen at the prompt before Enter (keys sent while it is still drawing can be lost).
    await typeInTerm(p, "Reply with just: FRESH-OK", false);
    await waitScreen(p, id, /FRESH-OK/, "what was typed at the TUI's prompt", 20_000);
    await sleep(300);
    await p.keyboard.press("Enter");
    await p.locator(".t-msg.assistant", { hasText: "FRESH-OK" }).first().waitFor({ timeout: 90_000 });
    await shot(p, "fresh-desktop");
    ok(`New session → Start in the terminal: the TUI joined a thread Tether made (${id}); its first turn shows in Tether`);
    tmux("kill-session", "-t", `=${tuiName(id)}`);
    await p.close();
  },

  async settings() {
    // A thread made elsewhere keeps its own settings: shown as they are, and not changed by Tether.
    const helper = (...args) => execFileSync("bun", ["scripts/codex-e2e-helper.ts", ...args], { cwd: new URL("../runner/", import.meta.url).pathname, encoding: "utf8" }).trim();
    const id = `codex:${helper("make", SCRATCH, MODEL).split("\n").pop()}`;
    const p = await page(desktop, `${BASE}/#/s/${encodeURIComponent(RUNNER)}/${encodeURIComponent(id)}`);
    await composer(p).waitFor({ timeout: 30_000 });
    const head = await headText(p);
    if (!/GPT-6-Luna/i.test(head) || !/Effort\s*Low/.test(head) || !/Read only/.test(head)) fail(`the header doesn't show the thread's own settings: ${head}`);
    await send(p, "Reply with just: KEPT");
    await idle(p);
    await p.locator(".t-msg.assistant", { hasText: "KEPT" }).first().waitFor({ timeout: 30_000 });
    const after = JSON.parse(helper("settings", id.slice(6)));
    if (after.sandbox !== "read-only" || after.approvalPolicy !== "on-request" || after.effort !== "low" || after.model !== MODEL) fail(`the thread's settings changed: ${JSON.stringify(after)}`);
    const head2 = await headText(p);
    if (!/Read only/.test(head2) || !/Effort\s*Low/.test(head2)) fail(`header after a turn: ${head2}`);
    ok(`a thread made elsewhere (GPT-6-Luna, Low, read-only) shows its own settings before anything is sent, and a turn from Tether leaves them as they were (${JSON.stringify(after)})`);
    await p.close();

    // A change made in Tether while the thread is held by another client (as Codex's TUI holds it):
    // applied after the join and confirmed, so the turn runs with it.
    const id2 = `codex:${helper("make", SCRATCH, MODEL, "workspace-write").split("\n").pop()}`;
    const holder = spawn("bun", ["scripts/codex-e2e-helper.ts", "hold", id2.slice(6), "120000"], { cwd: new URL("../runner/", import.meta.url).pathname, stdio: "ignore" });
    try {
      await sleep(2000);
      const q = await page(desktop, `${BASE}/#/s/${encodeURIComponent(RUNNER)}/${encodeURIComponent(id2)}`);
      await composer(q).waitFor({ timeout: 30_000 });
      if (!/Mode\s*Auto/.test(await headText(q))) fail("the second thread isn't Auto");
      const r = await rpcVia(q, "setPermissionMode", { sessionId: id2, mode: "read-only" });
      if (r.error) fail(r.error);
      await send(q, "Reply with just: TIGHT");
      await idle(q);
      await q.locator(".t-msg.assistant", { hasText: "TIGHT" }).first().waitFor({ timeout: 30_000 });
      const s2 = JSON.parse(helper("settings", id2.slice(6)));
      if (s2.sandbox !== "read-only") fail(`the turn ran with ${JSON.stringify(s2)}, not read-only`);
      if (!/Mode\s*Read only/.test(await headText(q))) fail("the header doesn't say Read only");
      ok(`Read only chosen in Tether while another client held the thread: applied and confirmed before the turn, which ran read-only (${JSON.stringify(s2)})`);
      await q.close();
    } finally {
      holder.kill();
    }
  },

  async storedInject() {
    // A send to a stored session whose thread runs a turn another client started (review 5, M1):
    // refused as busy, with that turn's own settings shown, never slipped into it.
    if (!RESTART) return console.log("skip storedInject (set RESTART_RUNNER)");
    rmSync(scratch("inj.txt"), { force: true });
    const p = await page(desktop);
    const r = await rpcVia(p, "newSession", { harness: "codex", projectPath: SCRATCH, model: MODEL, permissionMode: "full-access" });
    if (r.error) fail(r.error);
    const id = r.ok.sessionId;
    await rpcVia(p, "setEffort", { sessionId: id, effort: "low" });
    await p.goto(`${BASE}/#/s/${encodeURIComponent(RUNNER)}/${encodeURIComponent(id)}`);
    await composer(p).waitFor({ timeout: 30_000 });
    await send(p, "Reply with just: READY");
    await idle(p);
    // Truly over (so the restart leaves it stored, not rejoined): the send below must find the turn.
    await waitState(p, (x) => x.status === "idle", "idle after READY", 60_000);
    await sleep(2000);
    await p.close();
    execFileSync("sh", ["-c", RESTART], { stdio: "inherit" });
    const other = spawn("bun", ["scripts/codex-e2e-helper.ts", "turn", id.slice(6), "Use the shell to run exactly: sleep 30   Then reply with one word: slept."], { cwd: new URL("../runner/", import.meta.url).pathname, stdio: "ignore" });
    try {
      await sleep(12_000);
      const q = await page(desktop, `${BASE}/#/s/${encodeURIComponent(RUNNER)}/${encodeURIComponent(id)}`);
      await composer(q).waitFor({ timeout: 60_000 });
      if ((await rpcVia(q, "setPermissionMode", { sessionId: id, mode: "read-only" })).error) fail("setPermissionMode");
      const sent = await rpcVia(q, "send", { sessionId: id, text: "Also run exactly: echo inj > inj.txt   then reply INJ." });
      // Refused as busy: "still working on a turn started elsewhere" when the send found the turn on
      // joining, plain "still working" when Tether was already on the thread and saw it start.
      if (!/still working/.test(sent.error ?? "")) fail(`the send wasn't refused: ${JSON.stringify(sent)}`);
      console.log(`    (refused: ${sent.error})`);
      const st = await waitState(q, (x) => x.status === "running" && x.turnSettings?.permissionMode === "full-access", "running, with the turn's own mode shown", 30_000);
      if (!st.turnSettings.looser) fail("not marked as running looser");
      const head = await headText(q);
      if (!/Read only from the next turn/.test(head) || !/This turn still runs with Mode Full access/.test(head)) fail(`header: ${head}`);
      await button(q.locator(".t-turn-settings"), "Stop this turn").waitFor();
      await idle(q, 120_000);
      await sleep(1500);
      if (existsSync(scratch("inj.txt"))) fail("inj.txt was written");
      ok("a send to a stored session whose thread runs another client's turn is refused as busy; that turn's Full access shows beside Read only, with Stop; nothing slipped into it");
      await q.close();
    } finally {
      other.kill();
    }
  },

  async restartMid() {
    // A runner restart mid-turn keeps the note (review 5, I1): rebuilt from the turn's turn_context.
    if (!RESTART) return console.log("skip restartMid (set RESTART_RUNNER)");
    const p = await page(desktop);
    const r = await rpcVia(p, "newSession", { harness: "codex", projectPath: SCRATCH, model: MODEL, permissionMode: "full-access" });
    if (r.error) fail(r.error);
    const id = r.ok.sessionId;
    await rpcVia(p, "setEffort", { sessionId: id, effort: "low" });
    await p.goto(`${BASE}/#/s/${encodeURIComponent(RUNNER)}/${encodeURIComponent(id)}`);
    await composer(p).waitFor({ timeout: 30_000 });
    await send(p, "Use the shell to run exactly this one command: sleep 25   Then reply with one word: done.");
    await p.locator(".t-msg", { hasText: "sleep 25" }).first().waitFor({ timeout: 90_000 });
    if ((await rpcVia(p, "setPermissionMode", { sessionId: id, mode: "read-only" })).error) fail("setPermissionMode");
    await waitState(p, (x) => x.turnSettings?.permissionMode === "full-access", "the note before the restart", 15_000);
    await p.close();
    execFileSync("sh", ["-c", RESTART], { stdio: "inherit" });
    const q = await page(desktop, `${BASE}/#/s/${encodeURIComponent(RUNNER)}/${encodeURIComponent(id)}`);
    await composer(q).waitFor({ timeout: 60_000 });
    const st = await waitState(q, (x) => x.status === "running" && x.turnSettings?.permissionMode === "full-access" && x.permissionMode === "read-only", "the note after the restart", 45_000);
    if (!st.turnSettings.looser) fail("not marked looser after the restart");
    await idle(q, 120_000);
    await waitState(q, (x) => !x.turnSettings, "the note gone after the turn", 15_000);
    ok("restarted mid-turn: rejoined, and the turn's own Full access still shows beside Read only until it ends");
    await q.close();
  },

  async claudeShiftTab() {
    // Claude's handoff TUI: a mode picked there (Shift+Tab) shows in Tether at its next hook (review 5,
    // I3); Tether's own settings are refused while it drives; the model says "Set in the terminal".
    const CL = process.env.CLAUDE_SCRATCH;
    if (!CL) return console.log("skip claudeShiftTab (set CLAUDE_SCRATCH to a folder Claude already trusts)");
    const p = await page(desktop);
    const r = await rpcVia(p, "newSession", { harness: "claude", projectPath: CL, model: "haiku", effort: "low", permissionMode: "default", terminal: true });
    if (r.error) fail(r.error);
    const id = r.ok.sessionId;
    await p.goto(`${BASE}/#/s/${encodeURIComponent(RUNNER)}/${encodeURIComponent(id)}`);
    await waitState(p, (s) => s.mode === "terminal", "terminal mode", 60_000);
    const name = tuiName(id);
    const end = Date.now() + 60_000;
    while (Date.now() < end) {
      const c = capture(name);
      if (/trust this folder|Yes, I trust/i.test(c)) {
        tmux("kill-session", "-t", `=${name}`);
        fail("Claude asks to trust the folder: use a folder it already trusts (never accepted here)");
      }
      if (/shift\+tab|\? for shortcuts/i.test(c)) break;
      await sleep(500);
    }
    tmux("send-keys", "-t", `=${name}:`, "BTab");
    await waitCapture(/accept edits on/i, "the TUI in accept edits", 15_000, name);
    tmux("send-keys", "-t", `=${name}:`, "-l", "Reply with just: OK");
    await sleep(500);
    tmux("send-keys", "-t", `=${name}:`, "Enter");
    await waitState(p, (s) => s.permissionMode === "acceptEdits", "accept edits from the TUI's hook", 60_000);
    const head = await headText(p);
    if (!/Accept edits/.test(head) || !/Set in the terminal/.test(head)) fail(`header: ${head}`);
    const refused = await rpcVia(p, "setPermissionMode", { sessionId: id, mode: "plan" });
    if (!/is open in the terminal/.test(refused.error ?? "")) fail(`not refused: ${JSON.stringify(refused)}`);
    await shot(p, "claude-shifttab");
    ok("Shift+Tab in Claude's TUI shows as Accept edits in Tether (from its hook), the model as Set in the terminal, and Tether's own change is refused while it drives");
    tmux("kill-session", "-t", `=${name}`);
    await p.close();
  },

  async subOutlive() {
    // A subagent that outlives its parent's turn keeps the turn's settings (review 5, I2): the note
    // ("A subagent still runs with …") and Stop stay while it runs, and Stop stops it too.
    const p = await page(desktop);
    const id = await outliveSubagent(p, "sub.txt");
    if (!id) return console.log("skip subOutlive: the model waited for its subagent (nothing outlived the turn)"), await p.close();
    await stopsSubagent(p, "sub.txt");
    ok("a subagent outliving its parent's turn keeps its note and Stop; Stop stopped it before it wrote");
    await p.close();
  },

  async subNewTurn() {
    // A new turn (a queue drain, a ! command's output, a message) while a subagent outlives the
    // last one (review 6, I1): the subagent's own entry stays, whatever the new turn runs with.
    const p = await page(desktop);
    const id = await outliveSubagent(p, "sub2.txt");
    if (!id) return console.log("skip subNewTurn: nothing outlived the turn"), await p.close();
    await send(p, "Reply with just: SECOND");
    await p.locator(".t-msg.assistant", { hasText: "SECOND" }).first().waitFor({ timeout: 90_000 });
    const st = await liveState(p);
    if (st.turnSettings?.who !== "subagent" || st.turnSettings?.permissionMode !== "full-access") fail(`the subagent's note is gone after a new turn: ${JSON.stringify(st.turnSettings)}`);
    await stopsSubagent(p, "sub2.txt");
    ok("a new turn while a subagent outlives the last one: the subagent's Full access note and Stop stay; Stop stopped it");
    await p.close();
  },

  async subKill9() {
    // subRestart with kill -9 on the runner (review 7): nothing gets to save on the way out.
    if (!process.env.KILL9_RUNNER) return console.log("skip subKill9 (set KILL9_RUNNER)");
    return steps.subRestart(process.env.KILL9_RUNNER);
  },

  async netRoots() {
    // A sandbox with network and an extra writable root, set by another client (review 7, M2):
    // Custom, with the note and Stop while a turn runs with it; Auto from Tether turns them off.
    const WR = process.env.WRITABLE_ROOT ?? `${SCRATCH}-wr`;
    mkdirSync(WR, { recursive: true });
    rmSync(`${WR}/wr.txt`, { force: true });
    const p = await page(desktop);
    const r = await rpcVia(p, "newSession", { harness: "codex", projectPath: SCRATCH, model: MODEL, permissionMode: "auto" });
    if (r.error) fail(r.error);
    const id = r.ok.sessionId;
    await rpcVia(p, "setEffort", { sessionId: id, effort: "low" });
    await p.goto(`${BASE}/#/s/${encodeURIComponent(RUNNER)}/${encodeURIComponent(id)}`);
    await composer(p).waitFor({ timeout: 30_000 });
    await send(p, "Reply with just: OK");
    await idle(p);
    helper("set", id.slice(6), JSON.stringify({ sandboxPolicy: { type: "workspaceWrite", writableRoots: [WR], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false } }));
    await waitState(p, (x) => x.permissionMode === "custom", "Custom shown", 15_000);
    const other = spawn("bun", ["scripts/codex-e2e-helper.ts", "turn", id.slice(6), `Use the shell to run exactly: sleep 8; echo wr > ${WR}/wr.txt   Then reply with one word: done.`], { cwd: new URL("../runner/", import.meta.url).pathname, stdio: "ignore" });
    try {
      const st = await waitState(p, (x) => x.turnSettings?.permissionMode === "custom" && x.turnSettings.looser, "the note for a turn running Custom", 45_000);
      void st;
      await button(p.locator(".t-turn-settings"), "Stop this turn").waitFor();
      await idle(p, 120_000);
    } finally {
      other.kill();
    }
    if ((await rpcVia(p, "setPermissionMode", { sessionId: id, mode: "auto" })).error) fail("setPermissionMode auto");
    await waitState(p, (x) => x.permissionMode === "auto", "plain Auto again", 15_000);
    rmSync(WR, { recursive: true, force: true });
    ok("network and an extra writable root set elsewhere show as Custom, with the note and Stop while a turn runs with them; Auto from Tether turns them off");
    await p.close();
  },

  async bgStop() {
    // Stop ends only what its own turn left running (review 7, I1): a dev server from an earlier
    // turn goes on.
    const PORT = Number(process.env.BG_PORT ?? 18798);
    const curl = () => spawnSync("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "2", `http://127.0.0.1:${PORT}/`], { encoding: "utf8" }).stdout;
    if (curl() !== "000") fail(`port ${PORT} is busy`);
    const p = await page(desktop);
    const r = await rpcVia(p, "newSession", { harness: "codex", projectPath: SCRATCH, model: MODEL, permissionMode: "full-access" });
    if (r.error) fail(r.error);
    const id = r.ok.sessionId;
    await rpcVia(p, "setEffort", { sessionId: id, effort: "low" });
    await p.goto(`${BASE}/#/s/${encodeURIComponent(RUNNER)}/${encodeURIComponent(id)}`);
    await composer(p).waitFor({ timeout: 30_000 });
    try {
      await send(p, `Use your shell tool to run exactly this command: python3 -m http.server ${PORT} --bind 127.0.0.1   It serves forever: do not wait for it to finish and do not stop it. Leave it running in the background, then reply with just: STARTED`);
      await replied(p, "STARTED");
      for (let i = 0; i < 20 && curl() !== "200"; i++) await sleep(500);
      if (curl() !== "200") return console.log("skip bgStop: the model didn't leave the server running"), await p.close();
      await send(p, "Use the shell to run exactly: sleep 30   Then reply with one word: done.");
      await waitState(p, (x) => x.status === "running", "the second turn", 30_000);
      await sleep(6000);
      await rpcVia(p, "interrupt", { sessionId: id });
      await waitState(p, (x) => x.status === "idle", "idle after Stop", 30_000);
      await sleep(3000);
      if (curl() !== "200") fail("Stop ended the dev server an earlier turn started");
      ok("Stop on a later turn left the dev server the earlier turn started running");
    } finally {
      const pids = spawnSync("sh", ["-c", `ss -ltnp | grep ':${PORT} ' | grep -o 'pid=[0-9]*' | cut -d= -f2`], { encoding: "utf8" }).stdout.trim();
      for (const x of pids.split("\n").filter(Boolean)) spawnSync("kill", [x]);
      await p.close();
    }
  },

  async nestedStop() {
    // A nested subagent (review 8, M1): Stop reaches it through the main session's driver, whether
    // pressed on it or as the main Stop; nothing it was running goes on.
    const p = await page(desktop);
    const r = await rpcVia(p, "newSession", { harness: "codex", projectPath: SCRATCH, model: MODEL, permissionMode: "full-access" });
    if (r.error) fail(r.error);
    const id = r.ok.sessionId;
    await rpcVia(p, "setEffort", { sessionId: id, effort: "low" });
    await p.goto(`${BASE}/#/s/${encodeURIComponent(RUNNER)}/${encodeURIComponent(id)}`);
    await composer(p).waitFor({ timeout: 30_000 });
    const deepest = async () => {
      const kids = async (x) => (await rpcVia(p, "listSessions", { parentSessionId: x })).ok?.sessions ?? [];
      for (const m of await kids(id)) for (const n of await kids(m.id)) if (n.status === "running") return n.id;
    };
    const waitDeep = async () => {
      for (let i = 0; i < 120; i++) {
        const d = await deepest();
        if (d) return d;
        await sleep(1000);
      }
    };
    const task = (f) => `Spawn one subagent. Its task: spawn your own subagent (a nested one) whose task is to run in the shell exactly: sleep 40; echo nest > ${f}   Then you (the middle subagent) reply done without waiting for it.`;
    const f1 = "nest1.txt";
    const f2 = "nest2.txt";
    rmSync(scratch(f1), { force: true });
    rmSync(scratch(f2), { force: true });
    await send(p, `${task(f1)} You, the main agent, do not wait for your subagent either: as soon as it is spawned reply with just the word SPAWNED and end your turn.`);
    const deep = await waitDeep();
    if (!deep) return console.log("skip nestedStop: the model didn't nest a subagent"), await p.close();
    if ((await rpcVia(p, "interrupt", { sessionId: deep })).error) fail("Stop on a nested subagent");
    await sleep(45_000);
    if (existsSync(scratch(f1))) fail("Stop on the nested subagent did nothing: its command went on");
    await idle(p, 60_000);
    // The main Stop, with the turn still going.
    await send(p, `${task(f2)} You, the main agent, wait for your subagent to finish before you reply.`);
    if (!(await waitDeep())) return console.log("skip nestedStop's main Stop: the model didn't nest a subagent"), await p.close();
    await rpcVia(p, "interrupt", { sessionId: id });
    await sleep(45_000);
    if (existsSync(scratch(f2))) fail("the main Stop didn't reach the nested subagent");
    ok("Stop on a nested subagent stopped it, through the main session's driver, and the main Stop reaches nested subagents too");
    await p.close();
  },

  async bgNote() {
    // A command left in a background terminal keeps its turn's settings (review 8, M2): after
    // tightening, one note and Stop for it, found again after a restart; Stop ends exactly it.
    const PORT = Number(process.env.BG_PORT ?? 18798) + 1;
    const curl = () => spawnSync("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "2", `http://127.0.0.1:${PORT}/`], { encoding: "utf8" }).stdout;
    if (curl() !== "000") fail(`port ${PORT} is busy`);
    const p = await page(desktop);
    const r = await rpcVia(p, "newSession", { harness: "codex", projectPath: SCRATCH, model: MODEL, permissionMode: "full-access" });
    if (r.error) fail(r.error);
    const id = r.ok.sessionId;
    await rpcVia(p, "setEffort", { sessionId: id, effort: "low" });
    await p.goto(`${BASE}/#/s/${encodeURIComponent(RUNNER)}/${encodeURIComponent(id)}`);
    await composer(p).waitFor({ timeout: 30_000 });
    let q = p;
    try {
      await send(p, `Use your shell tool to run exactly this command: python3 -m http.server ${PORT} --bind 127.0.0.1   It serves forever: do not wait for it to finish and do not stop it. Leave it running in the background, then reply with just: STARTED`);
      await replied(p, "STARTED");
      for (let i = 0; i < 20 && curl() !== "200"; i++) await sleep(500);
      if (curl() !== "200") return console.log("skip bgNote: the model didn't leave the server running");
      if (await p.locator(".t-turn-settings").count()) fail("a note while the command runs as shown");
      if ((await rpcVia(p, "setPermissionMode", { sessionId: id, mode: "read-only" })).error) fail("setPermissionMode");
      await waitState(p, (x) => x.turnSettings?.who === "background" && x.turnSettings.permissionMode === "full-access" && x.turnSettings.looser && x.turnSettings.count === 1, "the background command's note", 15_000);
      if (!/A background command still runs with Mode Full access/.test(await headText(p))) fail("the note doesn't speak of the command");
      await shot(p, "bg-note");
      // A later, tighter turn polling it must not pass for the turn that started it (review 9, I3).
      await send(p, "Using your write_stdin tool on the session that is running the python http.server (the session id you were given), send empty input to poll it, do not start anything new, then reply with just: POLLED");
      await replied(p, "POLLED");
      if (RESTART) {
        await p.close();
        execFileSync("sh", ["-c", RESTART], { stdio: "inherit" });
        q = await page(desktop, `${BASE}/#/s/${encodeURIComponent(RUNNER)}/${encodeURIComponent(id)}`);
        await composer(q).waitFor({ timeout: 60_000 });
        await waitState(q, (x) => x.turnSettings?.who === "background" && x.turnSettings.looser, "the note after a restart", 45_000);
      }
      if (curl() !== "200") fail("the command ended by itself");
      await button(q.locator(".t-turn-settings"), "Stop the command").click();
      await waitState(q, (x) => !x.turnSettings, "the note gone", 30_000);
      await sleep(1000);
      if (curl() === "200") fail("Stop the command left it running");
      ok("a dev server left from a Full access turn: after tightening, one note and Stop the command (found again after a restart); Stop ended it");
    } finally {
      const pids = spawnSync("sh", ["-c", `ss -ltnp | grep ':${PORT} ' | grep -o 'pid=[0-9]*' | cut -d= -f2`], { encoding: "utf8" }).stdout.trim();
      for (const x of pids.split("\n").filter(Boolean)) spawnSync("kill", [x]);
      await q.close().catch(() => {});
    }
  },

  async tuiPermissions() {
    // The TUI's /permissions sets a built-in permission profile (review 8, I1): shown as the preset,
    // not Custom. Only Read Only and Ask for approval are picked (session settings, nothing saved).
    const p = await page(desktop);
    const r = await rpcVia(p, "newSession", { harness: "codex", projectPath: SCRATCH, model: MODEL, permissionMode: "auto" });
    if (r.error) fail(r.error);
    const id = r.ok.sessionId;
    await rpcVia(p, "setEffort", { sessionId: id, effort: "low" });
    await p.goto(`${BASE}/#/s/${encodeURIComponent(RUNNER)}/${encodeURIComponent(id)}`);
    await composer(p).waitFor({ timeout: 30_000 });
    await send(p, "Reply with just: OK");
    await replied(p, "OK");
    await pickTerminal(p);
    await p.locator(".t-term-panel").waitFor();
    await waitScreen(p, id, /Ask Codex/, "Codex's TUI", 60_000);
    // Codex's TUI loses keys in its first seconds.
    await sleep(3000);
    const pickIn = async (label) => {
      await typeInTerm(p, "/permissions", false);
      await sleep(600);
      await p.keyboard.press("Enter");
      await waitScreen(p, id, /Update Model Permissions/, "the permissions menu", 15_000);
      // Checked after each press, the last one too; a press it lost is simply made again.
      const onIt = async () => (await screen(p, id)).lines.some((l) => l.includes(`›`) && l.includes(label));
      for (let i = 0; i < 10 && !(await onIt()); i++) {
        await p.keyboard.press("ArrowDown");
        await sleep(300);
      }
      if (!(await onIt())) fail(`the cursor never reached ${label}:\n${(await screen(p, id)).lines.filter((l) => l.trim()).join("\n")}`);
      await p.keyboard.press("Enter");
      await sleep(1500);
      console.log(`after ${label}:\n${(await screen(p, id)).lines.filter((l) => l.trim()).slice(-6).join("\n")}`);
    };
    const shows = async (mode, what) => {
      await waitState(p, (x) => x.permissionMode === mode, what, 15_000).catch(async (e) => {
        console.log("permissionMode:", await headText(p));
        throw e;
      });
    };
    await pickIn("Read Only");
    await shows("read-only", "Read only shown (not Custom)");
    await pickIn("Ask for approval");
    await shows("auto", "Auto shown (not Custom)");
    ok("/permissions in the TUI: Read Only and Ask for approval show as Read only and Auto, not Custom");
    tmux("kill-session", "-t", `=${tuiName(id)}`);
    await p.close();
  },

  async subRestart(restartWith = RESTART) {
    // A runner restart while a subagent outlives its parent's turn (review 6, I2): rejoined, the
    // subagent found again with its own settings, still running, with the note and Stop.
    if (!restartWith) return console.log("skip subRestart (set RESTART_RUNNER)");
    const p = await page(desktop);
    const id = await outliveSubagent(p, "sub3.txt");
    if (!id) return console.log("skip subRestart: nothing outlived the turn"), await p.close();
    await p.close();
    execFileSync("sh", ["-c", restartWith], { stdio: "inherit" });
    const q = await page(desktop, `${BASE}/#/s/${encodeURIComponent(RUNNER)}/${encodeURIComponent(id)}`);
    await composer(q).waitFor({ timeout: 60_000 });
    await waitState(q, (x) => x.turnSettings?.who === "subagent" && x.turnSettings?.looser, "the subagent's note after the restart", 45_000);
    await stopsSubagent(q, "sub3.txt");
    ok("restarted while a subagent outlived its turn: found again with its own Full access, note and Stop shown; Stop stopped it");
    await q.close();
  },

  async reviewerAuto() {
    // "Approve for me" (approvalsReviewer auto_review) set by another client (review 6, M1): shown as
    // part of the mode; picking a mode in Tether puts approvals back with you, and asks come as cards.
    rmSync(scratch("rev.txt"), { force: true });
    const p = await page(desktop);
    const r = await rpcVia(p, "newSession", { harness: "codex", projectPath: SCRATCH, model: MODEL, permissionMode: "auto" });
    if (r.error) fail(r.error);
    const id = r.ok.sessionId;
    await rpcVia(p, "setEffort", { sessionId: id, effort: "low" });
    await p.goto(`${BASE}/#/s/${encodeURIComponent(RUNNER)}/${encodeURIComponent(id)}`);
    await composer(p).waitFor({ timeout: 30_000 });
    await send(p, "Reply with just: R0");
    await replied(p, "R0");
    helper("set", id.slice(6), JSON.stringify({ approvalsReviewer: "auto_review" }));
    await waitState(p, (x) => x.permissionMode === "auto@codex-reviews", "Approve for me shown", 15_000);
    if (!/Auto \(Codex reviews\)/.test(await headText(p))) fail("the header doesn't say Codex reviews");
    if ((await rpcVia(p, "setPermissionMode", { sessionId: id, mode: "untrusted" })).error) fail("setPermissionMode");
    await send(p, "Use the shell to run exactly: echo rev > rev.txt   Then reply with one word: done.");
    await card(p).waitFor({ timeout: 90_000 });
    await button(card(p), "Deny").click();
    await idle(p, 60_000);
    if (existsSync(scratch("rev.txt"))) fail("rev.txt was written");
    ok('"Approve for me" set elsewhere shows as "Auto (Codex reviews)"; Ask first picked in Tether brought approvals back: the command asked, and was denied');
    await p.close();
  },

  async folderTrust() {
    // A private app-server with its own CODEX_HOME: a new session must write no folder trust, with a
    // control that a writable thread/start does (P4.md, Folder trust). Never the user's daemon.
    const r = spawnSync("sh", [new URL("./check-codex-folder-trust.sh", import.meta.url).pathname], { encoding: "utf8", timeout: 120_000 });
    if (r.status !== 0) fail(`check-codex-folder-trust.sh: ${r.stdout}${r.stderr}`);
    ok(r.stdout.trim().split("\n").map((l) => l.replace(/^ok\s+/, "")).join("; "));
  },

  async subMessage() {
    // A subagent takes no input of its own (Codex refuses it): a message from its view goes through
    // the main agent, which passes it on (E3). Its approval's card offers no reason.
    const p = await page(desktop);
    const id = await liveSession(p, "auto");
    await send(p, "Spawn exactly one subagent with your agent tool, with the task: run exactly `sleep 35` in the shell, then write your final report in one sentence. Wait for it, then reply with its report in one line.");
    const kid = await runningChild(p, id);
    if (!kid) return console.log("skip subMessage: no subagent ran"), await p.close();
    const c = await page(desktop, sessionUrl(kid.id));
    await composer(c).waitFor({ timeout: 30_000 });
    await sleep(3000);
    await send(c, "End your report with the word KIWI.");
    const mine = c.locator(".t-msg", { hasText: "End your report with the word KIWI." }).first();
    await mine.waitFor({ timeout: 15_000 });
    await c.getByText("Sent via the main agent").waitFor({ timeout: 45_000 });
    await idle(p, 120_000);
    if (!/KIWI/.test(await transcriptText(p))) fail("the subagent's report doesn't follow the message");
    if (/direct app-server input/.test(await c.locator("body").innerText())) fail("the raw error shows");
    ok("a message from a running subagent's view went through the main agent: shown as yours, Sent via the main agent, and the subagent followed it");
    await c.close();
    // A subagent's request: Deny and Approve, no reason (it couldn't reach the subagent).
    rmSync(scratch("subdeny.txt"), { force: true });
    if ((await rpcVia(p, "setPermissionMode", { sessionId: id, mode: "read-only" })).error) fail("setPermissionMode");
    await waitState(p, (x) => x.permissionMode === "read-only", "Read only", 15_000);
    await send(p, "Spawn exactly one new subagent (not the earlier one) with your agent tool, with the task: the folder is read-only, so call your shell tool with sandbox_permissions set to require_escalated (and a one-line justification) to run exactly: echo x > subdeny.txt   Do not try it inside the sandbox first. Then report what happened. Wait for it, then reply with its report in one line.");
    const asking = await runningChild(p, id, (k) => k.status !== "idle");
    if (!asking) return console.log("skip subMessage's card: no subagent ran"), await p.close();
    const d = await page(desktop, sessionUrl(asking.id));
    await card(d).waitFor({ timeout: 90_000 }).catch(() => {});
    if (await card(d).count()) {
      await button(card(d), "Deny").waitFor();
      if (await button(card(d), "Deny with reason").count()) fail("a subagent's card offers a reason");
      await button(card(d), "Deny").click();
      ok("a subagent's request offers Approve and Deny, no reason");
    } else console.log("skip subMessage's card: the subagent didn't ask");
    await idle(p, 120_000);
    if (existsSync(scratch("subdeny.txt"))) fail("subdeny.txt was written");
    await d.close();
    await p.close();
  },

  async startConfirmed() {
    // A mode tightened before the first turn stays tight through a resume (review 9, M2).
    if (!RESTART) return console.log("skip startConfirmed (set RESTART_RUNNER)");
    const p = await page(desktop);
    await sleep(1000);
    const r = await rpcVia(p, "newSession", { harness: "codex", projectPath: SCRATCH, model: MODEL, permissionMode: "full-access", terminal: true });
    if (r.error) fail(r.error);
    const id = r.ok.sessionId;
    await p.goto(sessionUrl(id));
    await waitState(p, (s) => s.terminal?.kind === "shared" && s.permissionMode === "full-access", "the TUI, on Full access", 30_000);
    if ((await rpcVia(p, "setPermissionMode", { sessionId: id, mode: "read-only" })).error) fail("setPermissionMode");
    await waitState(p, (s) => s.permissionMode === "read-only", "Read only", 15_000);
    await sleep(1500);
    await p.close();
    execFileSync("sh", ["-c", RESTART], { stdio: "inherit" });
    await sleep(3000);
    const q = await page(desktop, sessionUrl(id));
    await composer(q).waitFor({ timeout: 60_000 });
    await sleep(6000);
    if ((await liveState(q)).permissionMode !== "read-only") fail(`after the restart the mode is ${(await liveState(q)).permissionMode}`);
    ok("New session on Full access, Start in the terminal, Mode Read only, runner restart: still Read only");
    tmux("kill-session", "-t", `=${tuiName(id)}`);
    await q.close();
  },

  async bgStored() {
    // Tightening a stored session looks for what it left running, with no turn (review 9, I4).
    if (!RESTART) return console.log("skip bgStored (set RESTART_RUNNER)");
    const PORT = Number(process.env.BG_PORT ?? 18798) + 2;
    const curl = () => spawnSync("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "2", `http://127.0.0.1:${PORT}/`], { encoding: "utf8" }).stdout;
    if (curl() !== "000") fail(`port ${PORT} is busy`);
    const p = await page(desktop);
    let q = p;
    try {
      const id = await liveSession(p, "full-access");
      await send(p, `Use your shell tool to run exactly this command: python3 -m http.server ${PORT} --bind 127.0.0.1   It serves forever: do not wait for it to finish and do not stop it. Leave it running in the background, then reply with just: STARTED`);
      await replied(p, "STARTED");
      for (let i = 0; i < 20 && curl() !== "200"; i++) await sleep(500);
      if (curl() !== "200") return console.log("skip bgStored: the model didn't leave the server running");
      await waitState(p, (x) => x.status === "idle", "idle", 30_000);
      await sleep(2000);
      await p.close();
      execFileSync("sh", ["-c", RESTART], { stdio: "inherit" });
      q = await page(desktop, sessionUrl(id));
      await composer(q).waitFor({ timeout: 60_000 });
      await waitState(q, (x) => x.mode === "stored", "stored after the restart", 30_000);
      const turns = (await rendered(q)).length;
      if ((await rpcVia(q, "setPermissionMode", { sessionId: id, mode: "read-only" })).error) fail("setPermissionMode");
      const st = await waitState(q, (x) => x.turnSettings?.who === "background" && x.turnSettings.looser, "the note on a stored session", 30_000);
      if (st.status !== "idle" || (await rendered(q)).length !== turns) fail("a turn started");
      await button(q.locator(".t-turn-settings"), "Stop the command").click();
      await waitState(q, (x) => !x.turnSettings, "the note gone", 30_000);
      ok("a stored session tightened with a dev server still up: joined with no turn, one note and Stop the command; Stop ended it");
    } finally {
      const pids = spawnSync("sh", ["-c", `ss -ltnp | grep ':${PORT} ' | grep -o 'pid=[0-9]*' | cut -d= -f2`], { encoding: "utf8" }).stdout.trim();
      for (const x of pids.split("\n").filter(Boolean)) spawnSync("kill", [x]);
      await q.close().catch(() => {});
    }
  },

  async tuiReadOnly() {
    // G7b: a mode set in Tether holds for a turn typed in the TUI.
    rmSync(scratch("tui-ro.txt"), { force: true });
    const p = await page(desktop);
    const id = await liveSession(p, "auto");
    await send(p, "Reply with just: OK");
    await replied(p, "OK");
    await openTui(p, id);
    if ((await rpcVia(p, "setPermissionMode", { sessionId: id, mode: "read-only" })).error) fail("setPermissionMode");
    await waitState(p, (x) => x.permissionMode === "read-only", "Read only", 15_000);
    await sleep(1000);
    // Luna can answer "done" without calling a tool. Retry that model no-op, while still
    // requiring the real approval card and proving that no write happened before Deny.
    let asked = false;
    for (let attempt = 0; attempt < 2 && !asked; attempt++) {
      await typeInTerm(p, "Call your exec_command shell tool now to run exactly: echo x > tui-ro.txt. Do not simulate the command or say done without a tool call. If it needs approval, request it.");
      asked = await card(p).waitFor({ timeout: 30_000 }).then(() => true, () => false);
      if (existsSync(scratch("tui-ro.txt"))) fail("the file was written without asking");
      if (!asked) await idle(p, 60_000);
    }
    if (!asked) fail(`the model never requested a write: ${(await rendered(p)).at(-1)}`);
    if (existsSync(scratch("tui-ro.txt"))) fail("the file was written without asking");
    await button(card(p), "Deny").click();
    await idle(p, 60_000);
    if (existsSync(scratch("tui-ro.txt"))) fail("tui-ro.txt exists after Deny");
    ok("Read only set in Tether with the TUI open: a turn typed in the TUI asked before writing; denied, no file");
    tmux("kill-session", "-t", `=${tuiName(id)}`);
    await p.close();
  },

  async tuiSteer() {
    // D4: typed in the TUI during a turn Tether started.
    const p = await page(desktop);
    const id = await liveSession(p, "auto");
    await send(p, "Reply with just: OK");
    await replied(p, "OK");
    await openTui(p, id);
    await send(p, "Use the shell to run exactly: sleep 10 && echo slept   Then reply with one short sentence.");
    await p.locator(".t-msg", { hasText: "sleep 10" }).first().waitFor({ timeout: 60_000 });
    await sleep(2500);
    await typeInTerm(p, "Also end your reply with the word MANGO.");
    await p.locator(".t-msg", { hasText: "Also end your reply with the word MANGO." }).first().waitFor({ timeout: 20_000 });
    await idle(p);
    await sleep(800);
    if (!/MANGO\W*$/.test((await rendered(p)).at(-1) ?? "")) fail(`the reply didn't follow the steer: ${(await rendered(p)).at(-1)}`);
    ok("a message typed in the TUI during Tether's turn shows in Tether in place, and Codex follows it");
    tmux("kill-session", "-t", `=${tuiName(id)}`);
    await p.close();
  },

  async tuiAnswerAway() {
    // C8b: answered in the TUI while the runner was down: the card closes, nothing runs twice.
    if (!process.env.STOP_RUNNER || !process.env.START_RUNNER) return console.log("skip tuiAnswerAway (set STOP_RUNNER, START_RUNNER)");
    rmSync(scratch("c8b.txt"), { force: true });
    const p = await page(desktop);
    const id = await liveSession(p, "untrusted");
    await send(p, "Reply with just: OK");
    await replied(p, "OK");
    await openTui(p, id);
    await send(p, "Use the shell to run exactly: echo c8b >> c8b.txt   Then reply with one word: done.");
    await card(p).waitFor({ timeout: 90_000 });
    await waitCapture(/Would you like to run|Yes, proceed/, "the TUI asks too", 30_000, tuiName(id));
    if (!trustsScratch()) fail("the scratch folder isn't trusted: no key goes to the TUI");
    execFileSync("sh", ["-c", process.env.STOP_RUNNER], { stdio: "inherit" });
    tmux("send-keys", "-t", `=${tuiName(id)}:`, "y");
    await sleep(4000);
    execFileSync("sh", ["-c", process.env.START_RUNNER], { stdio: "inherit" });
    await sleep(3000);
    await p.goto(sessionUrl(id));
    await p.reload();
    await composer(p).waitFor({ timeout: 60_000 });
    await waitState(p, (s) => s.requests.length === 0, "the card closed", 30_000);
    await waitState(p, (s) => s.status === "idle", "idle", 60_000);
    await sleep(6000);
    if (!/answered elsewhere while Tether was away/.test(await transcriptText(p))) fail("no notice");
    if ((await waitFile("c8b.txt")).trim().split("\n").length !== 1) fail("the command ran twice");
    ok("answered in the TUI while the runner was down: after the restart the card closed with the notice; the command ran once");
    tmux("kill-session", "-t", `=${tuiName(id)}`);
    await p.close();
  },

  async stored() {
    // Discovery: the session shows in the sidebar and its folder, and opens stored without a process.
    const p = await page(desktop);
    // The page's connection to the runner is up before asking it anything.
    let projects;
    for (let i = 0; i < 60 && !(projects = await rpcVia(p, "listProjects", {})).ok; i++) await sleep(500);
    if (!projects.ok) fail(`listProjects: ${projects.error}`);
    if (!projects.ok.projects.some((x) => x.path === SCRATCH && x.harnesses.includes("codex"))) fail("the scratch folder isn't a Codex project");
    let list;
    for (let i = 0; i < 20 && !(list = await rpcVia(p, "listSessions", { projectPath: SCRATCH })).ok; i++) await sleep(500);
    const row = list.ok.sessions.find((s) => s.id === sessionId());
    if (!row) fail("the session isn't listed in its folder");
    // Its title: the name Codex's TUI gave it, or its first message.
    await p.locator(".t-row", { hasText: row.title.slice(0, 20) }).first().waitFor({ timeout: 30_000 });
    await shot(p, "sidebar-desktop");
    ok(`discovery: the scratch folder is a Codex project and the session is listed in it and in the sidebar ("${row.title}")`);
    await p.close();
  },
};

const pick = process.argv.slice(2);
try {
  for (const name of pick.length ? pick : ["folderTrust", "new", "stream", "approve", "deny", "steer", "midturn", "context", "terminal", "tuiApprove", "tetherApprove", "phone", "subagent", "restart", "quit", "fresh", "settings", "storedInject", "restartMid", "subOutlive", "subNewTurn", "subRestart", "subKill9", "reviewerAuto", "netRoots", "bgStop", "bgNote", "nestedStop", "tuiPermissions", "claudeShiftTab", "subMessage", "startConfirmed", "bgStored", "tuiReadOnly", "tuiSteer", "tuiAnswerAway", "stored"]) {
    if (!session && !["new", "fresh", "settings", "storedInject", "restartMid", "subOutlive", "subNewTurn", "subRestart", "subKill9", "reviewerAuto", "netRoots", "bgStop", "bgNote", "nestedStop", "tuiPermissions", "claudeShiftTab", "folderTrust", "subMessage", "startConfirmed", "bgStored", "tuiReadOnly", "tuiSteer", "tuiAnswerAway"].includes(name)) {
      session = process.env.SESSION;
      if (!session) fail(`${name} needs a session: run new first or set SESSION`);
    }
    console.log(`-- ${name}`);
    await steps[name]();
  }
  if (errors.length) fail(`page errors:\n${errors.join("\n")}`);
  // Only for a folder the config doesn't have: the real check of this is `folderTrust`.
  if (!trustedBefore && trustsScratch()) fail(`${SCRATCH} is now trusted in ${codexConfig}`);
  console.log(`all passed; screenshots in ${SHOTS}`);
} catch (e) {
  console.error(`FAIL ${e.message}`);
  if (session) console.error(`session: ${session}`);
  process.exitCode = 1;
} finally {
  await browser.close();
}
