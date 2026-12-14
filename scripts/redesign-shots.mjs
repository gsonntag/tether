// Screenshots of a fixed set of screens, for comparing the web UI before and after a redesign:
//   BASE=http://127.0.0.1:15181 OUT=/path/to/shots node scripts/redesign-shots.mjs [screen…]
// Against a dev stack with the fake runner (scripts/fake-runner.ts, with ASK=1) connected as RUNNER
// (default "fake"): its canned sessions are what the screens show. Every viewport gets a fresh browser
// context, and every screen starts from empty storage. Elements are found by role, accessible name
// or text, never by class, so the script keeps working while the markup and CSS change.
// Files: OUT/<screen>-<w>x<h>.png. Exits 1 if any step failed (each failure is logged, and the
// remaining screens still run).
// Env: BASE, OUT, RUNNER, PLAYWRIGHT (path to playwright's index.mjs), VIEWPORTS ("1280x800,390x844"),
// DPR (device scale factor, default 1), HEADED=1.

import { mkdirSync } from "node:fs";

const { chromium } = await import(process.env.PLAYWRIGHT ?? "/home/ubuntu/foliation/web/site/node_modules/playwright/index.mjs");
const BASE = (process.env.BASE ?? "http://127.0.0.1:15181").replace(/\/+$/, "");
const OUT = process.env.OUT ?? "/tmp/redesign-shots";
const RUNNER = process.env.RUNNER ?? "fake";
const DPR = Number(process.env.DPR ?? 1);
const VIEWPORTS = (process.env.VIEWPORTS ?? "1280x800,850x560,390x844").split(",").map((v) => {
  const [width, height] = v.split("x").map(Number);
  return { width, height };
});
mkdirSync(OUT, { recursive: true });

// The fake runner's canned sessions (scripts/fake-runner.ts).
const BUSY = "claude:busy-1";
const REQUEST = "claude:request-1";
const PLAN = "claude:plan-1";
const QUEUE = "claude:queue-1";
const session = (id) => `#/s/${encodeURIComponent(RUNNER)}/${encodeURIComponent(id)}`;

const phone = (vp) => vp.width < 500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Opens a page at `hash` with nothing in storage (comments, drafts, panel sizes, sidebar state). */
async function open(page, hash) {
  await page.goto(`${BASE}/#/`);
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.goto(`${BASE}/${hash}`);
  await page.reload();
  await page.waitForLoadState("domcontentloaded");
}

/** Waits for fonts, images and a quiet moment, and takes the mouse out of the way. */
async function settle(page, ms = 700) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].filter((i) => !i.complete).map((i) => new Promise((r) => ((i.onload = r), (i.onerror = r)))));
  });
  await sleep(ms);
}

/** The session's message box. */
const messageBox = (page) => page.getByRole("textbox", { name: "Message" });

/** Waits for a session to have loaded: its title in the header, and its message box. */
async function sessionReady(page, step, title) {
  await step("session loads", async () => {
    await page.getByRole("button", { name: `Rename session: ${title}` }).waitFor({ timeout: 15_000 });
    await messageBox(page).waitFor();
  });
}

const BUSY_TITLE = "Refresh expired sessions instead of logging people out";

/** Each screen: what it does before its screenshot. `only`: the viewports it's taken at. */
const SCREENS = {
  home: {
    run: async (page, step) => {
      await open(page, "#/");
      await step("inbox shows", async () => {
        await page.getByRole("heading", { name: "Home", level: 1 }).waitFor();
        await page.getByRole("main").getByRole("button", { name: /Clean up old build artifacts/ }).first().waitFor();
        await page.getByRole("main").getByRole("button", { name: /Bump dependencies and fix the type errors/ }).first().waitFor();
      });
    },
  },
  "session-busy": {
    run: async (page, step) => {
      await open(page, session(BUSY));
      await sessionReady(page, step, BUSY_TITLE);
      await step("tool cards show", async () => {
        await page.getByText("Found it.").waitFor();
        await page.getByText("bun test tests/auth.test.ts --rerun-each 20").first().waitFor();
      });
    },
  },
  request: {
    run: async (page, step) => {
      await open(page, session(REQUEST));
      await sessionReady(page, step, "Clean up old build artifacts");
      await step("request dock shows", async () => {
        const dock = page.getByRole("region", { name: "Waiting for you" });
        await dock.waitFor();
        await dock.getByRole("button", { name: "Approve", exact: true }).waitFor();
        await dock.getByRole("button", { name: /Turbo and Vite/ }).waitFor();
      });
    },
  },
  "plan-review": {
    run: async (page, step) => {
      await open(page, session(PLAN));
      await sessionReady(page, step, "Add rate limiting to the public API");
      const dialog = page.getByRole("dialog", { name: "Claude's plan" });
      await step("plan opens", async () => {
        // It opens by itself the first time it's seen; else Open plan.
        await dialog.waitFor({ timeout: 3_000 }).catch(async () => {
          await page.getByRole("region", { name: "Waiting for you" }).getByRole("button", { name: "Open plan" }).click();
          await dialog.waitFor();
        });
        await dialog.getByRole("heading", { name: "Rate limiting for the public API" }).waitFor();
        await dialog.getByRole("button", { name: "Approve", exact: true }).waitFor();
      });
    },
  },
  queue: {
    run: async (page, step) => {
      await open(page, session(QUEUE));
      await sessionReady(page, step, "Migrate the settings store to SQLite");
      await step("queue shows", async () => {
        await page.getByText("Also add a migration test for an empty settings file.").waitFor();
        await page.getByText("Check whether last night's CI run is green and summarize any failures.").waitFor();
      });
    },
  },
  "composer-model-menu": {
    run: async (page, step) => {
      await open(page, session(BUSY));
      await sessionReady(page, step, BUSY_TITLE);
      await step("open the Model menu", async () => {
        await page.getByRole("button", { name: /^Model: / }).click();
        await page.getByRole("menuitemradio", { name: /Sonnet 5\.5/ }).waitFor();
      });
    },
  },
  "composer-slash-menu": {
    run: async (page, step) => {
      await open(page, session(BUSY));
      await sessionReady(page, step, BUSY_TITLE);
      await step('type "/" in the message box', async () => {
        await messageBox(page).click();
        await messageBox(page).pressSequentially("/");
        const menu = page.getByRole("listbox", { name: "Commands" });
        await menu.waitFor();
        await menu.getByRole("option", { name: /compact/ }).waitFor();
      });
    },
  },
  "composer-send-menu": {
    run: async (page, step) => {
      await open(page, session(BUSY));
      await sessionReady(page, step, BUSY_TITLE);
      await step("open More ways to send", async () => {
        await messageBox(page).fill("Also check the cart page's sign-in banner.");
        await page.getByRole("button", { name: "More ways to send" }).click();
        await page.getByRole("menuitem", { name: /Send later/ }).waitFor();
      });
    },
  },
  "changes-comment": {
    run: async (page, step) => {
      await open(page, session(BUSY));
      await sessionReady(page, step, BUSY_TITLE);
      const pane = page.getByRole("complementary", { name: "Changes" });
      await step("open Changes", async () => {
        await page.getByRole("button", { name: "Changes", exact: true }).click();
        await pane.getByRole("region", { name: "src/auth.ts" }).waitFor();
      });
      await step("click a changed line", async () => {
        await pane.getByRole("region", { name: "src/auth.ts" }).getByRole("button", { name: /if \(expired\(session\)\) refresh\(session\);/ }).click();
        await pane.getByRole("textbox", { name: "Comment" }).waitFor();
      });
      await step("write and save a comment", async () => {
        await pane.getByRole("textbox", { name: "Comment" }).fill("Refresh only when the user is still active; an idle session should still expire.");
        await pane.getByRole("button", { name: "Comment", exact: true }).click();
        await pane.getByText("Refresh only when the user is still active").waitFor();
        await pane.getByRole("button", { name: "Send to agent" }).waitFor();
      });
    },
  },
  terminal: {
    run: async (page, step) => {
      await open(page, session(BUSY));
      await sessionReady(page, step, BUSY_TITLE);
      await step("open the terminal", async () => {
        await page.getByRole("button", { name: "Terminal", exact: true }).click();
        const panel = page.getByRole("region", { name: "Terminal" });
        await panel.waitFor();
        await panel.getByText("Ran 3 tests across 2 files.").waitFor({ timeout: 10_000 });
      });
      // The cursor blinks: give it a fixed moment.
      await sleep(300);
    },
  },
  files: {
    run: async (page, step) => {
      await open(page, session(BUSY));
      await sessionReady(page, step, BUSY_TITLE);
      const pane = page.getByRole("complementary", { name: "Changes" });
      await step("open Changes, then Files", async () => {
        await page.getByRole("button", { name: "Changes", exact: true }).click();
        await pane.getByRole("tab", { name: "Files" }).click();
        await pane.getByRole("tree", { name: "Files" }).waitFor();
      });
      await step("open src/auth.ts", async () => {
        const tree = pane.getByRole("tree", { name: "Files" });
        await tree.getByRole("treeitem", { name: /^src\b/ }).click();
        await tree.getByRole("treeitem", { name: /^auth\.ts\b/ }).click();
        await pane.getByText("Signs a user in, refreshing a session that has expired").first().waitFor();
      });
    },
  },
  settings: {
    run: async (page, step) => {
      await open(page, "#/settings/credentials");
      await step("credentials load", async () => {
        await page.getByRole("heading", { name: "Settings", level: 1 }).waitFor();
        await page.getByRole("heading", { name: "Credentials", level: 2 }).waitFor();
        await page.getByText("Set · ••••7Qx2").waitFor();
      });
    },
  },
  "settings-usage": {
    run: async (page, step) => {
      await open(page, "#/settings/usage");
      await step("usage loads", async () => {
        await page.getByRole("heading", { name: "Usage", level: 2 }).waitFor();
        await page.getByText("By model").first().waitFor();
        await page.getByText("By project").first().waitFor();
      });
    },
  },
  "sidebar-mobile": {
    only: (vp) => phone(vp),
    run: async (page, step) => {
      await open(page, "#/");
      await page.getByRole("heading", { name: "Home", level: 1 }).waitFor();
      await step("open the drawer", async () => {
        await page.getByRole("button", { name: "Open navigation" }).click();
        await page.getByRole("searchbox", { name: "Search sessions" }).waitFor();
        await page.getByRole("button", { name: `Open session: ${BUSY_TITLE}` }).waitFor();
      });
    },
  },
};

const wanted = process.argv.slice(2);
const unknown = wanted.filter((s) => !SCREENS[s]);
if (unknown.length) {
  console.error(`Unknown screen(s): ${unknown.join(", ")}. Screens: ${Object.keys(SCREENS).join(" ")}`);
  process.exit(2);
}
const names = wanted.length ? wanted : Object.keys(SCREENS);
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

const browser = await chromium.launch({ headless: !process.env.HEADED });
const failures = [];
let shots = 0;
for (const vp of VIEWPORTS) {
  const size = `${vp.width}x${vp.height}`;
  const ctx = await browser.newContext({
    viewport: vp,
    deviceScaleFactor: DPR,
    isMobile: phone(vp),
    hasTouch: phone(vp),
    locale: "en-US",
    timezoneId: timeZone,
    reducedMotion: "reduce",
  });
  ctx.setDefaultTimeout(8_000);
  for (const name of names) {
    const screen = SCREENS[name];
    if (screen.only && !screen.only(vp)) continue;
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    let ok = true;
    const step = async (what, fn) => {
      try {
        await fn();
      } catch (e) {
        ok = false;
        const msg = `${name} @ ${size}: step "${what}" failed: ${String(e?.message ?? e).split("\n")[0]}`;
        failures.push(msg);
        console.log(`  !! ${msg}`);
      }
    };
    await step("run", () => screen.run(page, step));
    await settle(page);
    const file = `${OUT}/${name}-${size}.png`;
    await step("screenshot", () => page.screenshot({ path: file }));
    shots++;
    // A runtime error on the page fails the screen, whatever the shot shows.
    for (const e of errors) {
      ok = false;
      const msg = `${name} @ ${size}: page error: ${e}`;
      failures.push(msg);
      console.log(`  !! ${msg}`);
    }
    console.log(`${ok ? "ok" : "FAILED"}  ${name} @ ${size} -> ${file}`);
    await page.close();
  }
  await ctx.close();
}
await browser.close();
console.log(`\n${shots} screenshots in ${OUT}; ${failures.length ? `${failures.length} failed step(s):\n${failures.map((f) => `  ${f}`).join("\n")}` : "every step passed."}`);
process.exit(failures.length ? 1 : 0);
