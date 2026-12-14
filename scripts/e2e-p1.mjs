// P1 end-to-end against a local dev stack and REAL Claude (Haiku), desktop and phone:
//   PLAYWRIGHT=/path/to/playwright/index.mjs node scripts/e2e-p1.mjs [step…]
// Needs: server on :8790, the dev runner `tether-dev`, vite on :5180 (README "Local development").
// Steps: new stream twodev interrupt reopen subagent restart paging context commands. Screenshots go to $SHOTS.
// Each real turn is small; the whole run is a handful of Haiku turns.

import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";

const { chromium } = await import(process.env.PLAYWRIGHT ?? "/home/ubuntu/foliation/web/site/node_modules/playwright/index.mjs");
// The session's title line and its settings (Model, Effort, Mode and the source sit in the composer's
// bar, [data-testid=session-settings]); textContent there keeps a chip's name when a narrow bar hides it.
const headText = (p) => p.evaluate(() => [document.querySelector(".t-header")?.innerText ?? "", document.querySelector('[data-testid="session-settings"]')?.textContent ?? ""].join("\n"));
const BASE = process.env.BASE ?? "http://127.0.0.1:5180";
const SHOTS = process.env.SHOTS ?? "/tmp/tether-e2e-p1";
const SCRATCH = process.env.SCRATCH ?? `${process.env.HOME}/.local/share/tether-dev/projects/scratch`;
const LONG = process.env.LONG_SESSION; // claude:<id> of a long stored session, for paging
const RESTART = process.env.RESTART_RUNNER; // a command that restarts the dev runner
mkdirSync(SHOTS, { recursive: true });

// Test-only creation preference: the new-session dialog has no effort field. Set Low before
// any harness/TUI starts, without changing the owner's harness defaults or configuration.
async function cheapCreation(page) {
  await page.addInitScript(() => {
    const original = WebSocket.prototype.send;
    WebSocket.prototype.send = function(data) {
      if (typeof data === "string") {
        try { const m=JSON.parse(data); if(m.t==="rpc" && m.op==="newSession" && ["haiku","gpt-6-luna"].includes(m.args?.model)) { m.args.effort="low"; return original.call(this,JSON.stringify(m)); } } catch {}
      }
      return original.call(this,data);
    };
  });
}
const browser = await chromium.launch();
const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const phone = await browser.newContext({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });
const errors = [];
const page = async (ctx, url = BASE) => {
  const p = await ctx.newPage();
  await cheapCreation(p);
  p.on("pageerror", (e) => errors.push(String(e)));
  await p.goto(url);
  return p;
};
const shot = (p, name) => p.screenshot({ path: `${SHOTS}/${name}.png` });
const ok = (msg) => console.log(`ok  ${msg}`);
const fail = (msg) => {
  throw new Error(msg);
};
// The open session's data in the page's sync model (the DOM holds only what's on screen, which
// differs by screen size), with times dropped.
const transcriptText = (p) =>
  p.evaluate(async () => {
    // The page's own store (on window in dev builds); waits until the open session has messages.
    for (let i = 0; i < 100; i++) {
      const store = globalThis.__tetherStore;
      const views = store ? Object.values(store.getState().views) : [];
      const msgs = views.flatMap((v) => v.window.messages);
      if (msgs.length) return JSON.stringify(views.map((v) => v.window.messages.map(({ ts, ...m }) => m)));
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("no transcript in the page's store");
  });
const noOverflow = async (p, where) => {
  const w = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (w > 1) fail(`${where}: page scrolls sideways by ${w}px`);
};
// Up by the wheel: only the reader's input stops following, a scrollTop write from here wouldn't.
const wheelUp = async (p, dy = 100) => {
  const b = await p.locator(".t-scroll").boundingBox();
  await p.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await p.mouse.wheel(0, -dy);
};
const composer = (p) => p.locator("textarea.t-input");
const idle = (p, ms = 120_000) => p.locator('button[aria-label="Send"]').waitFor({ timeout: ms });
const running = (p, ms = 60_000) => p.locator('button[aria-label="Stop"]').first().waitFor({ timeout: ms });
async function send(p, text) {
  await composer(p).fill(text);
  await composer(p).press("Enter");
}

let session; // the hash URL of the session made in `new`
const steps = {
  // The menu of commands, and commands reaching Claude as commands (SPEC §9 Commands). SCRATCH may
  // hold .claude/commands/slash-hello.md; never /config, /login or anything that writes settings.
  async commands() {
    const p = await page(desktop);
    await p.locator('button:has-text("New session")').first().waitFor();
    const box = p.locator("textarea.t-input[aria-label=Message]");
    if (!session) fail("run `new` first: this step uses its session");
    await p.goto(session);
    await box.waitFor();
    const idle = () => p.locator('button[aria-label="Send"]').waitFor({ timeout: 90_000 });
    await box.pressSequentially("/cont");
    await p.locator(".t-command").first().waitFor({ timeout: 20_000 });
    if ((await p.locator(".t-command-name").first().innerText()).trim() !== "/context") fail("the menu's first match isn't /context");
    await shot(p, "commands-menu");
    await p.keyboard.press("Escape");
    if (await p.locator(".t-command").count()) fail("Esc left the menu open");
    await box.fill("");
    await box.fill("/context");
    await box.press("Enter");
    await p.getByText("Context Usage").first().waitFor({ timeout: 60_000 });
    await idle();
    await box.fill("/goal the assistant has replied with the word mango");
    await box.press("Enter");
    await p.getByText(/Goal met/).first().waitFor({ timeout: 90_000 });
    await idle();
    await box.fill("/config");
    await box.press("Enter");
    await p.getByText("/config needs the terminal.").first().waitFor({ timeout: 10_000 });
    await idle();
    await shot(p, "commands-chat");
    ok("commands: menu, /context, /goal met, /config refused");
    await p.close();
  },
  async new() {
    const p = await page(desktop);
    await p.getByRole("button", { name: "New session" }).first().click();
    await p.locator("#t-new-path").fill(SCRATCH);
    const selects = p.locator(".t-form select.t-select");
    await p.waitForFunction(() => [...document.querySelectorAll(".t-form select option")].some((o) => o.value === "haiku"), null, { timeout: 30_000 });
    await selects.nth(0).selectOption("haiku");
    await selects.nth(1).selectOption("bypassPermissions");
    await shot(p, "new-dialog");
    await p.getByRole("button", { name: "Create", exact: true }).click();
    await p.waitForURL(/#\/s\//, { timeout: 60_000 });
    session = p.url();
    if (!(await composer(p).evaluate((e) => e === document.activeElement))) fail("composer not focused after create");
    ok(`new session ${decodeURIComponent(session.split("#")[1])}, composer focused`);
    await p.close();
  },
  async stream() {
    const p = await page(desktop, session);
    await send(p, "Reply with one short sentence about lighthouses, then read README.md with the Read tool and quote its first line.");
    await running(p);
    await p.waitForFunction(() => [...document.querySelectorAll('.t-msg.assistant [data-testid="reply"]')].some((e) => e.textContent.length > 20), null, { timeout: 60_000 });
    await idle(p);
    await p.locator(".t-tool").first().waitFor();
    const t = await transcriptText(p);
    if (!/# Scratch/.test(t)) fail("reply doesn't quote README");
    const header = await headText(p);
    if (!/Haiku/.test(header)) fail(`header doesn't name the model: ${header}`);
    await shot(p, "desktop-session");
    await noOverflow(p, "desktop session");
    ok(`streamed a reply with a Read card; header: ${header.replace(/\s+/g, " ").slice(0, 120)}`);
    await p.close();
  },
  async twodev() {
    const a = await page(desktop, session);
    const b = await page(phone, session);
    await a.locator(".t-msg").first().waitFor();
    await b.locator(".t-msg").first().waitFor();
    await send(a, "Say the word 'banana' and nothing else.");
    await running(b);
    await idle(a);
    await idle(b);
    await b.waitForFunction(() => document.body.innerText.toLowerCase().includes("banana"), null, { timeout: 30_000 });
    const [ta, tb] = [await transcriptText(a), await transcriptText(b)];
    if (ta !== tb) fail(`desktop and phone differ:\n${ta.slice(-400)}\n=====\n${tb.slice(-400)}`);
    await shot(b, "phone-session");
    await noOverflow(b, "phone session");
    ok("desktop and phone show identical transcripts; phone saw the turn run");
    await a.close();
    await b.close();
  },
  async interrupt() {
    const p = await page(desktop, session);
    await send(p, "Write a 500-word story about a lighthouse keeper. No tools.");
    await p.waitForFunction(() => [...document.querySelectorAll('.t-msg.assistant [data-testid="reply"]')].at(-1)?.innerText.length > 80, null, { timeout: 60_000 });
    await composer(p).press("Escape");
    await idle(p, 30_000);
    await p.getByText("Interrupted", { exact: true }).last().waitFor({ timeout: 15_000 });
    ok("Esc interrupted the turn; an Interrupted notice shows");
    await p.close();
  },
  async reopen() {
    // Start a turn on desktop, close the tab, open on the phone mid-turn and see it stream.
    const a = await page(desktop, session);
    // Long enough that the phone usually opens mid-turn (Haiku counts to 250 before it does).
    await send(a, "Count from 1 to 1000, one number per line, no other text.");
    await a.waitForFunction(() => /\b3\b/.test([...document.querySelectorAll('.t-msg.assistant [data-testid="reply"]')].at(-1)?.innerText ?? ""), null, { timeout: 60_000 });
    await a.close();
    const b = await page(phone, session);
    await running(b, 15_000).catch(() => console.log("    (the turn ended before the phone opened)"));
    await idle(b);
    await b.waitForFunction(() => /\b1000\b/.test(document.body.innerText), null, { timeout: 30_000 });
    const c = await page(desktop, session);
    await idle(c);
    await c.waitForFunction(() => /\b1000\b/.test(document.body.innerText), null, { timeout: 30_000 });
    if ((await transcriptText(b)) !== (await transcriptText(c))) fail("phone and reopened desktop differ after the turn");
    ok("closed the desktop tab mid-turn; the phone picked it up and both match after");
    await b.close();
    await c.close();
  },
  async subagent() {
    const p = await page(desktop, session);
    await send(p, "Use the Agent tool (general-purpose subagent) to run `wc -l README.md math.ts` with Bash and report back. Then tell me the total in one sentence.");
    const link = p.locator(".t-tool .t-link").first();
    await link.waitFor({ timeout: 120_000 });
    await shot(p, "subagent-parent");
    await link.click();
    await p.waitForURL(/%2F|\//, { timeout: 10_000 });
    await p.locator(".t-tool").first().waitFor({ timeout: 60_000 });
    const t = await transcriptText(p);
    if (!/wc -l/.test(t)) fail("child view lacks the Bash call");
    await shot(p, "subagent-child");
    ok(`opened the subagent's own view (${p.url().split("#")[1]})`);
    await p.goBack();
    await idle(p, 180_000);
    await p.close();
  },
  async restart() {
    if (!RESTART) return console.log("skip restart (set RESTART_RUNNER)");
    const p = await page(desktop, session);
    await send(p, "Count from 1 to 600, one number per line, no other text.");
    await p.waitForFunction(() => /\b5\b/.test([...document.querySelectorAll('.t-msg.assistant [data-testid="reply"]')].at(-1)?.innerText ?? ""), null, { timeout: 60_000 });
    // Detached, not waited on: the restarted runner outlives this script.
    spawn("bash", ["-c", RESTART], { detached: true, stdio: "ignore" }).unref();
    // Since P5 the turn isn't simply stopped: Claude Code from before the restart may still be
    // running it (only the runner was signalled), so Tether waits for it to finish, or continues it.
    await p.getByText(/runner restarted|from before the restart/).first().waitFor({ timeout: 30_000 });
    await idle(p, 120_000);
    await shot(p, "after-restart");
    ok("runner restarted mid-turn: the page resubscribed and says so (continuing, or waiting for Claude Code from before the restart)");
    await send(p, "Reply with the word 'continued' only.");
    await p.waitForFunction(() => /continued/i.test([...document.querySelectorAll('.t-msg.assistant [data-testid="reply"]')].at(-1)?.innerText ?? ""), null, { timeout: 90_000 });
    ok("the next message continues the same session");
    await p.close();
  },
  async paging() {
    if (!LONG) return console.log("skip paging (set LONG_SESSION)");
    const p = await page(phone, `${BASE}/#/s/tether-dev/${encodeURIComponent(LONG)}`);
    await p.locator(".t-msg").first().waitFor({ timeout: 30_000 });
    const ids = new Set();
    const collect = async () => (await p.$$eval("[data-id]", (els) => els.map((e) => e.getAttribute("data-id")))).forEach((i) => ids.add(i));
    await collect();
    const first = ids.size;
    for (let i = 0; i < 40; i++) {
      await wheelUp(p);
      await p.locator(".t-scroll").evaluate((e) => (e.scrollTop = 0));
      await p.waitForTimeout(250);
      await collect();
    }
    const dom = await p.locator("[data-id]").count();
    if (ids.size <= first + 50) fail(`paging loaded too little: ${first} -> ${ids.size}`);
    await shot(p, "paging-phone");
    ok(`paged a long session on the phone: saw ${ids.size} messages, ${dom} in the DOM at once`);
    await p.close();
  },
  async phone() {
    // Everything from the phone: send with the button (Enter is a newline there), follow the bottom.
    const p = await page(phone, session);
    await p.locator(".t-msg").first().waitFor();
    await composer(p).fill("Count from 1 to 80, one number per line, no other text.");
    await composer(p).press("Enter");
    if (!(await composer(p).inputValue()).includes("\n")) fail("Enter on the phone should add a newline");
    await composer(p).fill("Count from 1 to 80, one number per line, no other text.");
    await p.getByRole("button", { name: "Send", exact: true }).click();
    await running(p);
    const gaps = [];
    for (let i = 0; i < 12; i++) {
      await p.waitForTimeout(400);
      gaps.push(await p.locator(".t-scroll").evaluate((e) => Math.round(e.scrollHeight - e.scrollTop - e.clientHeight)));
    }
    await idle(p);
    await p.waitForTimeout(300);
    const end = await p.locator(".t-scroll").evaluate((e) => Math.round(e.scrollHeight - e.scrollTop - e.clientHeight));
    if (end > 4 || gaps.some((g) => g > 80)) fail(`phone didn't follow the bottom: gaps while streaming ${gaps.join(",")}, at the end ${end}`);
    await noOverflow(p, "phone session after a turn");
    await shot(p, "phone-follow");
    ok(`phone sent with the button and followed the bottom (gaps while streaming: ${gaps.join(",")}; at the end: ${end})`);
    await p.close();
  },
  async scrollup() {
    // Scrolled up while Claude streams: the view stays put, and Jump to latest brings it back.
    const p = await page(phone, session);
    await p.locator(".t-msg").first().waitFor();
    await composer(p).fill("Count from 1 to 120, one number per line, no other text.");
    await p.getByRole("button", { name: "Send", exact: true }).click();
    await p.waitForFunction(() => /\b10\b/.test([...document.querySelectorAll('.t-msg.assistant [data-testid="reply"]')].at(-1)?.innerText ?? ""), null, { timeout: 60_000 });
    await wheelUp(p, 400);
    await p.waitForTimeout(300);
    const at = await p.locator(".t-scroll").evaluate((e) => e.scrollTop);
    await p.waitForTimeout(1500);
    const later = await p.locator(".t-scroll").evaluate((e) => e.scrollTop);
    if (Math.abs(later - at) > 4) fail(`scrolled-up view moved from ${at} to ${later}`);
    await p.getByRole("button", { name: "Jump to latest" }).click();
    await idle(p);
    await p.waitForTimeout(300);
    const end = await p.locator(".t-scroll").evaluate((e) => Math.round(e.scrollHeight - e.scrollTop - e.clientHeight));
    if (end > 4) fail(`after Jump to latest the view is ${end}px from the bottom`);
    ok("scrolled up mid-stream: the view stayed put; Jump to latest followed the rest to the bottom");
    await p.close();
  },
  async drag() {
    // A finger drag moves the view a few pixels per event: even within the bottom 40 px, any move
    // up must stop following, while a long reply streams (review round 2).
    const p = await page(phone, session);
    await p.locator(".t-msg").first().waitFor();
    await composer(p).fill("Count from 1 to 300, one number per line, no other text.");
    await p.getByRole("button", { name: "Send", exact: true }).click();
    await p.waitForFunction(() => /\b20\b/.test([...document.querySelectorAll('.t-msg.assistant [data-testid="reply"]')].at(-1)?.innerText ?? ""), null, { timeout: 60_000 });
    const box = await p.locator(".t-scroll").boundingBox();
    const cdp = await p.context().newCDPSession(p);
    const x = Math.round(box.x + box.width / 2);
    let y = Math.round(box.y + 60);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (let i = 0; i < 30; i++) {
      y += Number(process.env.DRAG_STEP ?? 15);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y }] });
      await p.waitForTimeout(30);
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await p.waitForTimeout(300);
    const at = await p.locator(".t-scroll").evaluate((e) => e.scrollTop);
    await p.waitForTimeout(800);
    const later = await p.locator(".t-scroll").evaluate((e) => e.scrollTop);
    const jumpShown = await p.getByRole("button", { name: "Jump to latest" }).count();
    if (Math.abs(later - at) > 4 || !jumpShown) fail(`slow drag up: view moved ${at} -> ${later}, Jump to latest shown: ${jumpShown}`);
    ok(`dragged up 30x${process.env.DRAG_STEP ?? 15}px mid-stream: the view stayed at ${at}, Jump to latest showed`);
    await idle(p);
    await p.close();
  },
  async compacted() {
    const id = process.env.COMPACTED_SESSION;
    if (!id) return console.log("skip compacted (set COMPACTED_SESSION and COMPACTED_FIRST)");
    const p = await page(phone, `${BASE}/#/s/tether-dev/${encodeURIComponent(id)}`);
    await p.locator(".t-msg").first().waitFor({ timeout: 30_000 });
    const first = process.env.COMPACTED_FIRST ?? "";
    for (let i = 0; i < 200; i++) {
      if (await p.getByText(first, { exact: false }).count()) break;
      await wheelUp(p);
      await p.locator(".t-scroll").evaluate((e) => (e.scrollTop = 0));
      await p.waitForTimeout(150);
    }
    if (!(await p.getByText(first, { exact: false }).count())) fail("never reached the first message of the compacted session");
    await shot(p, "compacted-top");
    ok(`paged a compacted session back past both compactions to its first prompt ("${first}")`);
    await p.close();
  },
  // The context chip against Claude's own count: /context says "Tokens: 29.6k / 1m (3%)". Compacting
  // keeps the last turn or so: something big, then small turns, so it really drops.
  async context() {
    const p = await page(desktop, session);
    await composer(p).waitFor();
    const said = async (text, word) => {
      await send(p, text);
      await p.locator(".t-msg, .t-notice", { hasText: word }).last().waitFor({ timeout: 120_000 });
      await idle(p);
    };
    await said(`Read ${new URL("../SPEC.md", import.meta.url).pathname} with the Read tool, all of it. Then reply with just: CTX-READ`, "CTX-READ");
    const chip = p.locator(".t-header .t-context-chip");
    await chip.waitFor({ timeout: 30_000 });
    await said("Reply with just: CTX-ONE", "CTX-ONE");
    await said("Reply with just: CTX-TWO", "CTX-TWO");
    const [text, title] = [await chip.innerText(), await chip.getAttribute("title")];
    if (!/^Context \d+%$/.test(text) || !/^[\d.]+[kM]? of [\d.]+[kM] context$/.test(title)) fail(`chip: ${text} / ${title}`);
    // The usage chip: what it draws from (this machine: a login), with limits when a rate_limit_event has them.
    const plan = p.locator('[data-testid="session-settings"] .t-usage-chip');
    const planText = (await plan.count()) ? `${await plan.innerText()} (${await plan.getAttribute("title")})` : "none reported";
    // With limits reported the chip shows only them ("Week 25%"); its label still names the plan.
    if (!/^(Claude plan|(5h|Week) \d+%)$/.test(await plan.innerText())) fail(`usage chip: ${planText}`);
    const planLabel = await plan.getAttribute("aria-label");
    if (planLabel !== null && !/^Source: Claude plan\b/.test(planLabel)) fail(`usage chip's label: ${planLabel}`);
    await shot(p, "context-desktop");
    const narrow = await page(phone, session);
    await composer(narrow).waitFor();
    await noOverflow(narrow, "phone with the context chip");
    await narrow.locator(".t-header .t-context-chip").scrollIntoViewIfNeeded();
    await shot(narrow, "context-phone");
    await narrow.close();
    await send(p, "/compact");
    await p.getByText("Context compacted.").last().waitFor({ timeout: 120_000 });
    await p.waitForFunction((was) => parseFloat(document.querySelector(".t-header .t-context-chip")?.title ?? "NaN") < was, parseFloat(title), { timeout: 30_000 });
    const after = await chip.getAttribute("title");
    await said("/context", "Tokens:");
    const m = (await p.locator(".t-msg, .t-notice", { hasText: "Tokens:" }).last().innerText()).match(/Tokens:\W*([\d.]+)k? \/ ([\d.]+[km]) \((\d+)%\)/);
    if (!m) fail("no count in /context");
    if (Math.abs(parseFloat(after) - Number(m[1])) > Number(m[1]) * 0.15) fail(`chip ${after}, /context ${m[1]}`);
    ok(`chip ${text} (${title}); after /compact ${after}, and /context says ${m[1]}k / ${m[2]} (${m[3]}%); plan ${planText}`);
    await p.close();
  },
  async layout() {
    const p = await page(phone);
    await noOverflow(p, "phone home");
    await shot(p, "phone-home");
    const d = await page(desktop);
    await shot(d, "desktop-home");
    ok("home pages lay out without sideways scroll");
  },
};

const pick = process.argv.slice(2);
try {
  for (const name of pick.length ? pick : ["new", "stream", "context", "commands", "twodev", "interrupt", "reopen", "subagent", "restart", "phone", "scrollup", "drag", "paging", "compacted", "layout"]) {
    if (!session && !["new", "paging", "compacted", "layout"].includes(name) && process.env.SESSION) session = `${BASE}/#/s/tether-dev/${encodeURIComponent(process.env.SESSION)}`;
    console.log(`\n== ${name}`);
    await steps[name]();
  }
  if (errors.length) fail(`page errors:\n${errors.join("\n")}`);
  console.log("\nall passed");
} catch (error) {
  // Preserve the actual screen when a native-model timing failure happens.
  let n = 0;
  for (const p of [...desktop.pages(), ...phone.pages()]) {
    await shot(p, `failure-${++n}`).catch(() => {});
    console.error("failure page", p.url(), await p.locator("body").innerText().catch(() => "closed"));
  }
  if (errors.length) console.error("page errors", errors);
  throw error;
} finally {
  await browser.close();
}
