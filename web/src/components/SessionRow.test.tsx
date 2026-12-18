import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Row } from "../sessionList";

// The row reaches the app's connection module, which reads the page's address when loaded.
(globalThis as any).location ??= { protocol: "http:", host: "localhost" };
(globalThis as any).document ??= { addEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {} };
(globalThis as any).requestAnimationFrame ??= () => 0;
const { HarnessGlyph, SessionRow } = await import("./SessionRow");

const row = (extra: Partial<Row> = {}): Row => ({ id: "claude:a", runnerId: "r1", harness: "claude", nativeId: "a", projectPath: "/p/web", title: "Fix login", mode: "stored", status: "idle", updatedAt: 1, ...extra });
const render = (r: Row, canPin = true) => renderToStaticMarkup(<SessionRow row={r} now={2} selected={false} canPin={canPin} />);

test("the pin button: one stable label, pressed when pinned, room kept only on a pinned row", () => {
  const off = render(row());
  expect(off).toContain('aria-label="Pin session: Fix login"');
  expect(off).toContain('aria-pressed="false"');
  expect(off).toContain("t-pinnable");
  expect(off).not.toContain("t-pinned");
  const on = render(row({ pinned: 5 }));
  expect(on).toContain('aria-label="Pin session: Fix login"');
  expect(on).toContain('aria-pressed="true"');
  expect(on).toContain("t-pinned");
});

test("no pin button on a runner from before pinSession or a subagent; an archived row has one (pinning unarchives)", () => {
  expect(render(row(), false)).not.toContain("t-row-pin");
  expect(render(row({ archived: true }))).toContain("t-row-pin");
  expect(renderToStaticMarkup(<SessionRow row={row({ parentSessionId: "claude:b" })} now={2} selected={false} child canPin />)).not.toContain("t-row-pin");
  // a subagent's type stays in the meta; it has no folder
  const sub = renderToStaticMarkup(<SessionRow row={row({ parentSessionId: "claude:b", agentType: "Explore" })} now={2} selected={false} child />);
  expect(sub).toContain('<span class="t-row-where"></span>');
  expect(sub.slice(sub.indexOf('class="t-row-meta"'))).toContain('<span class="t-proj">Explore</span>');
});

test("a pinned session its runner can't find: dimmed, marked, no archive, still unpinnable", () => {
  const html = render(row({ pinned: 5, missing: true }));
  expect(html).toContain("t-missing");
  expect(html).toContain("Not found on this computer");
  expect(html).not.toContain("Archive session");
  // nothing to open
  expect(html).toMatch(/class="t-row-open"[^>]*disabled=""/);
  expect(html).toContain('aria-pressed="true"');
});

test("under a project's subheader the row leaves the project out", () => {
  expect(render(row())).toContain('<span class="t-proj">web</span>');
  const grouped = renderToStaticMarkup(<SessionRow row={row()} now={2} selected={false} canPin hideProject runnerLabel="box" />);
  expect(grouped).not.toContain('<span class="t-proj">web</span>');
  expect(grouped).toContain('<span class="t-proj t-row-host">box</span>');
});

test("the row shows the folder's name; the computer is in its tooltip (and in the row only for touch)", () => {
  const html = renderToStaticMarkup(<SessionRow row={row({ projectPath: "/home/me/lahacks3", title: "Ship it" })} now={2} selected={false} canPin runnerLabel="dev" />);
  // the folder, in the part of the line that gives way first
  expect(html).toMatch(/<span class="t-row-where"><span class="t-proj">lahacks3<\/span><span class="t-proj t-row-host">dev<\/span><\/span>/);
  // the meta (status, time) keeps neither
  expect(html.slice(html.indexOf('class="t-row-meta"'))).not.toContain("lahacks3");
  expect(html.slice(html.indexOf('class="t-row-meta"'))).not.toContain(">dev<");
  // the open button, which takes the pointer, carries the tooltip
  expect(html).toMatch(/class="t-row-open"[^>]*title="Ship it\n\/home\/me\/lahacks3 on dev"/);
  // one runner listed: no computer anywhere on the row
  const one = render(row({ projectPath: "/home/me/lahacks3" }));
  expect(one).not.toContain("t-row-host");
  expect(one).toMatch(/class="t-row-open"[^>]*title="Fix login\n\/home\/me\/lahacks3"/);
  // nothing to show: the where is empty, which the CSS hides (no stray gap)
  expect(renderToStaticMarkup(<SessionRow row={row()} now={2} selected={false} hideProject />)).toContain('<span class="t-row-where"></span>');
});

test("rowTooltip: the title, then the folder (~/… under the runner's home) on the computer", async () => {
  const { rowTooltip } = await import("./SessionRow");
  const r = row({ projectPath: "/home/me/lahacks3/", title: "Ship it" });
  expect(rowTooltip(r, { runnerLabel: "dev", userHome: "/home/me" })).toBe("Ship it\n~/lahacks3 on dev");
  expect(rowTooltip(r, { userHome: "/home/me" })).toBe("Ship it\n~/lahacks3");
  expect(rowTooltip(r, { runnerLabel: "dev" })).toBe("Ship it\n/home/me/lahacks3 on dev");
  expect(rowTooltip(row({ title: "" }), { runnerLabel: "dev" })).toBe("Untitled\n/p/web on dev");
  expect(rowTooltip(row({ projectPath: "" }), { runnerLabel: "dev" })).toBe("Fix login\non dev");
  // a worktree: the folder it runs in, not only its main checkout
  expect(rowTooltip(row({ projectPath: "/p/web-worktrees/fix", worktreeOf: "/p/web" }))).toBe("Fix login\n/p/web-worktrees/fix");
  // a subagent: its title only
  expect(rowTooltip(r, { runnerLabel: "dev", child: true })).toBe("Ship it");
});

test("CSS: the title keeps its room; the folder gives way first, the computer before it, and a mouse sees the computer only in the tooltip", async () => {
  const css = (await Bun.file(new URL("../app.css", import.meta.url)).text()).replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = (sel: string) => css.match(new RegExp(`(^|\\n)${sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*{([^}]*)}`))?.[2] ?? "";
  // one line that doesn't wrap: its items shrink instead of dropping to a second line
  expect(rule(".t-row-line")).toContain("display: flex");
  expect(rule(".t-row-line")).not.toContain("wrap");
  expect(rule(".t-row-line")).toContain("min-width: 0");
  // the title is sized by its text and never grown; the folder starts from nothing and grows into
  // what's left, up to its text (no shrink race the title could lose a pixel in)
  expect(rule(".t-row-title")).toContain("flex: 0 1 auto");
  expect(rule(".t-row-title")).toContain("min-width: 0");
  expect(rule(".t-row-title")).toContain("text-overflow: ellipsis");
  expect(rule(".t-row-where")).toContain("flex: 1 1 0");
  expect(rule(".t-row-where")).toContain("max-width: max-content");
  expect(rule(".t-row-where")).toContain("min-width: 0");
  expect(rule(".t-row-where")).toContain("overflow: hidden");
  expect(rule(".t-row-where > *")).toContain("text-overflow: ellipsis");
  // the computer (touch) gets what the folder leaves, the same way
  expect(rule(".t-row-where > .t-row-host")).toContain("flex: 1 1 0");
  expect(rule(".t-row-where > .t-row-host")).toContain("max-width: max-content");
  // the meta keeps the row's end; renaming gives the input the line
  expect(rule(".t-row-line > .t-row-meta")).toContain("margin-left: auto");
  // the folder sits beside the time (it takes the spare room's margin, the time none)
  expect(rule(".t-row-line > .t-row-where")).toContain("margin-left: auto");
  expect(rule(".t-row-line > .t-row-where:not(:empty) + .t-row-meta")).toContain("margin-left: 0");
  expect(rule(".t-row-line.t-editing > .t-row-title")).toContain("flex: 1 1 auto");
  expect(rule(".t-row-line.t-editing > .t-row-where")).toContain("display: none");
  expect(rule(".t-row-where:empty")).toContain("display: none");
  // status and time don't shrink
  expect(rule(".t-row-meta")).toContain("flex: none");
  // with a mouse: the computer is hidden (tooltip), and the where hides with the meta on hover
  const mouse = css.slice(css.indexOf("@media (hover: hover) and (pointer: fine)"));
  expect(mouse).toMatch(/\.t-row-where > \.t-row-host\s*{\s*display: none;/);
  expect(mouse).toMatch(/\.t-row:hover \.t-row-where[^{]*{\s*visibility: hidden;/);
});

test("a worktree session shows its branch: beside its main checkout's name, or alone under the group", () => {
  const wt = row({ projectPath: "/p/web-worktrees/tether-fix", worktreeOf: "/p/web", worktreeBranch: "tether/fix" });
  const flat = render(wt);
  expect(flat).toContain('<span class="t-proj">web</span>');
  expect(flat).toContain("tether/fix");
  const grouped = renderToStaticMarkup(<SessionRow row={wt} now={2} selected={false} hideProject />);
  expect(grouped).not.toContain('<span class="t-proj">web</span>');
  expect(grouped).toContain("tether/fix");
  // the branch is in the meta (it keeps its room), not in the folder's part, which gives way to the title
  expect(grouped.slice(grouped.indexOf('class="t-row-meta"'))).toContain("⑂ tether/fix");
  expect(flat.slice(flat.indexOf('class="t-row-where"'), flat.indexOf('class="t-row-meta"'))).not.toContain("tether/fix");
});

test("session rows in the sidebar have plain title text with no payment-source marker or differentiator", () => {
  const apiRow = render(row({ billing: { kind: "apiKey", label: "Anthropic API key" } }));
  expect(apiRow).not.toContain("t-api-title");
  expect(apiRow).not.toContain("Anthropic API key");
  expect(apiRow).toContain('aria-label="Open session: Fix login"');
  expect(apiRow).toContain('<span class="t-row-title t-row-title-editor">');
  expect(apiRow).toContain('title="Fix login"');
});

test("HarnessGlyph renders SVG logos for Claude, Codex, and Antigravity instead of temp symbols", () => {
  const claude = renderToStaticMarkup(<HarnessGlyph harness="claude" />);
  const codex = renderToStaticMarkup(<HarnessGlyph harness="codex" />);
  const agy = renderToStaticMarkup(<HarnessGlyph harness="antigravity" />);
  expect(claude).toContain('aria-label="Claude Code"');
  expect(claude).toContain("<svg");
  expect(claude).toContain("#D97757");
  expect(claude).not.toContain("✻");
  expect(codex).toContain('aria-label="Codex"');
  expect(codex).toContain("<svg");
  expect(codex).toContain('fill="currentColor"');
  expect(codex).not.toContain("◎");
  expect(agy).toContain('aria-label="Antigravity"');
  expect(agy).toContain("<svg");
  expect(agy).toContain("<linearGradient");
  expect(agy).not.toContain("▲");
  const oc = renderToStaticMarkup(<HarnessGlyph harness="opencode" />);
  expect(oc).toContain('aria-label="OpenCode"');
  expect(oc).toContain("<svg");
  expect(oc).not.toContain("•");
});

test("a row that failed and is watching says both", () => {
  const html = render(row({ unread: "failed", watching: [{ kind: "monitor", label: "build" }] as any }));
  expect(html).toContain("t-unread failed");
  expect(html).toContain("t-watching");
  expect(html).not.toContain("t-ago");
  // finished while it still watches: the watching says it, no Finished mark
  expect(render(row({ unread: "finished", watching: [{ kind: "monitor", label: "build" }] as any }))).not.toContain("t-unread");
});

test("a session an agent on another computer started says so in the sidebar", () => {
  const html = render(row({ startedFrom: { runnerId: "runner-dev", computer: "dev", sessionId: "claude:d1@runner-dev", title: "Fix", approved: true } }));
  expect(html).toContain('title="Started by an agent on dev">from dev</span>');
  // in the meta, which never gives way to the title (unlike the folder)
  expect(html.slice(html.indexOf('class="t-row-meta"'))).toContain("from dev");
  expect(render(row())).not.toContain("Started by an agent");
});

test("the header names the computer whose agent started it, linking the session there when that computer is connected", async () => {
  const { StartedFromChip } = await import("./SessionHeader");
  const from = { runnerId: "runner-dev", computer: "dev", sessionId: "claude:d1@runner-dev", title: "Fix", approved: true };
  const off = renderToStaticMarkup(<StartedFromChip from={from} reachable={false} />);
  expect(off).toContain("← Started by an agent on dev");
  expect(off).toContain("you approved it");
  expect(off).not.toContain("<button");
  expect(renderToStaticMarkup(<StartedFromChip from={from} reachable />)).toContain("<button");
});
