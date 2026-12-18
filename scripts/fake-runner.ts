// A fake runner for looking at the web UI without a real harness: canned projects and sessions
// (every tool kind, markdown, thinking, notices, a subagent, a 300-message session to page), and a
// scripted streamed reply to every `send`. Dials a dev server like the real runner does.
//   TETHER_URL=http://127.0.0.1:8791 bun scripts/fake-runner.ts [runnerId]
// (TETHER_TOKEN: its token, for a local-mode server's runner-tokens.json; else "dev".)
// ASK=1 adds a session that needs you; NO_ARCHIVE=1 answers setSessionArchived as a runner from before it;
// NO_PIN=1 is a runner from before pinSession (no pin buttons);
// NO_SPAWNED=1 one from before spawnedFamily (sessions an agent started don't show under it);
// NO_STEPS=1 one from before checkpoint steps (turns only, no ⋯ on tool cards).
// FAKE_LOCAL_IMAGE=/tmp/x.png adds an Antigravity session whose reply names that image by its path
// (and a link to it, and one that isn't there): `localImage` reads it as a real runner does
// (runner/src/modules/images); NO_LOCAL_IMAGES=1 is a runner from before it.
// TETHER_TOKEN (default "dev") and RUNNER_HOME (default /home/me): for a local-mode server (the Mac
// app's), whose tokens are per runner, with a second fake as the Local runner.
// CONTEXT_USED=164000: every session's context in use (of 200k; the ring shows it, amber from 70%; pressing
// it sends /compact, which compacts here: a notice, and the context drops).
// FAKE_PEER_STARTS='[…]' (shared/peerLink.ts PeerStartRequest, or `1` for a canned one) puts hello's
// `peerStarts`: starts agents on other computers asked for, for the Mac app's approval dialog;
// answerPeerStart takes one off. runnerSettings answers peerAccess as a real runner does ("none"
// until set).
// FAKE_UPSTREAMS='[{"kind":"cloud","label":"…","connected":true}]' puts hello's `upstreams` (the other
// servers a runner also serves), FAKE_BUILD='{"commit":"…","date":"…","dirty":false,"behind":3}' its build.
//
// Checkpoint steps (claude:steps-1, codex:steps-2): a turn's steps in Diff → Turn, a diff per step,
// the tool cards' ⋯ (toolCheckpoint), a restore to a step with its undo, and the line for the agent
// in front of the next message sent (as the runner's checkpoints module and core/sendNotes.ts do).
//
// Canned screens for the redesign screenshots (scripts/redesign-shots.mjs): a busy session with tool
// cards (claude:busy-1), requests (claude:request-1: a command to approve and a subagent's question),
// a plan to review (claude:plan-1), a queue with a scheduled message (claude:queue-1), Home's inbox
// (finished, failed, watching), and canned answers for every op a screen calls: commands, sources,
// the Changes pane (git diff, status, checkpoints, PR), the Files tab, project shells (a terminal
// with canned output), and every Settings page. Nothing here runs a harness, git or a shell.

import { homedir } from "node:os";
import { Connection } from "../runner/src/core/connection";
import { readLocalImage } from "../runner/src/modules/images/read";
import type { CheckpointInfo, CheckpointList, CheckpointStep, RestoreNote, ToolCheckpoint } from "../shared/checkpoints";
import { restoreNoteLine, withRestoreNote, withSubagentsNote } from "../shared/restoreNote";
import { tetherOrigin } from "../shared/fromTether";
import { fallbackContinueText, stoppedSubagentsLine } from "../runner/src/core/live";
import { commandMenu, TETHER_NAMES, tetherRoute, type HarnessCommand } from "../shared/commands";
import type { AccountSource, BillingSource, CredentialStatus, SourceChoices } from "../shared/credentials";
import type { FallbackChain, FallbackPreset, FallbackSetup } from "../shared/fallbackChain";
import type { DirList, FileChanges, FileEntry, FileRead, FindResult } from "../shared/files";
import type { GitActionResult, GitDraft, GitStatus, PrLookup } from "../shared/gitActions";
import type { DiffFile, DiffHunk, DiffScope, GitDiff } from "../shared/gitDiff";
import type { HarnessAccount, HarnessLoginStatus } from "../shared/harnessLogin";
import type { AutoUpdateStatus, HarnessReport } from "../shared/harnessUpdates";
import { newestPage, partChunk } from "../shared/limits";
import type { MoveOptions } from "../shared/move";
import { PROTOCOL_VERSION, type RunnerSettings, type ShellInfo, type SummaryUpdate } from "../shared/protocol";
import type { Billing, HarnessCapabilities, HarnessId, LiveState, ModelList, Msg, Part, PlanUsage, QueuedMessage, Request, SessionEvent, SessionSummary, ToolPart } from "../shared/transcript";
import { addTotals, emptyTotals, USAGE_DAYS_MAX, type UsageReport, type UsageTotals } from "../shared/usage";
import { peerAccessOf, type PeerStartRequest } from "../shared/peerLink";

const url = process.env.TETHER_URL ?? "http://127.0.0.1:8791";
const runnerId = process.argv[2] ?? "fake";
const runnerName = process.env.RUNNER_NAME ?? runnerId;
const epoch = crypto.randomUUID();
let summarySeq = 0;
const now = Date.now();
// As Claude Code's adapter says it (runner/src/adapters/claude/index.ts).
const caps: HarnessCapabilities = {
  canSteer: true,
  terminal: "handoff",
  terminalHooks: true,
  subagents: { view: true, stop: true, steer: "via-parent", background: true },
  sourceSwitch: true,
  commands: true,
  move: { import: "native" },
  fork: true,
  readOnlyMode: "default",
};
/** What each harness's sessions draw from: its plan. */
const BILLING: Record<HarnessId, Billing> = {
  claude: { source: "subscription", kind: "plan", label: "Claude Max" },
  codex: { source: "subscription", kind: "plan", label: "ChatGPT Pro" },
  antigravity: { source: "subscription", kind: "plan", label: "Google AI Pro" },
  opencode: { source: "openai", kind: "apiKey", label: "OpenAI API key" },
};
/** The Claude plan's limits, as Claude Code last reported them. */
const PLAN: PlanUsage = { fiveHour: { percent: 34, resetsAt: now + 2 * 3_600_000 + 17 * 60_000, at: now }, week: { percent: 12, resetsAt: now + 4 * 86_400_000, at: now } };

interface Sess {
  summary: SessionSummary;
  messages: Msg[];
  state: LiveState;
  seq: number;
  timers: ReturnType<typeof setTimeout>[];
}
const sessions = new Map<string, Sess>();
let n = 0;
const id = (p: string) => `${p}${++n}`;

function add(summary: Partial<SessionSummary> & { id: string; title: string; projectPath: string }, messages: Msg[], state: Partial<LiveState> = {}) {
  const prefix = process.env.TITLE_PREFIX ? `${process.env.TITLE_PREFIX} ` : "";
  const harness = summary.harness ?? "claude";
  const billing = BILLING[harness];
  const s: Sess = {
    summary: { harness, nativeId: summary.id.slice(summary.id.indexOf(":") + 1), mode: "stored", status: "idle", updatedAt: now, billing, ...summary, title: `${prefix}${summary.title}` },
    messages,
    state: { mode: "stored", status: "idle", model: "haiku", modelResolved: "claude-haiku-5-5", effort: "high", permissionMode: "acceptEdits", billing, ...(harness === "claude" ? { plan: PLAN } : {}), requests: [], queue: [], ...(process.env.CONTEXT_USED ? { context: { used: Number(process.env.CONTEXT_USED), total: 200_000 } } : {}), ...state },
    seq: 0,
    timers: [],
  };
  sessions.set(s.summary.id, s);
  return s;
}

const user = (text: string, ts = now): Msg => ({ id: id("u"), role: "user", ts, parts: [{ type: "text", text }] });
const asst = (parts: Part[], ts = now): Msg => ({ id: id("a"), role: "assistant", ts, model: "claude-haiku-5-5", parts });
const tool = (name: string, kind: ToolPart["kind"], input: any, output?: string, extra: Partial<ToolPart> = {}): ToolPart => ({
  type: "tool",
  id: id("toolu_"),
  name,
  kind,
  input,
  status: "done",
  output,
  ...(kind === "shell" ? { command: input.command } : {}),
  ...(input.file_path ? { path: input.file_path } : {}),
  ...extra,
});

const P = "/home/me/code/web";
const bigOutput = Array.from({ length: 4000 }, (_, i) => `${String(i + 1).padStart(6)}→ const line${i} = "${"x".repeat(40)}";`).join("\n");

// ---------- canned sessions ----------

const showcaseId = "claude:show-1";
const childId = `claude:show-1/a1b2c3`;
add({ id: showcaseId, title: "Showcase: every kind of tool card, markdown and a subagent", projectPath: P, updatedAt: now - 60_000 }, [
  user("Fix the login bug and tell me what you changed. Also count the lines in the repo with a subagent."),
  asst([
    { type: "thinking", text: "The user wants the login bug fixed. Let me look at auth.ts first, then run the tests." },
    { type: "text", text: "I'll start by looking at **auth.ts** and the tests.\n\n- read the file\n- find the bug\n- fix it\n\n```ts\nexport function login(user: string) {\n  return check(user);\n}\n```" },
    tool("Read", "read", { file_path: `${P}/src/auth.ts` }, bigOutput, { truncated: 0 }),
    tool("Grep", "search", { pattern: "session\\.expires", path: `${P}/src` }, "src/auth.ts:12\nsrc/session.ts:40"),
    tool("Glob", "search", { pattern: "**/*.test.ts" }, "src/auth.test.ts\nsrc/session.test.ts"),
    tool("Bash", "shell", { command: "bun test src/auth.test.ts", description: "Run the auth tests" }, "bun test v1.4.2\n\nsrc/auth.test.ts:\n✗ login keeps the session [3.1ms]\n\n 0 pass\n 1 fail", { status: "error" }),
    tool("Edit", "edit", { file_path: `${P}/src/auth.ts`, old_string: "export function login(user: string) {\n  if (expired(session)) return null;\n  return check(user);\n}", new_string: "export function login(user: string) {\n  if (expired(session)) refresh(session);\n  return check(user);\n}" }, "The file was updated."),
    tool("Write", "write", { file_path: `${P}/src/refresh.ts`, content: "export function refresh(s: Session) {\n  s.expires = Date.now() + 3600_000;\n}\n" }, "File created."),
    tool("WebFetch", "fetch", { url: "https://example.com/docs/sessions", prompt: "How long do sessions last?" }, "Sessions last one hour by default."),
    tool("TodoWrite", "todo", { todos: [{ content: "Read auth.ts", status: "completed", activeForm: "Reading auth.ts" }, { content: "Fix the expiry check", status: "in_progress", activeForm: "Fixing the expiry check" }, { content: "Run the tests", status: "pending", activeForm: "Running the tests" }] }),
    tool("Agent", "task", { description: "Count lines in the repo", prompt: "Run wc -l on every source file and report the total.", subagent_type: "general-purpose" }, "There are 1,284 lines across 23 files.", { childSessionId: childId }),
    tool("mcp__github__create_issue", "other", { repo: "me/web", title: "Session expiry", labels: ["bug"] }, "Created issue #42"),
  ]),
  { id: id("n"), role: "notice", level: "warning", ts: now, parts: [{ type: "text", text: "Claude asked to run `rm -rf build` — denied: approvals aren't available in Tether yet. Switch the mode to Bypass permissions to let it act." }] },
  { id: id("n"), role: "notice", level: "info", ts: now, parts: [{ type: "text", text: "Interrupted" }] },
  asst([{ type: "text", text: "The bug was in `login`: an expired session returned `null` instead of being refreshed. I changed it to refresh the session.\n\n| File | Change |\n|---|---|\n| src/auth.ts | refresh instead of failing |\n| src/refresh.ts | new |" }]),
]);
add({ id: childId, title: "Count lines in the repo", projectPath: P, parentSessionId: showcaseId, parentToolId: "x", agentType: "general-purpose", updatedAt: now - 50_000 }, [
  user("Run wc -l on every source file and report the total."),
  asst([{ type: "thinking", text: "" }, tool("Bash", "shell", { command: "wc -l src/*.ts | tail -1" }, "  1284 total")]),
  asst([{ type: "text", text: "There are **1,284** lines across 23 files." }]),
]);

// Checkpoint steps: a finished turn with an edit, a command and a write (Claude: a point before each),
// (its Write's point late), and a Codex turn whose points are after each call, the second overlapping another.
const stepTools = {
  edit: tool("Edit", "edit", { file_path: `${P}/src/auth.ts`, old_string: "  if (expired(session)) return null;", new_string: "  if (expired(session)) refresh(session);" }, "The file was updated."),
  bash: tool("Bash", "shell", { command: "bun test src/auth.test.ts > test-output.txt", description: "Run the auth tests" }, "(no output)"),
  write: tool("Write", "write", { file_path: `${P}/src/refresh.ts`, content: "export function refresh(s: Session) {\n  s.expires = Date.now() + 3600_000;\n}\n" }, "File created."),
  cx1: tool("shell", "shell", { command: "sed -i 's/return null/refresh(session)/' src/auth.ts" }, ""),
  cx2: tool("shell", "shell", { command: "bun test > test-output.txt" }, ""),
};
add({ id: "claude:steps-1", title: "Refresh expired sessions instead of logging out", projectPath: P, updatedAt: now - 90_000 }, [
  user("People get logged out mid-checkout when their session expires. Refresh it instead.", now - 4 * 60_000),
  asst([
    { type: "text", text: "The expiry check in `login` returns `null`. I'll refresh the session there instead, add the helper, and run the tests." },
    stepTools.edit,
    stepTools.bash,
    stepTools.write,
    { type: "text", text: "Done: `login` refreshes an expired session (`src/refresh.ts`), and the auth tests pass." },
  ], now - 3 * 60_000),
]);
add({ id: "codex:steps-2", title: "Same fix on Codex", projectPath: P, harness: "codex", updatedAt: now - 100_000 }, [
  user("Refresh expired sessions instead of logging out.", now - 5 * 60_000),
  asst([stepTools.cx1, stepTools.cx2, { type: "text", text: "Patched `login` and ran the tests." }], now - 4 * 60_000),
]);
/** Per session: its checkpoints (newest first), the turn's steps, and the restore note waiting for the next message. */
const STEP_CPS: Record<string, { cps: CheckpointInfo[]; steps: Record<string, CheckpointStep[]>; note?: RestoreNote }> = {
  "claude:steps-1": {
    cps: [
      { id: "2", n: 2, kind: "turn", at: now - 4 * 60_000, endedAt: now - 3 * 60_000, prompt: "People get logged out mid-checkout when their session expires. Refresh it instead.", files: 3, steps: 3 },
      { id: "1", n: 1, kind: "turn", at: now - 60 * 60_000, endedAt: now - 58 * 60_000, prompt: "Where do sessions get their expiry time?", files: 0 },
    ],
    steps: {
      "2": [
        { id: "2.1", k: 1, toolId: stepTools.edit.id, name: "Edit", kind: "edit", label: "src/auth.ts", at: now - 4 * 60_000 + 20_000, files: 1, point: "before", targeted: true },
        { id: "2.2", k: 2, toolId: stepTools.bash.id, name: "Bash", kind: "shell", label: "bun test src/auth.test.ts > test-output.txt", at: now - 4 * 60_000 + 40_000, files: 1, point: "before", gapBefore: 1 },
        // Its point finished after the call began (late): no step restore.
        { id: "2.3", k: 3, toolId: stepTools.write.id, name: "Write", kind: "write", label: "src/refresh.ts", at: now - 4 * 60_000 + 60_000, files: 1, point: "before", targeted: true, late: true },
      ],
    },
  },
  "codex:steps-2": {
    cps: [{ id: "1", n: 1, kind: "turn", at: now - 5 * 60_000, endedAt: now - 4 * 60_000, prompt: "Refresh expired sessions instead of logging out.", files: 2, steps: 2 }],
    steps: {
      "1": [
        { id: "1.1", k: 1, toolId: stepTools.cx1.id, name: "shell", kind: "shell", label: "sed -i 's/return null/refresh(session)/' src/auth.ts", at: now - 5 * 60_000 + 20_000, files: 1, point: "afterPrevious" },
        { id: "1.2", k: 2, toolId: stepTools.cx2.id, name: "shell", kind: "shell", label: "bun test > test-output.txt", at: now - 5 * 60_000 + 40_000, files: 1, point: "afterPrevious", overlap: true },
      ],
    },
  },
};
const DIFF_OUTPUT = diffFile("test-output.txt", "added", [hunk(0, 1, "", ["+bun test v1.4.2", "+", "+src/auth.test.ts:", "+✓ login refreshes an expired session [2.4ms]", "+", "+ 3 pass", "+ 0 fail"])]);
function stepDiff(sessionId: string, checkpoint: string | undefined, step: string | undefined): GitDiff | undefined {
  const sc = STEP_CPS[sessionId];
  if (!sc) return undefined;
  const cp = sc.cps.find((c) => c.id === (checkpoint ?? sc.cps[0]!.id));
  const base = { scope: "turn" as const, state: "ok" as const, root: P, branch: "fix/session-expiry" };
  if (!cp) return { ...base, state: "noBase", files: [], added: 0, removed: 0 };
  const st = step ? sc.steps[cp.id]?.find((x) => x.id === step) : undefined;
  const label = cp.kind === "restore" ? "restore" : `turn ${cp.n}`;
  const files = st
    ? st.label.includes("auth.ts") ? [DIFF_AUTH] : st.label.includes("refresh") ? [DIFF_REFRESH] : [DIFF_OUTPUT]
    : cp.kind === "restore" ? [DIFF_OUTPUT, DIFF_REFRESH].map((f) => ({ ...f, status: "deleted" as const, added: 0, removed: f.added, hunks: f.hunks?.map((h) => ({ ...h, header: `@@ -1,${h.newLines} +0,0 @@`, oldStart: 1, oldLines: h.newLines, newStart: 0, newLines: 0, lines: h.lines.map((l) => `-${l.slice(1)}`) })) }))
    : cp.files ? [DIFF_AUTH, DIFF_OUTPUT, DIFF_REFRESH] : [];
  return { ...base, checkpoint: cp.id, base: st ? `${label} · step ${st.k}: ${st.point === "afterPrevious" ? "after the previous step" : "before"} → after` : `${label}: before → after`, files, added: files.reduce((n, f) => n + f.added, 0), removed: files.reduce((n, f) => n + f.removed, 0) };
}

// A lead session with subagents (one running) and sessions its agent started with tether_start
// (SPEC §6a): ordinary sessions in the lists, under the lead too (spawnedFamily).
const leadId = "claude:lead-1";
const spawnedBy: Record<string, string> = {};
add({ id: leadId, title: "Lead: split the refactor across agents", projectPath: P, updatedAt: now - 5_000 }, [
  user("Split the refactor: port the API client on Codex, write migration tests on Antigravity, and look around with subagents."),
  asst([{ type: "text", text: "Started three sessions and a few subagents. I'll report back as they finish." }]),
]);
["Find every caller of fetchJson", "Map the auth module", "List flaky tests", "Read the migration docs", "Check bundle size", "Scan for dead code", "Summarize open TODOs"].forEach((title, i) =>
  add({ id: `${leadId}/sub-${i}`, title, projectPath: P, parentSessionId: leadId, parentToolId: `t${i}`, agentType: i % 2 ? "Explore" : "general-purpose", updatedAt: now - 10_000 - i * 60_000, ...(i === 2 ? { status: "running" as const } : {}) }, [user(title)], i === 2 ? { status: "running", mode: "live" } : {}),
);
for (const [sid, title, harness, status] of [
  ["codex:spawn-1", "Port the API client to the new fetch wrapper", "codex", "running"],
  ["antigravity:spawn-2", "Write migration tests", "antigravity", "idle"],
  ["claude:spawn-3", "Update the docs for the new client", "claude", "idle"],
] as const) {
  add({ id: sid, title, projectPath: P, harness, updatedAt: now - 8_000, status }, [user(`From "Lead": ${title}.`), asst([{ type: "text", text: "On it." }])], { status, ...(status === "running" ? { mode: "live" as const } : {}) });
  spawnedBy[sid] = leadId;
}

const long: Msg[] = [];
for (let i = 0; i < 150; i++) {
  long.push(user(`Question ${i + 1}: what about item ${i + 1}?`, now - (300 - i) * 60_000));
  long.push(asst([{ type: "text", text: `Answer ${i + 1}. ${"Some longer explanation of the point. ".repeat(1 + (i % 7))}` }, ...(i % 5 === 0 ? [tool("Bash", "shell", { command: `echo ${i}` }, `${i}`)] : [])], now - (300 - i) * 60_000));
}
add({ id: "claude:long-1", title: "Long session (300 messages)", projectPath: P, updatedAt: now - 3_600_000 }, long);
// For scroll checks (scripts/scroll-jank.mjs): 240 messages of very different heights, from a line
// to several screens: long markdown, code blocks, tool cards with output and diffs.
const words = "the session keeps its place while older pages arrive and rows are measured as they mount".split(" ");
const prose = (i: number, n: number) => Array.from({ length: n }, (_, k) => words[(i * 7 + k) % words.length]).join(" ");
const code = (i: number, lines: number) => "```ts\n" + Array.from({ length: lines }, (_, k) => `export const v${i}_${k} = compute(${k}, "${"y".repeat(k % 30)}");`).join("\n") + "\n```";
const mixed: Msg[] = [];
for (let i = 0; i < 120; i++) {
  const t = now - (240 - i) * 60_000;
  mixed.push(user(i % 9 === 0 ? `Q${i + 1}. ${prose(i, 120)}` : `Q${i + 1}. ${prose(i, 8 + (i % 13))}`, t));
  const parts: Part[] = [{ type: "text", text: `A${i + 1}. ${prose(i, 30 + ((i * 37) % 400))}\n\n${i % 3 === 0 ? code(i, 5 + ((i * 11) % 50)) : "- one\n- two\n- three"}\n\n${prose(i + 1, (i * 13) % 200)}` }];
  if (i % 4 === 1) parts.push(tool("Bash", "shell", { command: `grep -rn item${i} src` }, Array.from({ length: 30 + (i % 40) }, (_, k) => `src/f${k}.ts:${k}: item${i}`).join("\n")));
  if (i % 6 === 2) parts.push(tool("Edit", "edit", { file_path: `${P}/src/m${i}.ts`, old_string: "a\nb\nc\nd", new_string: "a\nB\nc\nD\ne" }, "The file was updated."));
  if (i % 5 === 3) parts.push(tool("Read", "read", { file_path: `${P}/src/r${i}.ts` }, "1\tline\n2\tline"));
  mixed.push(asst(parts, t));
}
add({ id: "claude:scroll-1", title: "Scroll fixture (240 mixed messages)", projectPath: P, updatedAt: now - 30_000 }, mixed);
// A huge session for memory and paging checks, with HUGE=<pairs> (1500 makes 3000 messages): big
// tool cards, diffs, and an image every 25 prompts.
const HUGE = Number(process.env.HUGE ?? 0);
if (HUGE > 0) {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><rect width="600" height="400" fill="#4a8"/><text x="20" y="200" font-size="40">img</text></svg>').toString("base64");
  const huge: Msg[] = [];
  for (let i = 0; i < HUGE; i++) {
    const t = now - (2 * HUGE - i) * 60_000;
    huge.push(i % 25 === 7 ? { ...user(`Q${i + 1} with an image`, t), parts: [{ type: "text", text: `Q${i + 1} with an image` }, { type: "image", mimeType: "image/svg+xml", data: svg }] } : user(`Q${i + 1}. ${prose(i, 8 + (i % 13))}`, t));
    const parts: Part[] = [{ type: "text", text: `A${i + 1}. ${prose(i, 30 + ((i * 37) % 400))}\n\n${i % 3 === 0 ? code(i, 5 + ((i * 11) % 50)) : "- one\n- two"}` }];
    if (i % 2 === 1) parts.push(tool("Bash", "shell", { command: `grep -rn item${i} src` }, Array.from({ length: 60 + (i % 80) }, (_, k) => `src/f${k}.ts:${k}: item${i} ${"z".repeat(k % 50)}`).join("\n")));
    if (i % 3 === 2) parts.push(tool("Edit", "edit", { file_path: `${P}/src/m${i}.ts`, old_string: Array.from({ length: 40 }, (_, k) => `old line ${k}`).join("\n"), new_string: Array.from({ length: 45 }, (_, k) => `new line ${k} ${k % 3 ? "same" : "changed"}`).join("\n") }, "The file was updated."));
    if (i % 5 === 3) parts.push(tool("Read", "read", { file_path: `${P}/src/r${i}.ts` }, Array.from({ length: 200 }, (_, k) => `${k}\tline ${k}`).join("\n")));
    huge.push(asst(parts, t));
  }
  add({ id: "claude:huge-1", title: `Huge fixture (${2 * HUGE} messages)`, projectPath: P, updatedAt: now - 20_000 }, huge);
}
// An ordinary chat of short rows, with SHORT=<pairs> (1000 makes 2000 rows of about 130 px): a
// fling crosses many rows, so the window's overshoot and trims show (scroll-jank.mjs).
if (process.env.SHORT) {
  const short: Msg[] = [];
  const pairs = Number(process.env.SHORT);
  for (let i = 0; i < pairs; i++) {
    const t = now - (2 * pairs - i) * 60_000;
    short.push(user(`Q${i + 1}. ${prose(i, 6 + (i % 7))}`, t));
    short.push(asst([{ type: "text", text: `A${i + 1}. ${prose(i, 20 + (i % 30))}` }], t));
  }
  add({ id: "claude:shortchat-1", title: `Short rows (${2 * pairs})`, projectPath: P, updatedAt: now - 10_000 }, short);
}
{
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><rect width="600" height="400" fill="#4a8"/></svg>').toString("base64");
  const imgs: Msg[] = [];
  for (let i = 0; i < 80; i++) { imgs.push({ ...user(`Q${i} img`), parts: [{ type: "text", text: `Q${i} img` }, { type: "image", mimeType: "image/svg+xml", data: svg }] }); imgs.push(asst([{ type: "text", text: prose(i, 150) }])); }
  add({ id: "claude:img-1", title: "Images", projectPath: P, updatedAt: now - 15_000 }, imgs);
}
add({ id: "claude:short-1", title: "Rename the settings page", projectPath: "/home/me/code/api", updatedAt: now - 2 * 86_400_000 }, [user("Rename the settings page to Preferences."), asst([{ type: "text", text: "Done: renamed in 3 files." }])]);
add({ id: "claude:short-2", title: "Rename the settings page", projectPath: "/home/me/code/api", updatedAt: now - 2 * 86_400_000 }, [user("Rename the settings page to Preferences."), asst([{ type: "text", text: "Done: renamed in 3 files." }])]);
// A session that can't start: the same error kept many times (an older runner), with and without its
// prefix and across a message that failed. `send` here fails the same way.
const FAILS = "This session uses OpenAI API key, which isn't set. Set it in Credentials, or use Move to continue on another source. Nothing was sent.";
const failure = (text: string, ts = now): Msg => ({ id: `n-${id("e")}`, role: "notice", level: "error", ts, parts: [{ type: "text", text }] });
add({ id: "claude:fail-1", title: "Can't start", projectPath: P, updatedAt: now - 40_000 }, [
  user("Fix the build."),
  failure(`Couldn't start Claude Code: ${FAILS}`),
  failure(`Couldn't start Claude Code: ${FAILS}`),
  failure(FAILS),
  user("Try again."),
  failure(`Couldn't start Claude Code: ${FAILS}`),
  failure(`Couldn't start Claude Code: ${FAILS}`),
], { error: FAILS });
if (process.env.ASK) {
  const edit = tool("Edit", "edit", { file_path: `${P}/src/session.ts`, old_string: "export const TTL = 30 * 60_000;", new_string: "export const TTL = 60 * 60_000;" }, undefined, { status: "running" });
  add({ id: "claude:ask-1", title: "Needs an answer", projectPath: P, updatedAt: now - 30_000, requests: 1, status: "waiting" }, [user("Make sessions last an hour."), asst([{ type: "text", text: "The lifetime is one constant in `src/session.ts`." }, edit])], {
    status: "waiting",
    mode: "live",
    requests: [{ id: "req-ask-edit", sessionId: "claude:ask-1", kind: "approval", tool: "Edit", toolKind: "edit", path: `${P}/src/session.ts`, input: edit.input, toolId: edit.id, openedAt: now - 30_000 }],
  });
}
add({ id: "claude:empty-1", title: "A session with a very long title that must be cut with an ellipsis on a phone screen", projectPath: "/home/me/scratch", updatedAt: now - 20 * 86_400_000 }, []);

// ---------- canned screens (scripts/redesign-shots.mjs) ----------

const LIVE = { mode: "live" as const, model: "opus", modelResolved: "claude-opus-5-5", effort: "high", context: { used: Number(process.env.CONTEXT_USED ?? 61_400), total: 200_000 } };

// A busy session: finished tool cards, a running command, a running subagent, todos, thinking, markdown.
const busyId = "claude:busy-1";
{
  const t0 = now - 6 * 60_000;
  const running = tool("Bash", "shell", { command: "bun test tests/auth.test.ts --rerun-each 20", description: "Run the auth tests 20 times" }, "bun test v1.3.4\n\ntests/auth.test.ts:\n✓ login > signs a user in [0.41ms]\n✓ login > keeps an expired session [0.88ms]\n✓ logout > clears the session [0.12ms]", { status: "running", canBackground: true });
  add({ id: busyId, title: "Refresh expired sessions instead of logging people out", projectPath: P, updatedAt: now - 2_000, status: "running" }, [
    user("People get logged out in the middle of checkout when their session expires. Refresh the session instead, keep the public API as it is, and add a test.", t0),
    asst([
      { type: "thinking", text: "An expired session makes `login` return null, which the checkout page treats as signed out. The fix is to refresh it in place. I should check who else calls `expired()` before changing anything." },
      { type: "text", text: "I'll look at how sessions expire first, then fix `login` and cover it with a test." },
      tool("Glob", "search", { pattern: "src/**/*.ts" }, "src/auth.ts\nsrc/session.ts\nsrc/sessionStore.ts\nsrc/checkout/cart.ts\nsrc/checkout/tax.ts\nsrc/api/server.ts"),
      tool("Read", "read", { file_path: `${P}/src/auth.ts` }, "     1→import { expired, type Session } from \"./session\";\n     2→import { check } from \"./users\";\n     3→\n     4→/** Signs a user in. */\n     5→export function login(user: string, session: Session) {\n     6→  if (expired(session)) return null;\n     7→  return check(user, session);\n     8→}"),
      tool("Grep", "search", { pattern: "expired\\(", path: `${P}/src`, output_mode: "content" }, "src/auth.ts:6:  if (expired(session)) return null;\nsrc/session.ts:14:export const expired = (s: Session) => s.expires < Date.now();\nsrc/checkout/cart.ts:31:  if (expired(cart.session)) throw new SignedOut();"),
    ], t0 + 20_000),
    asst([
      { type: "text", text: "Found it. `login()` gives up on an expired session:\n\n```ts\nif (expired(session)) return null;\n```\n\nand `cart.ts` turns that `null` into **Signed out**. Plan:\n\n1. Refresh the session in place (new `src/refresh.ts`)\n2. Move the session store under `src/session/`\n3. Add a test for an expired session\n\n> The public API (`login`, `logout`) keeps its signature." },
      tool("Edit", "edit", { file_path: `${P}/src/auth.ts`, old_string: "/** Signs a user in. */\nexport function login(user: string, session: Session) {\n  if (expired(session)) return null;", new_string: "/** Signs a user in, refreshing a session that has expired instead of failing. */\nexport function login(user: string, session: Session) {\n  if (expired(session)) refresh(session);" }, "The file was updated."),
      tool("Write", "write", { file_path: `${P}/src/refresh.ts`, content: "import type { Session } from \"./session\";\n\n/** How long a refreshed session lasts. */\nexport const SESSION_MS = 60 * 60 * 1000;\n\n/** Gives an expired session another hour. */\nexport function refresh(s: Session) {\n  s.expires = Date.now() + SESSION_MS;\n}\n" }, "File created."),
      tool("Bash", "shell", { command: "git mv src/sessionStore.ts src/session/store.ts", description: "Move the session store" }, ""),
      tool("TodoWrite", "todo", { todos: [
        { content: "Find why expired sessions log people out", status: "completed", activeForm: "Finding why expired sessions log people out" },
        { content: "Refresh the session in login()", status: "completed", activeForm: "Refreshing the session in login()" },
        { content: "Add a test for an expired session", status: "in_progress", activeForm: "Adding a test for an expired session" },
        { content: "Check other callers of expired()", status: "pending", activeForm: "Checking other callers of expired()" },
      ] }),
      tool("Agent", "task", { description: "Check other callers of expired()", prompt: "Find every caller of expired() and say which would log people out.", subagent_type: "Explore" }, undefined, { status: "running", childSessionId: `${busyId}/agent-a1` }),
      { type: "thinking", text: "The test passes once; running it 20 times will show whether the timing is still flaky." },
      running,
    ], t0 + 90_000),
  ], { ...LIVE, status: "running" });
  sessions.get(busyId)!.messages.at(-1)!.streaming = true;
  add({ id: `${busyId}/agent-a1`, title: "Check other callers of expired()", projectPath: P, parentSessionId: busyId, parentToolId: "x", agentType: "Explore", updatedAt: now - 3_000, status: "running" }, [
    user("Find every caller of expired() and say which would log people out."),
    asst([tool("Grep", "search", { pattern: "expired\\(", path: `${P}/src` }, "src/auth.ts:6\nsrc/checkout/cart.ts:31")]),
  ], { ...LIVE, status: "running" });
  add({ id: `${busyId}/agent-a0`, title: "Read the CI logs", projectPath: P, parentSessionId: busyId, parentToolId: "y", agentType: "general-purpose", updatedAt: now - 4 * 60_000 }, [
    user("Read the last three CI runs' logs and list the failing tests."),
    asst([{ type: "text", text: "Only `checkout > keeps the cart` failed, in 2 of 3 runs." }]),
  ]);
}

// Waiting for you: a command to approve, and a question from its subagent (a subagent's request shows in its parent too).
const requestId = "claude:request-1";
{
  const rm = tool("Bash", "shell", { command: "rm -rf build dist .cache/turbo", description: "Remove old build output" }, undefined, { status: "running" });
  const childSid = `${requestId}/agent-c1`;
  add({ id: requestId, title: "Clean up old build artifacts", projectPath: P, updatedAt: now - 90_000, status: "waiting", requests: 2 }, [
    user("The repo is 9 GB. Clean out old build output and caches we don't need."),
    asst([
      tool("Bash", "shell", { command: "du -sh build dist .cache/* node_modules | sort -h", description: "Size the build folders" }, "180M\tdist\n1.2G\tbuild\n1.4G\t.cache/turbo\n2.1G\tnode_modules\n3.6G\t.cache/vite"),
      { type: "text", text: "Most of it is **build output** and **caches**. I'll remove the build folders first; a subagent is checking which caches are safe to clear." },
      tool("Agent", "task", { description: "Survey caches", prompt: "List the caches under .cache and node_modules and which tools need them.", subagent_type: "general-purpose" }, undefined, { status: "running", childSessionId: childSid }),
      rm,
    ]),
  ], {
    ...LIVE,
    status: "waiting",
    requests: [
      { id: "req-shell-1", sessionId: requestId, kind: "approval", tool: "Bash", toolKind: "shell", command: rm.command, input: rm.input, toolId: rm.id, reason: "This command deletes files, which needs your approval in Ask first mode.", openedAt: now - 90_000 },
      {
        id: "req-question-1",
        sessionId: childSid,
        kind: "question",
        tool: "AskUserQuestion",
        agent: "Survey caches",
        question: "Which caches should I clear too?",
        options: ["Only Turbo's", "Turbo and Vite", "None"],
        questions: [{ question: "Which caches should I clear too?", header: "Caches", options: [{ label: "Only Turbo's", description: ".cache/turbo, 1.4 GB; the next build is slower" }, { label: "Turbo and Vite", description: "also .cache/vite, 5 GB together" }, { label: "None", description: "keep every cache" }] }],
        openedAt: now - 60_000,
      },
    ],
    permissionMode: "default",
  });
  add({ id: childSid, title: "Survey caches", projectPath: P, parentSessionId: requestId, parentToolId: "z", agentType: "general-purpose", updatedAt: now - 60_000, status: "waiting" }, [user("List the caches under .cache and node_modules and which tools need them.")], { ...LIVE, status: "waiting" });
}

// A plan to review (ExitPlanMode), as Claude Code's adapter asks it (runner/src/adapters/claude/requests.ts).
const planId = "claude:plan-1";
const PLAN_TEXT = `# Rate limiting for the public API

Requests to \`/api/*\` have no limit today, so one client can starve the others. This adds a per-key limit with clear errors, without touching the handlers.

## Approach

1. **A token bucket per API key**, kept in Redis so every instance shares it
2. A middleware in front of the router that takes a token or answers \`429\`
3. Limits per plan, read from \`config/limits.ts\`

| Plan | Requests per minute | Burst |
|---|---|---|
| Free | 60 | 20 |
| Pro | 600 | 100 |
| Internal | unlimited | – |

## Changes

- \`src/api/middleware/rateLimit.ts\` (new): the bucket and the middleware
- \`src/api/server.ts\`: mount it before the router
- \`config/limits.ts\` (new): the table above
- \`src/api/errors.ts\`: a \`RateLimited\` error with \`Retry-After\`

## Tests

- A burst over the limit gets \`429\` with \`Retry-After\`
- Tokens come back over time
- Internal keys are never limited

## Risks

- Redis down: **fail open** (log and let the request through), so an outage doesn't take the API with it
- Clock skew between instances: buckets use Redis time, not the instance's
`;
{
  const exit = tool("ExitPlanMode", "other", { plan: PLAN_TEXT }, undefined, { status: "running" });
  add({ id: planId, title: "Add rate limiting to the public API", projectPath: "/home/me/code/api", updatedAt: now - 4 * 60_000, status: "waiting", requests: 1 }, [
    user("Plan rate limiting for the public API. Don't change anything yet."),
    asst([
      { type: "thinking", text: "Plan mode: read the router and the config, then propose." },
      tool("Read", "read", { file_path: "/home/me/code/api/src/api/server.ts" }, "     1→import { router } from \"./router\";\n     2→export const app = serve({ fetch: router.fetch });"),
      tool("Grep", "search", { pattern: "redis", path: "/home/me/code/api/src" }, "src/cache.ts:3:import { createClient } from \"redis\";"),
      { type: "text", text: "The API already has a Redis client for its cache, so the limiter can share it. Here's my plan." },
      exit,
    ]),
  ], {
    ...LIVE,
    status: "waiting",
    permissionMode: "plan",
    requests: [{ id: "req-plan-1", sessionId: planId, kind: "approval", tool: "ExitPlanMode", input: { plan: PLAN_TEXT }, toolId: exit.id, title: "Claude's plan is ready", plan: PLAN_TEXT, approveMode: "default", approveAs: [{ id: "acceptEdits", label: "Approve and accept edits", description: "Leave plan mode; file edits go ahead without asking" }], openedAt: now - 4 * 60_000 }],
  });
}

// A queue: two messages waiting for the running turn, and one scheduled for tomorrow morning.
const queueId = "claude:queue-1";
const tomorrow9 = (() => {
  const d = new Date(now + 86_400_000);
  d.setHours(9, 0, 0, 0);
  return d.getTime();
})();
add({ id: queueId, title: "Migrate the settings store to SQLite", projectPath: P, updatedAt: now - 10_000, status: "running", queued: 2, scheduledAt: tomorrow9 }, [
  user("Move the settings store from settings.json to SQLite, with a migration for existing files.", now - 3 * 60_000),
  asst([
    { type: "text", text: "Writing the migration first, then switching the store over." },
    tool("Write", "write", { file_path: `${P}/src/settings/migrate.ts`, content: "export async function migrate(db: Database, json: string) {\n  const old = JSON.parse(json);\n  for (const [k, v] of Object.entries(old)) db.run(\"insert into settings values (?, ?)\", [k, JSON.stringify(v)]);\n}\n" }, "File created."),
    tool("Bash", "shell", { command: "bun test tests/settings.test.ts", description: "Run the settings tests" }, "bun test v1.3.4\n\ntests/settings.test.ts:\n✓ reads a setting [0.31ms]", { status: "running" }),
  ], now - 2 * 60_000),
], {
  ...LIVE,
  status: "running",
  queue: [
    { id: "q-1", text: "Also add a migration test for an empty settings file.", queuedAt: now - 100_000 },
    { id: "q-2", text: "When that passes, run the whole suite and open a draft PR.", queuedAt: now - 60_000 },
    { id: "q-3", text: "Check whether last night's CI run is green and summarize any failures.", queuedAt: now - 50_000, at: tomorrow9 },
  ],
});
sessions.get(queueId)!.messages.at(-1)!.streaming = true;

// The plan limit on a fallback chain (SPEC §10): Claude Code's limit reply is its text and its error,
// shown once; background subagents the limit stopped are listed in Tether's continue (claude:limit-1),
// or in a line in front of your resent message (claude:limit-2).
const LIMIT = "You've hit your 5-hour limit · resets 7:30am (UTC)";
const STOPPED = [
  { childId: "claude:limit-1/a1", title: "Audit the auth middleware", agentType: "general-purpose", resumeId: "a4c1f09e2b7d35a18" },
  { childId: "claude:limit-1/a2", title: "Write tests for token refresh", agentType: "general-purpose", resumeId: "a9e27b10c4f8d6e53" },
];
const hop = (text: string): Msg => ({ id: `n-${id("h")}`, role: "notice", level: "info", ts: now - 60_000, parts: [{ type: "text", text }] });
add({ id: "claude:limit-1", title: "Harden the auth flow", projectPath: P, updatedAt: now - 60_000 }, [
  user("Harden the auth flow: audit the middleware and add tests for token refresh, in parallel.", now - 400_000),
  asst([tool("Agent", "agent", { description: "Audit the auth middleware", run_in_background: true }, "Async agent launched successfully."), tool("Agent", "agent", { description: "Write tests for token refresh", run_in_background: true }, "Async agent launched successfully."), { type: "text", text: "Both subagents are working in the background." }], now - 390_000),
  { id: id("a"), role: "assistant", ts: now - 70_000, model: "claude-haiku-5-5", parts: [{ type: "text", text: LIMIT }], error: LIMIT },
  hop("Step 1 hit its limit. Switched to step 2 · Claude (work). The turn already acted, so Tether asked it to continue where it stopped and resume the 2 background subagents the limit stopped."),
  // As the store reads it (adapters/claude/content.ts): Tether's, its marker off.
  { ...user(tetherOrigin(fallbackContinueText(STOPPED))!.text, now - 59_000), origin: { kind: "tether" } },
  asst([{ type: "text", text: "Resuming both subagents with SendMessage; their work so far is saved." }], now - 58_000),
]);
add({ id: "claude:limit-2", title: "Status of the auth work", projectPath: P, updatedAt: now - 50_000 }, [
  user("How are the two subagents doing?", now - 80_000),
  { id: id("a"), role: "assistant", ts: now - 79_000, model: "claude-haiku-5-5", parts: [{ type: "text", text: LIMIT }], error: LIMIT },
  hop("Step 1 hit its limit. Switched to step 2 · Claude (work). Resending your message, with a note on the 2 background subagents the limit stopped."),
  user(withSubagentsNote(stoppedSubagentsLine(STOPPED), "How are the two subagents doing?"), now - 59_000),
  asst([{ type: "text", text: "The plan limit stopped both; I'm resuming them now." }], now - 58_000),
]);

// Home's inbox: a finished turn and a failed one nobody has looked at, and one watching a build.
add({ id: "claude:done-1", title: "Bump dependencies and fix the type errors", projectPath: "/home/me/code/api", updatedAt: now - 12 * 60_000, unread: "finished" }, [
  user("Bump every dependency to its latest minor version and fix what breaks."),
  asst([tool("Bash", "shell", { command: "bun update && bunx tsc --noEmit" }, "Updated 14 packages\nsrc/cache.ts(12,7): error TS2345"), { type: "text", text: "Updated **14** packages and fixed the one type error in `src/cache.ts`. All 86 tests pass." }]),
]);
const FAILED = "API Error: 529 Overloaded. Claude's servers are busy; try again in a moment.";
add({ id: "claude:failed-2", title: "Deploy the preview to staging", projectPath: P, updatedAt: now - 25 * 60_000, unread: "failed", failure: FAILED }, [
  user("Deploy this branch's preview to staging and post the link."),
  asst([tool("Bash", "shell", { command: "bun run deploy:preview" }, "Building… done in 41s\nUploading 212 files…")]),
  failure(FAILED, now - 25 * 60_000),
]);
add({ id: "claude:watch-1", title: "Babysit the nightly build", projectPath: P, updatedAt: now - 40 * 60_000, watching: { n: 1, label: "Waiting for the nightly build to finish" } }, [
  user("Watch tonight's build and tell me if it fails."),
  asst([{ type: "text", text: "I'm watching the build log; I'll report when it ends." }]),
], { watching: [{ kind: "monitor", label: "Waiting for the nightly build to finish" }] });

// ---------- canned data for the other ops ----------

const SOURCES: Record<HarnessId, SourceChoices> = {
  claude: {
    options: [
      { source: "subscription", billing: BILLING.claude, probe: "signedIn" },
      { source: "account:5f0c2a1e-8b7d-4c3e-9a21-6d4e8f1b2c3a", billing: { source: "account:5f0c2a1e-8b7d-4c3e-9a21-6d4e8f1b2c3a", kind: "plan", label: "Claude Team · work@example.com" }, probe: "signedIn" },
      { source: "anthropic", billing: { source: "anthropic", kind: "apiKey", label: "Anthropic API key" } },
      { source: "azure", billing: { source: "azure", kind: "provider", label: "Azure" }, deployments: [{ name: "claude-sonnet", model: "claude-sonnet-5-5" }] },
    ],
    default: "subscription",
  },
  codex: { options: [{ source: "subscription", billing: BILLING.codex, probe: "signedIn" }, { source: "azure", billing: { source: "azure", kind: "provider", label: "Azure" }, deployments: [{ name: "gpt-5-mini", model: "gpt-5-mini" }] }], default: "subscription" },
  antigravity: { options: [{ source: "subscription", billing: BILLING.antigravity }], default: "subscription" },
  opencode: { options: [{ source: "openai", billing: BILLING.opencode }, { source: "anthropic", billing: { source: "anthropic", kind: "apiKey", label: "Anthropic API key" } }], default: "openai" },
};
const EXTRA_ACCOUNT: AccountSource = "account:5f0c2a1e-8b7d-4c3e-9a21-6d4e8f1b2c3a";

/** Claude Code's own list, as its SDK reports it (skills marked, the user's and plugins' custom). */
const HARNESS_COMMANDS: HarnessCommand[] = [
  { name: "compact", description: "Clear the conversation but keep a summary of it in context", args: "[instructions]" },
  { name: "context", description: "Show how full the context is, by kind" },
  { name: "init", description: "Write a CLAUDE.md with notes about this codebase" },
  { name: "goal", description: "Set a goal Claude keeps working toward", args: "[<condition> | clear]" },
  { name: "review", description: "Review a pull request", args: "<pr>" },
  { name: "security-review", description: "Look for security problems in the changes on this branch" },
  { name: "ultrareview", description: "Start a cloud agent that finds and verifies bugs in your branch" },
  { name: "frontend-design", description: "Build distinctive, production-grade web interfaces", skill: true },
  { name: "grill-me", description: "Interview me relentlessly about a plan before building it", skill: true },
  { name: "release-notes", description: "Draft release notes from the commits since the last tag", skill: true, args: "[tag]" },
  { name: "superpowers:brainstorm", description: "Turn a rough idea into a design through questions", skill: true },
  { name: "pr-comments", description: "Fetch the comments on a GitHub pull request", custom: true },
  { name: "deploy-staging", description: "Deploy this branch to staging (project command)", custom: true, args: "[service]" },
];
/** Its TUI-only commands, as the runner's adapter lists them (CLAUDE_TERMINAL_COMMANDS, a few). */
const TERMINAL_COMMANDS: HarnessCommand[] = [
  { name: "doctor", description: "Health-check your setup and fix issues", terminal: "opens" },
  { name: "hooks", description: "View hook configurations for tool events", terminal: "opens", typed: true },
  { name: "memory", description: "Edit CLAUDE.md files and memory settings", terminal: "opens", typed: true },
  { name: "skills", description: "List available skills", terminal: "opens", typed: true },
  { name: "tasks", description: "View and manage this session's background work", terminal: "opens", typed: true },
  { name: "config", description: "Open settings", terminal: "needs" },
  { name: "plugin", description: "Manage Claude Code plugins", terminal: "needs" },
  { name: "upgrade", description: "Upgrade your plan", terminal: "needs" },
];
/** The menu as the runner builds it (commandMenu): Tether's own first, then the harness's. */
const COMMANDS: HarnessCommand[] = commandMenu(HARNESS_COMMANDS, (n, a) => tetherRoute(n, a, TETHER_NAMES.claude), TERMINAL_COMMANDS, TETHER_NAMES.claude);

// The session folder as the Files tab and the Changes pane see it: the same small repo for every session.
const FILES: Record<string, string> = {
  "README.md": `# web

The storefront: product pages, the cart and checkout, and the session layer they share.

## Getting started

\`\`\`sh
bun install
bun dev          # http://localhost:5173
bun test         # unit tests
\`\`\`

## Layout

- \`src/auth.ts\`: signing in and out
- \`src/session.ts\` and \`src/session/\`: sessions and where they're kept
- \`src/checkout/\`: the cart, tax and payment
- \`tests/\`: one file per module

## Sessions

A session lasts an hour. An expired one is **refreshed** on the next sign-in rather than dropped, so nobody is logged out halfway through checkout.
`,
  "package.json": `{
  "name": "web",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "vite build",
    "test": "bun test"
  },
  "dependencies": {
    "zod": "^3.25.0"
  },
  "devDependencies": {
    "typescript": "^5.9.2",
    "vite": "^7.1.0"
  }
}
`,
  "tsconfig.json": `{
  "compilerOptions": { "target": "ESNext", "module": "ESNext", "strict": true, "noEmit": true }
}
`,
  ".gitignore": "node_modules\ndist\nbuild\n.cache\n",
  ".github/workflows/ci.yml": "name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: oven-sh/setup-bun@v2\n      - run: bun install && bun test\n",
  "src/auth.ts": `import { refresh } from "./refresh";
import { expired, type Session } from "./session";
import { check } from "./users";

/** Signs a user in, refreshing a session that has expired instead of failing. */
export function login(user: string, session: Session) {
  if (expired(session)) refresh(session);
  return check(user, session);
}

/** Signs a user out: the session ends now. */
export function logout(session: Session) {
  session.expires = 0;
}
`,
  "src/refresh.ts": `import type { Session } from "./session";

/** How long a refreshed session lasts. */
export const SESSION_MS = 60 * 60 * 1000;

/** Gives an expired session another hour. */
export function refresh(s: Session) {
  s.expires = Date.now() + SESSION_MS;
}
`,
  "src/session.ts": `export interface Session {
  id: string;
  user: string;
  expires: number;
}

export const TTL = 60 * 60_000;

export const newSession = (user: string): Session => ({ id: crypto.randomUUID(), user, expires: Date.now() + TTL });

export const expired = (s: Session) => s.expires < Date.now();
`,
  "src/session/store.ts": `import type { Session } from "../session";

const sessions = new Map<string, Session>();

export const getSession = (id: string) => sessions.get(id);
export const putSession = (s: Session) => sessions.set(s.id, s);
`,
  "src/users.ts": `import type { Session } from "./session";

export const check = (user: string, s: Session) => s.user === user;
`,
  "src/checkout/cart.ts": `import { expired, type Session } from "../session";

export class SignedOut extends Error {}

export interface Cart {
  session: Session;
  items: { sku: string; qty: number; price: number }[];
}

export function total(cart: Cart) {
  if (expired(cart.session)) throw new SignedOut();
  return cart.items.reduce((sum, i) => sum + i.qty * i.price, 0);
}
`,
  "src/checkout/tax.ts": `/** Sales tax for a postcode, as a fraction. */
export async function lookupTax(postcode: string): Promise<number> {
  const r = await fetch(\`/api/tax?postcode=\${encodeURIComponent(postcode)}\`);
  return (await r.json()).rate;
}
`,
  "src/api/server.ts": `import { router } from "./router";

export const app = Bun.serve({ port: 3000, fetch: router.fetch });
`,
  "tests/auth.test.ts": `import { describe, expect, test } from "bun:test";
import { login } from "../src/auth";
import { newSession } from "../src/session";

const fresh = () => newSession("ada");

describe("login", () => {
  test("signs a user in", () => {
    expect(login("ada", fresh())).toBeTruthy();
  });

  test("keeps an expired session", () => {
    const s = fresh();
    s.expires = Date.now() - 1;
    expect(login("ada", s)).toBeTruthy();
    expect(s.expires).toBeGreaterThan(Date.now());
  });
});
`,
  "tests/checkout.test.ts": `import { expect, test } from "bun:test";
import { total } from "../src/checkout/cart";
import { newSession } from "../src/session";

test("adds up the cart", () => {
  expect(total({ session: newSession("ada"), items: [{ sku: "a", qty: 2, price: 5 }] })).toBe(10);
});
`,
  "notes/todo.md": "- [ ] Refresh tokens on the API too\n- [ ] Drop the old session store once nothing imports it\n",
  "bun.lock": "{\n  \"lockfileVersion\": 1\n}\n",
};
/** Folders only `hidden` lists: ignored ones. */
const IGNORED_DIRS = ["node_modules", "dist"];
const CHANGES: FileChanges = {
  repo: true,
  files: { "src/auth.ts": "modified", "src/refresh.ts": "added", "src/session/store.ts": "renamed", "tests/auth.test.ts": "modified", notes: "untracked" },
  folders: ["notes"],
};

function listDir(path: string, hidden: boolean): DirList {
  const at = path.replace(/^\/+|\/+$/g, "");
  const prefix = at ? `${at}/` : "";
  const dirs = new Set<string>();
  const files: FileEntry[] = [];
  for (const [p, text] of Object.entries(FILES)) {
    if (!p.startsWith(prefix)) continue;
    const rest = p.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash >= 0) dirs.add(rest.slice(0, slash));
    else files.push({ name: rest, kind: "file", size: new TextEncoder().encode(text).length });
  }
  if (at && !dirs.size && !files.length) throw new Error(`No such folder: ${at}`);
  const entries: FileEntry[] = [...[...dirs].map((name): FileEntry => ({ name, kind: "dir" })), ...(hidden && !at ? IGNORED_DIRS.map((name): FileEntry => ({ name, kind: "dir", ignored: true })) : []), ...files]
    .filter((e) => hidden || !e.name.startsWith("."))
    .sort((a, b) => (a.kind === "dir" ? 0 : 1) - (b.kind === "dir" ? 0 : 1) || a.name.localeCompare(b.name));
  return { path: at, entries, repo: true };
}

/** A hunk from git's lines; its counts are worked out from them. */
function hunk(oldStart: number, newStart: number, context: string, lines: string[]): DiffHunk {
  const oldLines = lines.filter((l) => l[0] === " " || l[0] === "-").length;
  const newLines = lines.filter((l) => l[0] === " " || l[0] === "+").length;
  return { header: `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@${context ? ` ${context}` : ""}`, oldStart, oldLines, newStart, newLines, lines };
}
function diffFile(path: string, status: DiffFile["status"], hunks: DiffHunk[], extra: Partial<DiffFile> = {}): DiffFile {
  const all = hunks.flatMap((h) => h.lines);
  return { path, status, added: all.filter((l) => l[0] === "+").length, removed: all.filter((l) => l[0] === "-").length, hunks, ...extra };
}
const DIFF_AUTH = diffFile("src/auth.ts", "modified", [
  hunk(1, 1, "", [
    "+import { refresh } from \"./refresh\";",
    " import { expired, type Session } from \"./session\";",
    " import { check } from \"./users\";",
    " ",
    "-/** Signs a user in. */",
    "+/** Signs a user in, refreshing a session that has expired instead of failing. */",
    " export function login(user: string, session: Session) {",
    "-  if (expired(session)) return null;",
    "+  if (expired(session)) refresh(session);",
    "   return check(user, session);",
    " }",
    " ",
  ]),
]);
const DIFF_REFRESH = diffFile("src/refresh.ts", "added", [hunk(0, 1, "", FILES["src/refresh.ts"]!.trimEnd().split("\n").map((l) => `+${l}`))]);
const DIFF_STORE = diffFile("src/session/store.ts", "renamed", [
  hunk(1, 1, "", [
    "-import type { Session } from \"./session\";",
    "+import type { Session } from \"../session\";",
    " ",
    " const sessions = new Map<string, Session>();",
    " ",
  ]),
], { oldPath: "src/sessionStore.ts" });
const DIFF_TEST = diffFile("tests/auth.test.ts", "modified", [
  hunk(7, 7, "describe(\"login\", () => {", [
    "   test(\"signs a user in\", () => {",
    "     expect(login(\"ada\", fresh())).toBeTruthy();",
    "   });",
    " ",
    "-  test.skip(\"keeps an expired session\", () => {});",
    "+  test(\"keeps an expired session\", () => {",
    "+    const s = fresh();",
    "+    s.expires = Date.now() - 1;",
    "+    expect(login(\"ada\", s)).toBeTruthy();",
    "+    expect(s.expires).toBeGreaterThan(Date.now());",
    "+  });",
    " });",
  ]),
]);
const DIFF_PKG = diffFile("package.json", "modified", [hunk(9, 9, "", ["   \"dependencies\": {", "-    \"zod\": \"^3.24.1\"", "+    \"zod\": \"^3.25.0\"", "   },"])]);

const CHECKPOINTS: CheckpointInfo[] = [
  { id: "cp-3", n: 3, kind: "turn", at: now - 6 * 60_000, prompt: "People get logged out in the middle of checkout when their session expires…", files: 4, open: true },
  { id: "cp-2", n: 2, kind: "turn", at: now - 55 * 60_000, endedAt: now - 52 * 60_000, prompt: "Bump zod to the latest minor version", files: 1 },
  { id: "cp-1", n: 1, kind: "turn", at: now - 2 * 3_600_000, endedAt: now - 2 * 3_600_000 + 4 * 60_000, prompt: "Where do sessions get their expiry time?", files: 0 },
];

function gitDiff(scope: DiffScope, checkpoint?: string): GitDiff {
  const base = { scope, state: "ok" as const, root: P, branch: "fix/session-expiry" };
  const files =
    scope === "branch"
      ? [DIFF_AUTH, DIFF_REFRESH, DIFF_STORE, DIFF_TEST, DIFF_PKG]
      : scope === "agent"
        ? [{ ...DIFF_AUTH, by: "agent" as const }, { ...DIFF_REFRESH, by: "agent" as const }, { ...DIFF_STORE, by: "maybe" as const }, { ...DIFF_TEST, by: "agent" as const }]
        : scope === "turn"
          ? checkpoint === "cp-2"
            ? [DIFF_PKG]
            : checkpoint === "cp-1"
              ? []
              : [DIFF_AUTH, DIFF_REFRESH, DIFF_STORE, DIFF_TEST]
          : [DIFF_AUTH, DIFF_REFRESH, DIFF_STORE, DIFF_TEST];
  const cp = scope === "turn" ? CHECKPOINTS.find((c) => c.id === (checkpoint ?? "cp-3")) : undefined;
  if (scope === "turn" && !cp) return { ...base, state: "noBase", files: [], added: 0, removed: 0 };
  return {
    ...base,
    ...(scope === "branch" ? { base: "origin/main" } : cp ? { checkpoint: cp.id, base: cp.open ? `turn ${cp.n}: before → now` : `turn ${cp.n}: before → after` } : {}),
    files,
    added: files.reduce((n, f) => n + f.added, 0),
    removed: files.reduce((n, f) => n + f.removed, 0),
  };
}
const GIT_STATUS: GitStatus = { state: "ok", root: P, branch: "fix/session-expiry", head: "a1b2c3d", upstream: "origin/fix/session-expiry", ahead: 2, behind: 1, defaultBranch: "main", origin: true, changed: 4, branchFiles: 5, branchCommits: 3, identity: "Dev <dev@example.com>" };
const PR: PrLookup = { gh: "ok", pr: { number: 231, url: "https://github.com/example/web/pull/231", title: "Refresh expired sessions instead of logging people out", state: "open", checks: "pending", branch: "fix/session-expiry" }, at: now };

// ---------- terminals ----------

const shells: ShellInfo[] = [{ id: "sh-1", projectPath: P, n: 1, command: "bash" }];
const attaches = new Map<string, { shell: boolean; line: string; text: string }>();
const PROMPT = "\x1b[1;32mme@fakehost\x1b[0m:\x1b[1;34m~/code/web\x1b[0m$ ";
const SHELL_SCREEN = [
  `${PROMPT}ls`,
  "README.md  bun.lock  \x1b[1;34mnotes\x1b[0m  package.json  \x1b[1;34msrc\x1b[0m  \x1b[1;34mtests\x1b[0m  tsconfig.json",
  `${PROMPT}git status`,
  "On branch fix/session-expiry",
  "Your branch is ahead of 'origin/fix/session-expiry' by 2 commits.",
  "",
  "Changes to be committed:",
  "\t\x1b[32mnew file:   src/refresh.ts\x1b[0m",
  "\t\x1b[32mrenamed:    src/sessionStore.ts -> src/session/store.ts\x1b[0m",
  "",
  "Changes not staged for commit:",
  "\t\x1b[31mmodified:   src/auth.ts\x1b[0m",
  "\t\x1b[31mmodified:   tests/auth.test.ts\x1b[0m",
  "",
  "Untracked files:",
  "\t\x1b[31mnotes/\x1b[0m",
  "",
  `${PROMPT}bun test`,
  "\x1b[1mbun test\x1b[0m \x1b[2mv1.3.4 (b5bb5b5b)\x1b[0m",
  "",
  "tests/auth.test.ts:",
  "\x1b[32m✓\x1b[0m login > signs a user in \x1b[2m[0.41ms]\x1b[0m",
  "\x1b[32m✓\x1b[0m login > keeps an expired session \x1b[2m[0.88ms]\x1b[0m",
  "",
  "tests/checkout.test.ts:",
  "\x1b[32m✓\x1b[0m adds up the cart \x1b[2m[0.12ms]\x1b[0m",
  "",
  "\x1b[32m 3 pass\x1b[0m",
  " 0 fail",
  " 5 expect() calls",
  "Ran 3 tests across 2 files. \x1b[2m[38.00ms]\x1b[0m",
  PROMPT,
].join("\r\n");
const TUI_SCREEN = ["\x1b[38;5;208m✻\x1b[0m Welcome to \x1b[1mClaude Code\x1b[0m", "", "  /help for help, /status for your current setup", "", "  cwd: /home/me/code/web", "", "\x1b[2m────────────────────────────────────────\x1b[0m", "> "].join("\r\n");
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "");
function termOut(attachId: string, s: string) {
  const a = attaches.get(attachId);
  if (!a) return;
  a.text += s;
  conn.send({ t: "term", attachId, data: b64(s) });
}
function termIn(attachId: string, data: string) {
  const a = attaches.get(attachId);
  if (!a) return;
  for (const ch of Buffer.from(data, "base64").toString("utf8")) {
    if (ch === "\r" || ch === "\n") {
      const cmd = a.line.trim();
      a.line = "";
      termOut(attachId, `\r\n${cmd ? `${cmd.split(/\s+/)[0]}: the fake runner runs nothing\r\n` : ""}${a.shell ? PROMPT : "> "}`);
    } else if (ch === "\x7f") {
      if (a.line) (a.line = a.line.slice(0, -1)), termOut(attachId, "\b \b");
    } else if (ch >= " ") {
      a.line += ch;
      termOut(attachId, ch);
    }
  }
}

// ---------- settings ----------

let credentials: CredentialStatus = {
  anthropic: { set: true, last4: "7Qx2" },
  openai: { set: false },
  azure: { set: true, last4: "a9F3", endpoint: "https://contoso-ai.openai.azure.com/openai/v1", deployments: [{ name: "gpt-5-mini", model: "gpt-5-mini", type: "global" }, { name: "claude-sonnet", model: "claude-sonnet-5-5", api: "chat" }], blockAnthropic: true, keys: [{ id: "default", name: "Primary", set: true, last4: "a9F3" }, { id: "k-eu", name: "EU resource", set: true, last4: "Lm04" }] },
  bedrock: { set: false, settings: { region: "us-east-1", auth: "profile", profile: "default", models: [{ id: "us.anthropic.claude-sonnet-5-5-v1:0", harness: "claude", alias: "sonnet" }] } },
};
const LOGINS: Record<HarnessId, HarnessLoginStatus> = {
  claude: { state: "signedIn", email: "dev@example.com", plan: "Claude Max", organization: "Example Labs" },
  codex: { state: "signedIn", email: "dev@example.com", plan: "ChatGPT Pro" },
  antigravity: { state: "signedOut" },
  opencode: { state: "signedIn", organization: "Anthropic, OpenAI" },
};
const ACCOUNTS: HarnessAccount[] = [{ source: EXTRA_ACCOUNT, status: { state: "signedIn", email: "work@example.com", plan: "Claude Team", organization: "Example Inc", displayName: "Work" }, available: true, probe: "signedIn" }];
let settings: RunnerSettings = { backgroundSubagents: false, conciseReplies: true };
let auto: AutoUpdateStatus = { enabled: false, last: { at: now - 3 * 86_400_000, results: [{ id: "codex", name: "Codex", from: "0.163.0", to: "0.164.0", ok: true }] } };
const harnessReport = (): HarnessReport => ({
  checkedAt: Date.now() - 4 * 60_000,
  harnesses: [
    { id: "claude", name: "Claude Code", pkg: "@anthropic-ai/claude-code", installed: "2.1.312", latest: "2.1.320", status: "available", method: "native", path: "/home/me/.local/share/claude/versions/2.1.312", updatable: true, command: "claude update", note: "New sessions use it at once; running ones when they next start." },
    { id: "codex", name: "Codex", pkg: "@openai/codex", installed: "0.164.0", latest: "0.164.0", status: "current", method: "npm", path: "/home/me/.nvm/versions/node/v22.22.2/lib/node_modules/@openai/codex", updatable: true, command: "npm i -g @openai/codex@latest" },
    { id: "opencode", name: "OpenCode", pkg: "opencode-ai", installed: "1.4.2", latest: "1.4.6", status: "available", method: "bun", path: "/home/me/.bun/install/global/node_modules/opencode-ai", updatable: true, command: "bun add -g opencode-ai@latest" },
    { id: "antigravity", name: "Antigravity", pkg: "antigravity", status: "missing", method: "unknown", updatable: false },
    { id: "claude-agent-sdk", name: "Claude Agent SDK", pkg: "@anthropic-ai/claude-agent-sdk", installed: "0.3.14", latest: "0.3.14", status: "current", method: "bundled", updatable: false, note: "Comes with Tether's runner: a Tether update moves it." },
  ],
  auto,
});
const CHAIN: FallbackChain = { enabled: false, steps: [{ harness: "claude", source: "subscription", model: "opus", effort: "high" }, { harness: "claude", source: EXTRA_ACCOUNT, model: "opus", effort: "high" }, { harness: "claude", source: "anthropic", model: "sonnet" }] };
let presets: FallbackPreset[] = [{ id: "p-1", name: "Plan, then work account, then key", steps: CHAIN.steps }];

/** A number in [0, 1) that is always the same for the same text. */
function hash01(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0) / 2 ** 32;
}
function usageTotals(seed: string, quiet = true): UsageTotals {
  const t = emptyTotals();
  if (quiet && hash01(`${seed}z`) < 0.12) return t;
  const r = (k: string) => hash01(seed + k);
  const requests = Math.round(80 + 520 * r("q"));
  t.requests = requests;
  t.input = requests * Math.round(700 + 900 * r("i"));
  t.output = requests * Math.round(300 + 600 * r("o"));
  t.cacheRead = requests * Math.round(25_000 + 30_000 * r("c"));
  t.cacheWrite = requests * Math.round(1_000 + 2_000 * r("w"));
  t.usd = Math.round((t.input * 5 + t.output * 25 + t.cacheRead * 0.5 + t.cacheWrite * 6.25) / 1e4) / 100;
  t.savings = Math.round((t.cacheRead * 4.5) / 1e4) / 100;
  const key = r("k") < 0.3 ? 0.25 : 0;
  t.sources.plan = { requests: Math.round(requests * (1 - key)), usd: t.usd * (1 - key), unpriced: 0 };
  t.sources.key = { requests: requests - t.sources.plan.requests, usd: t.usd * key, unpriced: 0 };
  return t;
}
function share(t: UsageTotals, f: number): UsageTotals {
  const out = emptyTotals();
  for (const k of ["input", "output", "cacheRead", "cacheWrite", "requests", "unpriced"] as const) out[k] = Math.round(t[k] * f);
  out.usd = Math.round(t.usd * f * 100) / 100;
  out.savings = Math.round(t.savings * f * 100) / 100;
  for (const s of ["plan", "key", "provider", "unknown"] as const) out.sources[s] = { requests: Math.round(t.sources[s].requests * f), usd: Math.round(t.sources[s].usd * f * 100) / 100, unpriced: 0 };
  return out;
}
function usage(a: { days?: number; timeZone?: string }): UsageReport {
  const days = Math.min(Math.max(1, Number(a.days) || USAGE_DAYS_MAX), USAGE_DAYS_MAX);
  let timeZone = "UTC";
  try {
    timeZone = new Intl.DateTimeFormat("en-US", { timeZone: a.timeZone || "UTC" }).resolvedOptions().timeZone;
  } catch {}
  const day = (t: number) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(t);
  const byDay = Array.from({ length: days }, (_, i) => {
    const d = day(now - (days - 1 - i) * 86_400_000);
    // The last two days always have some: an empty today looks like a broken scan.
    return { day: d, ...usageTotals(d, i < days - 2) };
  });
  const total = emptyTotals();
  for (const d of byDay) addTotals(total, d);
  const models: [HarnessId, string, number][] = [["claude", "claude-opus-5-5", 0.56], ["claude", "claude-sonnet-5-5", 0.24], ["codex", "gpt-5.5", 0.14], ["claude", "claude-haiku-5-5", 0.06]];
  const projects: [string | undefined, string, number, number?][] = [[P, "web", 0.48], ["/home/me/code/api", "api", 0.29], ["/home/me/scratch", "scratch", 0.11], [undefined, "4 other projects", 0.12, 4]];
  return {
    days,
    timeZone,
    from: byDay[0]!.day,
    to: byDay.at(-1)!.day,
    total,
    byDay,
    byModel: models.map(([harness, model, f]) => ({ harness, model, ...share(total, f) })),
    byProject: projects.map(([path, name, f, others]) => ({ ...(path ? { path } : {}), name, ...(others ? { others } : {}), ...share(total, f) })),
    ledger: { usd: 18.42, sessions: 3, complete: true },
    plans: [
      { harness: "claude", label: "Claude Max", plan: PLAN },
      { harness: "codex", label: "ChatGPT Pro", plan: { fiveHour: { percent: 8, resetsAt: now + 3 * 3_600_000, at: now }, week: { percent: 31, resetsAt: now + 2 * 86_400_000, at: now } } },
    ],
    scan: { running: false, files: 1843, done: 1843, at: Date.now() - 40_000, ms: 2_300, errors: 0 },
  };
}
const MODELS_CODEX: ModelList = {
  models: [
    { id: "gpt-5.5", label: "GPT-5.5", efforts: ["low", "medium", "high", "xhigh"] },
    { id: "gpt-5.5-codex", label: "GPT-5.5 Codex", efforts: ["low", "medium", "high", "xhigh"] },
    { id: "gpt-5-mini", label: "GPT-5 mini", efforts: ["low", "medium", "high"] },
  ],
  efforts: ["low", "medium", "high", "xhigh"].map((e) => ({ id: e, label: { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high" }[e]! })),
  permissionModes: [
    { id: "untrusted", label: "Ask first" },
    { id: "on-request", label: "Ask when needed" },
    { id: "never", label: "Never ask" },
  ],
};

// ---------- starts other computers' agents asked for (the Mac app's approval dialog) ----------

const CANNED_START: PeerStartRequest = {
  id: "ps-1",
  fromRunner: { id: "runner-devbox", name: "devbox" },
  fromSession: { id: "claude:7f3a2c@runner-devbox", title: "Release checklist" },
  folder: "/Users/me/code/site",
  harness: "claude",
  model: "opus",
  effort: "high",
  mode: "acceptEdits",
  modeWords: "edits without asking, asks for commands",
  source: "subscription",
  title: "Check the Mac build",
  prompt:
    "The release build fails only on macOS. In /Users/me/code/site, run `bun run build:mac` and read the error. It's probably the codesign step: check scripts/sign.mjs against the notarization notes in docs/release.md, fix what's wrong, and run the build again until it passes. Don't push; tell me what you changed and paste the last 20 lines of the build output. If it needs the signing identity or a password, stop and say so rather than guessing.",
  at: Date.now(),
  expiresAt: Date.now() + 10 * 60_000,
};
let peerStarts: PeerStartRequest[] = !process.env.FAKE_PEER_STARTS ? [] : process.env.FAKE_PEER_STARTS === "1" ? [CANNED_START] : JSON.parse(process.env.FAKE_PEER_STARTS);

// ---------- wire ----------

const conn = new Connection({
  url,
  token: process.env.TETHER_TOKEN ?? "dev",
  hello: async () => ({
    id: runnerId,
    name: runnerName,
    hostname: "fakehost",
    version: "0.0.0",
    userHome: process.env.RUNNER_HOME ?? "/home/me",
    protocol: PROTOCOL_VERSION,
    harnesses: [
      { id: "claude", version: "2.1.312" },
      { id: "codex", version: "0.164.0" },
      { id: "opencode", version: "1.4.2" },
    ],
    git: true,
    gitActions: true,
    agentDiff: true,
    files: true,
    ...(process.env.NO_LOCAL_IMAGES ? {} : { localImages: true }),
    archiveWorktree: true,
    ...(process.env.NO_FOLDER_COMMANDS ? {} : { folderCommands: true }),
    // So Settings → Azure offers Copy (a well-formed key; nothing is ever sealed with it here).
    azureCopyKey: "MCowBQYDK2VuAyEAq7Zf3mPkV0x9cT2hN4sWbY1dRu8eJlGoXa6iKvLwMzQ",
    shared: [{ email: "sam@example.com", access: "drive" }, { email: "lee@example.com", access: "view" }],
    ...(process.env.FAKE_UPSTREAMS ? { upstreams: JSON.parse(process.env.FAKE_UPSTREAMS) } : {}),
    ...(process.env.FAKE_BUILD ? { build: JSON.parse(process.env.FAKE_BUILD) } : {}),
    ...(process.env.NO_PIN ? {} : { pinning: true }),
    ...(process.env.NO_SPAWNED ? {} : { spawnedFamily: true }),
    ...(process.env.NO_STEPS ? {} : { checkpointSteps: true }),
    ...(peerStarts.length ? { peerStarts } : {}),
  }),
  onDetach: (ids) => ids.forEach((a) => attaches.delete(a)),
  onRpc: async (op, args) => {
    try {
      return { ok: true, data: await handle(op, args as any) };
    } catch (e) {
      // Say what the UI asked that isn't canned here, so a screen's missing data shows in the log.
      if ((e as Error).message.startsWith("fake runner doesn't know")) console.log(`unknown op: ${op} ${JSON.stringify(args)}`);
      return { ok: false, error: (e as Error).message };
    }
  },
  onState: (c) => c && summary({ kind: "all", epoch, seq: summarySeq, sessions: summaries() }),
});

const all = () => [...sessions.values()].map((s) => s.summary);
// As the real runner's list: archived sessions only while they need you, work or are open (search finds the rest).
const watched = new Set<string>();
// Side chats are left out of the lists (listSessions sideOf has them).
const summaries = () => all().filter((s) => !s.sideOf && (!s.archived || s.status !== "idle" || !!s.requests || watched.has(s.id)));
function summary(u: SummaryUpdate) {
  conn.send({ t: "summary", summary: u });
}
function upsert(s: Sess) {
  s.summary = { ...s.summary, updatedAt: Date.now(), status: s.state.status, mode: s.state.mode };
  summary({ kind: "upsert", epoch, seq: ++summarySeq, sessions: [s.summary] });
}
function emit(s: Sess, event: SessionEvent) {
  // Apply to our copy (as the real core does), then send.
  if (event.type === "msg") {
    const i = s.messages.findIndex((m) => m.id === event.msg.id);
    if (i >= 0) s.messages[i] = event.msg;
    else s.messages.push(event.msg);
  } else if (event.type === "delta") {
    const m = s.messages.find((x) => x.id === event.msgId)!;
    const p = m.parts[event.part] as { text: string };
    p.text += event.text;
  } else if (event.type === "tool") {
    const m = s.messages.find((x) => x.id === event.msgId)!;
    m.parts = m.parts.map((p) => (p.type === "tool" && p.id === event.toolId ? { ...p, ...event.patch } : p));
  } else if (event.type === "state") {
    s.state = { ...s.state, ...event.state };
  }
  conn.send({ t: "event", sessionId: s.summary.id, seq: ++s.seq, event });
}
const get = (sid: string) => {
  const s = sessions.get(sid);
  if (!s) throw new Error("No such session.");
  return s;
};
/** The session's queue changed: its state, and the row's counts (queued, the next scheduled time). */
function setQueue(s: Sess, queue: QueuedMessage[], gone?: { id: string; how: "sent" | "cancelled" }) {
  emit(s, { type: "state", state: { queue, ...(gone ? { queueGone: [...(s.state.queueGone ?? []), gone].slice(-5) } : {}) } });
  const at = queue.flatMap((m) => (m.at !== undefined ? [m.at] : []));
  s.summary = { ...s.summary, queued: queue.filter((m) => m.at === undefined).length || undefined, scheduledAt: at.length ? Math.min(...at) : undefined };
  upsert(s);
}
const MODELS: ModelList = {
  models: [
    { id: "opus", label: "Opus 5.5", resolved: "claude-opus-5-5", efforts: ["low", "medium", "high", "xhigh", "max"] },
    { id: "sonnet", label: "Sonnet 5.5", resolved: "claude-sonnet-5-5", efforts: ["low", "medium", "high", "xhigh", "max"] },
    { id: "haiku", label: "Haiku 5.5", resolved: "claude-haiku-5-5", efforts: ["low", "medium", "high"] },
  ],
  efforts: ["low", "medium", "high", "xhigh", "max"].map((e) => ({ id: e, label: { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" }[e]! })),
  permissionModes: [
    { id: "default", label: "Ask first" },
    { id: "acceptEdits", label: "Accept edits" },
    { id: "plan", label: "Plan" },
    { id: "bypassPermissions", label: "Bypass permissions" },
  ],
};

// Images a reply names by a path here (SPEC §10 "Images on the runner").
const localImage = process.env.FAKE_LOCAL_IMAGE;
if (localImage) {
  const name = localImage.slice(localImage.lastIndexOf("/") + 1);
  add({ id: "antigravity:images-1", harness: "antigravity", title: "Foliation logo concepts", projectPath: "/home/me/code/foliation", updatedAt: now - 30_000 }, [
    user("Make four logo concepts for Foliation and show me them in a grid."),
    asst([
      { type: "text", text: `Here are the four concepts in one grid:\n\n![Foliation logo concepts 1–4](${localImage})\n\nThe full-size file: [${name}](${localImage})\n\nAn earlier draft I deleted: ![First draft](${localImage.replace(/(\.[a-z]+)$/i, "_old$1")})` },
    ]),
  ]);
}

async function handle(op: string, a: any): Promise<unknown> {
  switch (op) {
    case "ping":
      return { runnerId, at: Date.now() };
    case "listProjects": {
      const by = new Map<string, { path: string; name: string; harnesses: ["claude"]; updatedAt: number; sessions: number }>();
      for (const s of sessions.values()) {
        if (s.summary.parentSessionId) continue;
        const p = by.get(s.summary.projectPath) ?? { path: s.summary.projectPath, name: s.summary.projectPath.split("/").pop()!, harnesses: ["claude"], updatedAt: 0, sessions: 0 };
        p.sessions++;
        p.updatedAt = Math.max(p.updatedAt, s.summary.updatedAt);
        by.set(p.path, p);
      }
      return { projects: [...by.values()].sort((x, y) => y.updatedAt - x.updatedAt) };
    }
    case "planUsages": {
      // The same main login on every fake runner (Home shows it once), plus a second plan and Codex.
      const h = 3_600_000;
      return { plans: [
        { harness: "claude", source: "subscription", identity: { email: "first@email.com", organization: "first@email.com's Organization", accountId: "a".repeat(64) }, tier: "max", plan: { fiveHour: { percent: 34, resetsAt: Date.now() + 2 * h, at: Date.now() }, week: { percent: 52, resetsAt: Date.now() + 60 * h, at: Date.now() } } },
        { harness: "claude", source: "account:22222222-0000-0000-0000-000000000000", identity: { email: "first@g.email", organization: "Team", accountId: "b".repeat(64) }, tier: "pro", plan: { fiveHour: { percent: 88, resetsAt: Date.now() + h }, week: { percent: 71, resetsAt: Date.now() + 90 * h } } },
        { harness: "codex", source: "subscription", tier: "plus", plan: { fiveHour: { percent: 12, resetsAt: Math.floor(Date.now() / h) * h + 3 * h }, week: { percent: 30, resetsAt: Math.floor(Date.now() / h) * h + 100 * h } } },
      ] };
    }
    case "searchTranscripts": {
      // What the runner's search module does, over the canned messages: text parts only.
      const q = String(a.query ?? "").trim().toLowerCase();
      if (q.length < 2) return { hits: [] };
      const hits = [];
      for (const x of sessions.values()) {
        if (x.summary.parentSessionId || x.summary.sideOf) continue;
        const said = x.messages.flatMap((m) => (m.role === "user" || m.role === "assistant" ? [{ role: m.role, text: m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(" ").replace(/\s+/g, " ") }] : []));
        const found = said.filter((m) => m.text.toLowerCase().includes(q));
        if (!found.length && !x.summary.title.toLowerCase().includes(q)) continue;
        const cut = (t: string) => { const i = t.toLowerCase().indexOf(q); const st = Math.max(0, i - 40); return `${st ? "…" : ""}${t.slice(st, st + 160)}${st + 160 < t.length ? "…" : ""}`; };
        hits.push({ sessionId: x.summary.id, title: x.summary.title, projectPath: x.summary.projectPath, harness: x.summary.harness, updatedAt: x.summary.updatedAt, count: found.length, snippets: found.slice(0, 3).map((m) => ({ role: m.role, text: cut(m.text) })) });
      }
      return { hits: hits.sort((x, y) => y.updatedAt - x.updatedAt).slice(0, 40) };
    }
    case "listSessions": {
      if (a.sideOf) return { sessions: all().filter((s) => s.sideOf === a.sideOf).sort((x, y) => y.updatedAt - x.updatedAt) };
      let list = a.parentSessionId || a.projectPath || a.query ? all().filter((s) => !s.sideOf) : summaries();
      if (a.projectPath && !a.query) list = list.filter((s) => !s.archived);
      if (a.parentSessionId) list = list.filter((s) => s.parentSessionId === a.parentSessionId);
      if (a.projectPath) list = list.filter((s) => s.projectPath === a.projectPath && !s.parentSessionId);
      if (a.query) list = list.filter((s) => s.title.toLowerCase().includes(String(a.query).toLowerCase()));
      list.sort((x, y) => y.updatedAt - x.updatedAt);
      return a.parentSessionId || a.projectPath || a.query ? { sessions: list } : { sessions: list, epoch, seq: summarySeq };
    }
    case "subscribe": {
      const s = get(a.sessionId);
      watched.add(s.summary.id);
      const page = newestPage(s.messages, a.limit ?? 50);
      return { session: s.summary, capabilities: caps, messages: page.messages, hasOlder: page.hasOlder, state: s.state, seq: s.seq };
    }
    case "history": {
      const s = get(a.sessionId);
      const i = s.messages.findIndex((m) => m.id === a.before);
      if (i < 0) throw new Error("That message is gone.");
      await Bun.sleep(300);
      return newestPage(s.messages.slice(0, i), a.limit ?? 50);
    }
    case "localImage": {
      if (process.env.NO_LOCAL_IMAGES) throw new Error("Unknown op: localImage");
      const s = get(a.sessionId);
      return readLocalImage({ src: a.src, folder: s.summary.projectPath, home: homedir(), messages: s.messages, offset: a.offset, version: a.version });
    }
    case "fullPart": {
      const m = get(a.sessionId).messages.find((x) => x.id === a.msgId);
      const part = m?.parts[a.part];
      if (!part) throw new Error("No such part.");
      return partChunk(part, a.offset);
    }
    case "spawnedFamily": {
      const up = spawnedBy[a.sessionId] ? sessions.get(spawnedBy[a.sessionId]!)?.summary : undefined;
      const kids = Object.entries(spawnedBy).flatMap(([k, p]) => (p === a.sessionId && sessions.get(k) && !sessions.get(k)!.summary.archived ? [sessions.get(k)!.summary] : []));
      return { ...(up ? { parent: { id: up.id, title: up.title } } : {}), children: kids.sort((x, y) => y.updatedAt - x.updatedAt) };
    }
    case "listCommands":
      get(a.sessionId);
      return { commands: COMMANDS };
    // A draft's menu: the folder's, with no session (as runner/src/core/commands.ts folder()).
    case "listFolderCommands": {
      await Bun.sleep(150);
      const path = String(a.projectPath ?? "").replace(/^~/, "/home/me");
      if (!path.startsWith("/")) return { commands: [] };
      return { commands: a.harness === "claude" ? COMMANDS : commandMenu(HARNESS_COMMANDS.filter((c) => c.skill), (n, x) => tetherRoute(n, x, TETHER_NAMES[a.harness as HarnessId] ?? {}), [], TETHER_NAMES[a.harness as HarnessId] ?? {}) };
    }
    case "listModels":
      await Bun.sleep(200);
      return a.harness === "codex" ? MODELS_CODEX : MODELS;
    case "newSession": {
      if (!String(a.projectPath).startsWith("/") && !String(a.projectPath).startsWith("~")) throw new Error(`No such folder: ${a.projectPath}`);
      const s = add({ id: `claude:${crypto.randomUUID()}`, title: "New session", projectPath: String(a.projectPath).replace(/^~/, "/home/me"), updatedAt: Date.now() }, [], { mode: "live", model: a.model ?? "default", permissionMode: a.permissionMode ?? "default" });
      upsert(s);
      return { sessionId: s.summary.id };
    }
    case "send": {
      // After a restore, the line for the agent goes in front (the runner's core/sendNotes.ts).
      const sc = STEP_CPS[a.sessionId];
      const note = sc?.note;
      if (sc) sc.note = undefined;
      return send(get(a.sessionId), a.text, note ? withRestoreNote(restoreNoteLine(note), a.text) : undefined);
    }
    case "interrupt": {
      const s = get(a.sessionId);
      s.timers.splice(0).forEach(clearTimeout);
      const last = s.messages.at(-1);
      if (last?.streaming) emit(s, { type: "msg", msg: { ...last, streaming: false } });
      emit(s, { type: "msg", isNew: true, msg: { id: id("n"), role: "notice", level: "info", ts: Date.now(), parts: [{ type: "text", text: "Interrupted" }] } });
      emit(s, { type: "state", state: { status: "idle" } });
      upsert(s);
      return null;
    }
    case "setSessionArchived": {
      if (process.env.NO_ARCHIVE) throw new Error(`This runner doesn't know "${op}". Update and restart it.`);
      if (typeof a.archived !== "boolean") throw new Error("archived must be true or false.");
      const s = get(a.sessionId);
      if (!!s.summary.archived === a.archived) return null;
      s.summary = { ...s.summary, archived: a.archived || undefined, ...(a.archived ? { pinned: undefined } : {}) };
      if (summaries().includes(s.summary)) summary({ kind: "upsert", epoch, seq: ++summarySeq, sessions: [s.summary] });
      else summary({ kind: "remove", epoch, seq: ++summarySeq, ids: [s.summary.id] });
      return null;
    }
    case "pinSession": {
      if (typeof a.pinned !== "boolean") throw new Error("pinned must be true or false.");
      const s = get(a.sessionId);
      if (!!s.summary.pinned === a.pinned) return null;
      if (a.pinned && s.summary.archived) throw new Error("Unarchive the session to pin it.");
      s.summary = { ...s.summary, pinned: a.pinned ? Date.now() : undefined };
      summary({ kind: "upsert", epoch, seq: ++summarySeq, sessions: [s.summary] });
      return null;
    }
    case "setModel":
      emit(get(a.sessionId), { type: "state", state: { model: a.model, modelResolved: MODELS.models.find((m) => m.id === a.model)?.resolved } });
      return null;
    case "setEffort":
      emit(get(a.sessionId), { type: "state", state: { effort: a.effort } });
      return null;
    case "setPermissionMode":
      emit(get(a.sessionId), { type: "state", state: { permissionMode: a.mode } });
      return null;

    // ---------- sessions ----------
    case "unsubscribe":
      watched.delete(a.sessionId);
      return null;
    case "setRead": {
      const s = get(a.sessionId);
      if (a.read && !s.summary.unread) return null;
      s.summary = { ...s.summary, unread: a.read ? undefined : "finished", ...(a.read ? { failure: undefined } : {}) };
      summary({ kind: "upsert", epoch, seq: ++summarySeq, sessions: [s.summary] });
      return null;
    }
    case "linkFor":
      get(a.sessionId);
      return null;
    case "resolveLink":
      return null;
    case "renameSession": {
      const s = get(a.sessionId);
      s.summary = { ...s.summary, title: String(a.title).trim() || s.summary.title };
      summary({ kind: "upsert", epoch, seq: ++summarySeq, sessions: [s.summary] });
      return null;
    }
    case "steer": {
      const s = get(a.sessionId);
      emit(s, { type: "msg", isNew: true, msg: { ...user(a.text, Date.now()), origin: undefined } });
      return null;
    }
    case "answerRequest": {
      const s = [...sessions.values()].find((x) => x.state.requests.some((r) => r.id === a.requestId));
      if (!s) throw new Error("That request is no longer open.");
      const r = s.state.requests.find((x) => x.id === a.requestId)!;
      const rest = s.state.requests.filter((x) => x.id !== a.requestId);
      if (r.toolId) {
        const m = s.messages.find((x) => x.parts.some((p) => p.type === "tool" && p.id === r.toolId));
        if (m) emit(s, { type: "tool", msgId: m.id, toolId: r.toolId, patch: a.allow ? { status: "done", output: r.kind === "question" ? `Answered: ${(a.answers ?? []).join("; ")}` : r.plan !== undefined ? "Plan approved." : "Done." } : { status: "error", output: a.reason ? `Denied: ${a.reason}` : "Denied." } });
      }
      emit(s, { type: "state", state: { requests: rest, status: rest.length ? "waiting" : a.allow ? "running" : "idle", ...(r.plan !== undefined && a.allow ? { permissionMode: a.mode ?? r.approveMode ?? "default" } : {}) } });
      s.summary = { ...s.summary, requests: rest.length || undefined };
      upsert(s);
      if (!rest.length && a.allow) {
        s.timers.push(
          setTimeout(() => {
            emit(s, { type: "msg", isNew: true, msg: asst([{ type: "text", text: r.plan !== undefined ? "Starting on the plan." : "Done." }], Date.now()) });
            emit(s, { type: "state", state: { status: "idle" } });
            upsert(s);
          }, 2500),
        );
      }
      return null;
    }
    case "forkSession": {
      const from = get(a.sessionId);
      const s = add({ id: `claude:${crypto.randomUUID()}`, title: `${from.summary.title} (fork)`, projectPath: from.summary.projectPath, updatedAt: Date.now(), forkedFrom: { sessionId: from.summary.id, title: from.summary.title } }, [...from.messages]);
      upsert(s);
      return { sessionId: s.summary.id };
    }
    case "openSideChat": {
      const from = get(a.sessionId);
      const s = add({ id: `claude:${crypto.randomUUID()}`, title: a.question ? String(a.question).slice(0, 80) : "Side chat", projectPath: from.summary.projectPath, updatedAt: Date.now(), sideOf: from.summary.id }, [], { mode: "live", permissionMode: "default" });
      if (a.question) send(s, a.question);
      return { sessionId: s.summary.id };
    }
    case "bringBack":
      get(a.sessionId);
      return { text: "From the side chat: the session store moved to src/session/store.ts; nothing else imports the old path." };
    case "closeSideChat": {
      const s = get(a.sessionId);
      s.timers.splice(0).forEach(clearTimeout);
      s.summary = { ...s.summary, archived: true };
      return null;
    }
    case "moveOptions": {
      const s = get(a.sessionId);
      const opts: MoveOptions = {
        targets: [
          { harness: "claude", label: "Claude Code", route: "native", permissionMode: "acceptEdits", sameHarness: s.summary.harness === "claude", sources: SOURCES.claude },
          { harness: "codex", label: "Codex", route: "context", permissionMode: "on-request", sources: SOURCES.codex },
          { harness: "opencode", label: "OpenCode", route: "context", permissionMode: "default", sources: SOURCES.opencode },
        ],
        ...(s.state.status === "running" ? { blocked: "Claude is working. Stop it to move the session." } : {}),
      };
      return opts;
    }
    case "moveSession": {
      const from = get(a.sessionId);
      const s = add({ id: `${a.harness}:${crypto.randomUUID()}`, title: from.summary.title, projectPath: from.summary.projectPath, harness: a.harness, updatedAt: Date.now() }, [], { mode: "live" });
      upsert(s);
      return { sessionId: s.summary.id };
    }
    case "billingSources":
      return SOURCES[a.harness as HarnessId] ?? { options: [] };
    case "setSessionSource": {
      const s = get(a.sessionId);
      const o = SOURCES[s.summary.harness].options.find((x) => x.source === a.source);
      if (!o) throw new Error("That source isn't available.");
      emit(s, { type: "state", state: { billing: o.billing, lastKey: a.source as BillingSource } });
      s.summary = { ...s.summary, billing: o.billing };
      upsert(s);
      return null;
    }
    case "refreshPlan":
    case "retryNow":
    case "cancelRetry":
    case "stopBackground":
    case "backgroundSubagent":
    case "rerunSetup":
      return null;
    case "setRetryThrottled":
      emit(get(a.sessionId), { type: "state", state: { retryThrottled: !!a.on } });
      return null;
    case "fallbackSetup": {
      get(a.sessionId);
      const setup: FallbackSetup = {
        chain: CHAIN,
        saved: true,
        presets,
        harnesses: [
          { harness: "claude", sources: SOURCES.claude.options, models: MODELS, defaultMode: "acceptEdits" },
          { harness: "codex", sources: SOURCES.codex.options, models: MODELS_CODEX, defaultMode: "on-request" },
          { harness: "opencode", sources: SOURCES.opencode.options, unavailable: true },
        ],
      };
      return setup;
    }
    case "setFallbackChain": {
      const chain: FallbackChain = { enabled: !!a.enabled, steps: a.steps ?? [], ...(a.continueOnReset ? { continueOnReset: true } : {}) };
      emit(get(a.sessionId), { type: "state", state: { fallbackChain: chain } });
      return chain;
    }
    case "editFallbackPreset":
      if (a.action === "save") presets = [...presets, { id: `p-${presets.length + 1}`, name: a.name, steps: a.steps }];
      else if (a.action === "rename") presets = presets.map((p) => (p.id === a.id ? { ...p, name: a.name } : p));
      else if (a.action === "delete") presets = presets.filter((p) => p.id !== a.id);
      return presets;
    case "runShell": {
      const s = get(a.sessionId);
      const card = tool("Bash", "shell", { command: a.command }, `$ ${a.command}\n(the fake runner runs nothing)`);
      const msg: Msg = { ...user(`!${a.command}`, Date.now()), parts: [card], shell: { state: "done", exitCode: 0, startedAt: Date.now(), endedAt: Date.now() } };
      emit(s, { type: "msg", isNew: true, msg });
      return { id: msg.id };
    }
    case "stopShell":
      return null;
    case "uploadAttachment":
      return a.offset + Buffer.from(String(a.data ?? ""), "base64").length >= a.size ? { attachment: { name: a.name, mimeType: a.mimeType, size: a.size, path: `/tmp/tether-uploads/${a.uploadId}/${a.name}` } } : {};

    // ---------- the queue ----------
    case "queue": {
      const s = get(a.sessionId);
      if (s.state.status === "idle" && !s.state.queueHeld && a.at === undefined) return send(s, a.text), { id: id("q") };
      const m: QueuedMessage = { id: id("q-"), text: a.text, queuedAt: Date.now(), ...(a.attachments?.length ? { attachments: a.attachments } : {}), ...(typeof a.at === "number" ? { at: a.at } : {}) };
      setQueue(s, [...s.state.queue, m]);
      return { id: m.id };
    }
    case "editQueued": {
      const s = get(a.sessionId);
      if (!s.state.queue.some((m) => m.id === a.id)) throw new Error("That message has already gone.");
      setQueue(s, s.state.queue.map((m) => (m.id === a.id ? { ...m, text: a.text, ...(typeof a.at === "number" ? { at: a.at } : {}) } : m)));
      return null;
    }
    case "cancelQueued": {
      const s = get(a.sessionId);
      setQueue(s, s.state.queue.filter((m) => m.id !== a.id), { id: a.id, how: "cancelled" });
      return null;
    }
    case "moveQueued": {
      const s = get(a.sessionId);
      const m = s.state.queue.find((x) => x.id === a.id);
      if (!m) throw new Error("That message has already gone.");
      const plain = s.state.queue.filter((x) => x.at === undefined && x.id !== a.id);
      plain.splice(Math.max(0, Math.min(Number(a.to) || 0, plain.length)), 0, m);
      setQueue(s, [...plain, ...s.state.queue.filter((x) => x.at !== undefined && x.id !== a.id)]);
      return null;
    }
    case "scheduleQueued": {
      const s = get(a.sessionId);
      setQueue(s, s.state.queue.map((m) => (m.id !== a.id ? m : a.at === null ? { ...m, at: undefined, asap: true as const } : { ...m, at: a.at, asap: undefined })));
      return null;
    }
    case "resumeQueue":
      emit(get(a.sessionId), { type: "state", state: { queueHeld: false, queueHeldBy: undefined } });
      return null;

    // ---------- the Changes pane and the Files tab ----------
    case "gitDiff":
      get(a.sessionId);
      await Bun.sleep(150);
      return (a.scope === "turn" ? stepDiff(a.sessionId, a.checkpoint, process.env.NO_STEPS ? undefined : a.step) : undefined) ?? gitDiff(a.scope, a.checkpoint);
    case "gitStatus":
      get(a.sessionId);
      return GIT_STATUS;
    case "checkpoints": {
      const s = get(a.sessionId);
      const sc = STEP_CPS[a.sessionId];
      const cps = sc ? (process.env.NO_STEPS ? sc.cps.map(({ steps: _s, ...c }) => c) : sc.cps) : CHECKPOINTS;
      const list: CheckpointList = { state: "ok", root: P, checkpoints: cps, others: [], ...(s.state.status !== "idle" ? { blocked: "The session is working. Wait for its turn to finish, or stop it." } : {}) };
      return list;
    }
    case "checkpointSteps":
    case "toolCheckpoint": {
      if (process.env.NO_STEPS) throw new Error(`fake runner doesn't know ${op}`);
      const s = get(a.sessionId);
      const sc = STEP_CPS[a.sessionId];
      if (op === "checkpointSteps") return { steps: sc?.steps[a.checkpointId] ?? [] };
      for (const c of sc?.cps ?? []) {
        const step = sc!.steps[c.id]?.find((x) => x.toolId === a.toolId);
        if (step) return { checkpointId: c.id, step, ...(s.state.status !== "idle" ? { blocked: "The session is working. Wait for its turn to finish, or stop it." } : {}) } satisfies ToolCheckpoint;
      }
      return null;
    }
    case "restoreCheckpoint": {
      const s = get(a.sessionId);
      const sc = STEP_CPS[a.sessionId];
      if (!sc) throw new Error("The fake runner can't restore files.");
      if (s.state.status !== "idle") throw new Error("The session is working. Wait for its turn to finish, or stop it.");
      const target = sc.cps.find((c) => c.id === a.checkpointId);
      const step = a.step ? sc.steps[a.checkpointId]?.find((x) => x.id === a.step) : undefined;
      if (!target || (a.step && !step)) throw new Error("That checkpoint is gone.");
      if (step?.overlap) throw new Error("This step ran alongside other calls, so there's no clean point to restore to. Restore the whole turn instead.");
      if (step?.late) throw new Error("No restore to this step: its snapshot finished after the step began. Restore the whole turn instead.");
      await Bun.sleep(300);
      const nextN = Math.max(...sc.cps.map((c) => c.n)) + 1;
      const paths = ["test-output.txt", "src/refresh.ts"];
      const of = target.kind === "restore" ? target : undefined;
      const rec: CheckpointInfo = {
        id: String(nextN), n: nextN, kind: "restore", at: Date.now(), endedAt: Date.now(), files: 2, to: target.id, toN: of ? of.toN : target.n,
        ...(step ? { toStep: step.id, toLabel: step.label, toName: step.name, toPoint: step.point } : of?.toStep ? { toStep: of.toStep, toLabel: of.toLabel, toName: of.toName, toPoint: of.toPoint } : {}),
      };
      sc.cps.unshift(rec);
      sc.note = { checkpointId: rec.id, at: Date.now(), ...(of ? { undo: true as const } : {}), toN: rec.toN, ...(rec.toStep ? { toStep: rec.toStep, toLabel: rec.toLabel, toName: rec.toName, toPoint: rec.toPoint } : {}), paths, count: paths.length };
      return { checkpoint: rec, written: of ? 2 : 0, removed: of ? 0 : 2, skipped: [] };
    }
    case "gitPr":
      get(a.sessionId);
      return { ...PR, at: Date.now() };
    case "gitDraft": {
      get(a.sessionId);
      await Bun.sleep(400);
      const draft: GitDraft =
        a.kind === "pr"
          ? { title: "Refresh expired sessions instead of logging people out", body: "An expired session made `login()` return null, which checkout treated as signed out.\n\n- refresh the session in place (`src/refresh.ts`)\n- move the session store to `src/session/store.ts`\n- test an expired session" }
          : { message: "Refresh expired sessions instead of logging people out\n\nlogin() returned null for an expired session, which checkout took as signed out. Refresh it in place, and test it." };
      return draft;
    }
    case "gitCommit":
    case "gitPush":
    case "gitOpenPr": {
      get(a.sessionId);
      await Bun.sleep(600);
      const r: GitActionResult =
        op === "gitCommit"
          ? { ok: true, commit: "e4f5a6b", output: "[fix/session-expiry e4f5a6b] Refresh expired sessions\n 5 files changed, 21 insertions(+), 4 deletions(-)", status: { ...GIT_STATUS, ahead: 3, changed: 0 } }
          : op === "gitPush"
            ? { ok: true, output: "To github.com:example/web.git\n   a1b2c3d..e4f5a6b  fix/session-expiry -> fix/session-expiry", status: { ...GIT_STATUS, ahead: 0 } }
            : { ok: true, pr: PR.pr, status: { ...GIT_STATUS, ahead: 0 } };
      return r;
    }
    case "listDir":
      get(a.sessionId);
      return listDir(String(a.path ?? ""), !!a.hidden);
    case "readFile": {
      get(a.sessionId);
      const path = String(a.path ?? "").replace(/^\/+/, "");
      const text = FILES[path];
      if (text === undefined) throw new Error(`No such file: ${path}`);
      const r: FileRead = { path, size: new TextEncoder().encode(text).length, kind: "text", text };
      return r;
    }
    case "findFiles": {
      get(a.sessionId);
      const q = String(a.query ?? "").toLowerCase();
      const base = (p: string) => p.split("/").pop()!.toLowerCase();
      const paths = Object.keys(FILES)
        .filter((p) => (a.hidden || !p.split("/").some((x) => x.startsWith("."))) && p.toLowerCase().includes(q))
        .sort((x, y) => Number(!base(x).startsWith(q)) - Number(!base(y).startsWith(q)) || x.length - y.length || x.localeCompare(y));
      const r: FindResult = { paths, more: false };
      return r;
    }
    case "fileChanges":
      get(a.sessionId);
      return CHANGES;

    // ---------- terminals ----------
    case "listShells":
      return { shells: shells.filter((s) => s.projectPath === a.projectPath) };
    case "newShell": {
      const n = Math.max(0, ...shells.filter((s) => s.projectPath === a.projectPath).map((s) => s.n)) + 1;
      const sh: ShellInfo = { id: `sh-${crypto.randomUUID().slice(0, 8)}`, projectPath: a.projectPath, n, command: "bash" };
      shells.push(sh);
      return sh;
    }
    case "closeShell": {
      const i = shells.findIndex((s) => s.id === a.shellId);
      if (i >= 0) shells.splice(i, 1);
      return null;
    }
    case "openTerminal": {
      if (!a.attachId) throw new Error("attachId is required.");
      const shell = a.shellId ? shells.find((s) => s.id === a.shellId) : undefined;
      if (a.shellId && !shell) throw new Error("That terminal has closed.");
      if (!a.shellId) get(a.sessionId);
      attaches.set(a.attachId, { shell: !!shell, line: "", text: "" });
      const screen = shell ? SHELL_SCREEN : TUI_SCREEN;
      setTimeout(() => termOut(a.attachId, `\x1b[2J\x1b[H${screen}`), 60);
      // A TUI-only command from the "/" menu: typed at the prompt once it's up, never Enter, as the runner does.
      if (!shell && typeof a.type === "string") setTimeout(() => termIn(a.attachId, b64(a.type)), 700);
      return { attachId: a.attachId, target: shell ? `tether-shell-${shell.id}` : `tether-${a.sessionId}` };
    }
    case "terminalInput":
      if (!attaches.has(a.attachId)) throw new Error("That terminal has closed.");
      termIn(a.attachId, String(a.data ?? ""));
      return null;
    case "terminalResize":
      return null;
    case "terminalText": {
      const t = attaches.get(a.attachId);
      if (!t) throw new Error("That terminal has closed.");
      return { text: plain(t.text).replace(/^[\s\S]*\x1b\[2J\x1b\[H/, ""), cut: false };
    }
    case "closeTerminal":
      attaches.delete(a.attachId);
      return null;
    case "endTerminal": {
      const s = get(a.sessionId);
      emit(s, { type: "state", state: { mode: "live", terminal: undefined } });
      upsert(s);
      return null;
    }

    // ---------- new sessions ----------
    case "checkFolder": {
      const path = String(a.projectPath ?? "").replace(/^~/, "/home/me");
      if (!path.startsWith("/")) return { path, state: "relative", error: "Start with / or ~/." };
      return { path, state: [...sessions.values()].some((s) => s.summary.projectPath === path) || path === "/home/me" || path === "/home/me/code" ? "exists" : "missing" };
    }
    case "workspaceInfo": {
      const repo = String(a.projectPath ?? "").replace(/^~/, "/home/me");
      return { git: true, repo, base: "origin/main", branch: "tether/brave-otter", path: `${repo}-worktrees/brave-otter`, setup: ".tether/setup", setupText: "#!/bin/sh\nbun install\n", setupId: "f00dfeed", fetchedAt: now - 5 * 60_000, remote: true };
    }
    case "listFolders": {
      const path = String(a.path ?? "/home/me").replace(/^~/, "/home/me").replace(/\/+$/, "") || "/";
      const kids: Record<string, string[]> = { "/home/me": ["code", "scratch", "notes"], "/home/me/code": ["api", "web", "docs-site"] };
      return { path, ...(path !== "/" ? { parent: path.split("/").slice(0, -1).join("/") || "/" } : {}), folders: kids[path] ?? [] };
    }
    case "activeClones":
      return { clones: [] };
    case "cloneRepo":
    case "cloneStatus":
    case "cancelClone":
    case "newWorktreeSession":
    case "existingWorktreeSession":
    case "listWorktrees":
      throw new Error("The fake runner can't do git work.");

    // ---------- settings ----------
    case "credentials":
      return credentials;
    case "setCredential":
      credentials = { ...credentials, [a.source]: { ...((credentials as any)[a.source] ?? {}), set: true, last4: String(a.key ?? "").slice(-4) } };
      return credentials;
    case "unsetCredential":
      credentials = { ...credentials, [a.source]: { ...((credentials as any)[a.source] ?? {}), set: false, last4: undefined } };
      return credentials;
    case "setAzure":
      credentials = { ...credentials, azure: { ...credentials.azure, endpoint: a.endpoint, deployments: a.deployments, ...(typeof a.blockAnthropic === "boolean" ? { blockAnthropic: a.blockAnthropic } : {}) } };
      return credentials;
    case "setAzureKey":
    case "unsetAzureKey":
    case "setBedrock":
      return credentials;
    case "testAzure":
      await Bun.sleep(300);
      return { ok: true, text: `${a.deployment} answered: "OK" (412 ms)` };
    case "copyAzure":
      throw new Error("There's no other runner to copy to.");
    case "harnessLoginStatus":
      return LOGINS[a.harness as HarnessId] ?? { state: "unavailable" };
    case "listHarnessAccounts":
      return a.harness === "claude" ? ACCOUNTS : [];
    case "harnessLoginStart":
      return { flowId: `flow-${crypto.randomUUID().slice(0, 8)}` };
    case "harnessLoginPoll":
      return { state: "pending", url: "https://claude.ai/oauth/authorize?code=true&client_id=fake", acceptsCode: true };
    case "harnessLoginCode":
    case "harnessLoginCancel":
    case "removeHarnessAccount":
      return null;
    case "harnessLogout":
      return { state: "signedOut" };
    case "renameHarnessAccount":
      return { ...LOGINS.claude, displayName: a.displayName };
    case "runnerSettings":
      return { ...settings, peerAccess: peerAccessOf(settings.peerAccess), peerOptIn: true };
    case "setRunnerSettings":
      settings = { ...settings, ...a };
      return { ...settings, peerAccess: peerAccessOf(settings.peerAccess), peerOptIn: true };
    case "answerPeerStart":
      peerStarts = peerStarts.filter((p) => p.id !== a.id);
      conn.send({ t: "hello", runner: await (conn as any).opts.hello() });
      return { ok: true };
    case "setRunnerName":
      return { name: String(a.name ?? "").trim() || runnerId };
    case "setRunnerAccess":
      return { people: a.people ?? [] };
    case "harnessVersions":
      if (a.refresh) await Bun.sleep(500);
      return harnessReport();
    case "harnessAutoUpdate":
      if (typeof a.on === "boolean") auto = { ...auto, enabled: a.on };
      return auto;
    case "harnessUpdate":
      throw new Error("The fake runner can't update anything.");
    case "usage":
      return usage(a);
    case "pushStatus":
      return { subscribed: false, ready: true };
    case "pushSubscribe":
    case "pushUnsubscribe":
    case "pushTest":
      return null;
  }
  throw new Error(`fake runner doesn't know ${op}`);
}

/** A scripted turn: thinking and text streamed as deltas, a shell call, and a subagent. */
/** `sent`: the message as it went to the harness (a restore's line in front), when it isn't `text`. */
function send(s: Sess, text: string, sent?: string) {
  if (s.state.status === "running") throw new Error("Claude is working; stop it first.");
  if (s.summary.id === "claude:fail-1") {
    emit(s, { type: "msg", isNew: true, msg: failure(`Couldn't start Claude Code: ${FAILS}`, Date.now()) });
    throw new Error(FAILS);
  }
  const at = (ms: number, f: () => void) => s.timers.push(setTimeout(f, ms));
  if (text.trim() === "/compact") {
    emit(s, { type: "msg", isNew: true, msg: { ...user(text, Date.now()), localCommand: true } });
    emit(s, { type: "state", state: { status: "running", mode: "live" } });
    at(1500, () => {
      emit(s, { type: "msg", isNew: true, msg: { id: id("n"), role: "notice", level: "info", ts: Date.now(), parts: [{ type: "text", text: "Context compacted." }] } });
      emit(s, { type: "state", state: { status: "idle", context: { used: 18_200, total: s.state.context?.total ?? 200_000 } } });
      upsert(s);
    });
    return null;
  }
  if (s.summary.title === "New session") s.summary.title = text.slice(0, 80);
  emit(s, { type: "msg", isNew: true, msg: user(sent ?? text, Date.now()) });
  emit(s, { type: "state", state: { status: "running", mode: "live" } });
  upsert(s);
  const m: Msg = { id: id("a"), role: "assistant", ts: Date.now(), model: "claude-haiku-5-5", streaming: true, parts: [] };
  at(300, () => emit(s, { type: "msg", isNew: true, msg: { ...m, parts: [{ type: "thinking", text: "" }] } }));
  const thought = "Let me think about this request carefully. ";
  [...thought.split(" ")].forEach((w, i) => at(400 + i * 40, () => emit(s, { type: "delta", msgId: m.id, part: 0, text: w + " " })));
  // "long …" streams for about 20 s (scroll checks while a reply streams).
  const body = text.startsWith("long") ? Array.from({ length: 12 }, (_, k) => `${prose(k, 60)}\n\n${k % 3 === 0 ? code(k, 8) + "\n\n" : ""}`).join("") : "";
  const body2 = text.startsWith("code") ? "```ts\n" + Array.from({ length: 500 }, (_, k) => `export const v${k} = compute(${k}, "${"y".repeat(k % 30)}");`).join("\n") + "\n```\n" : text.startsWith("big") ? Array.from({ length: 300 }, (_, k) => prose(k, 40) + "\n\n").join("") : "";
  const reply = `Sure. Here is a **streamed** reply to: _${text.slice(0, 60)}_\n\n1. First point\n2. Second point with \`code\`\n\n${body}${body2}`.split(/(?<= )/);
  // "flood …": a burst longer than a snapshot's page, for a reader whose socket dropped meanwhile
  if (text.startsWith("flood")) at(1500, () => { for (let k = 0; k < 120; k++) emit(s, { type: "msg", isNew: true, msg: asst([{ type: "text", text: `Flood ${k}` }], Date.now()) }); });
  if (text.startsWith("image")) {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><rect width="600" height="400" fill="#4a8"/></svg>').toString("base64");
    for (const ms of [3000, 6000, 9000]) at(ms, () => emit(s, { type: "msg", isNew: true, msg: { id: id("i"), role: "assistant", ts: Date.now(), parts: [{ type: "image", mimeType: "image/svg+xml", data: svg }] } as any }));
  }
  at(800, () => emit(s, { type: "msg", msg: { ...s.messages.find((x) => x.id === m.id)!, parts: [...s.messages.find((x) => x.id === m.id)!.parts, { type: "text", text: "" }] } }));
  reply.forEach((w, i) => at(850 + i * 50, () => emit(s, { type: "delta", msgId: m.id, part: 1, text: w })));
  const t0 = 900 + reply.length * 50;
  const sh = tool("Bash", "shell", { command: "ls -la", description: "List files" }, undefined, { status: "running" });
  at(t0, () => {
    const cur = s.messages.find((x) => x.id === m.id)!;
    emit(s, { type: "msg", msg: { ...cur, parts: [...cur.parts, sh] } });
  });
  at(t0 + 700, () => emit(s, { type: "tool", msgId: m.id, toolId: sh.id, patch: { status: "done", output: "total 8\ndrwxr-xr-x  src\n-rw-r--r--  package.json" } }));
  // A subagent: a child session that streams its own turns.
  const childSid = `${s.summary.id}/agent-${n}`;
  const task = tool("Agent", "task", { description: "Check the tests", prompt: "Run the tests and report.", subagent_type: "general-purpose" }, undefined, { status: "running", childSessionId: childSid });
  at(t0 + 900, () => {
    const cur = s.messages.find((x) => x.id === m.id)!;
    emit(s, { type: "msg", msg: { ...cur, parts: [...cur.parts, task] } });
    const c = add({ id: childSid, title: "Check the tests", projectPath: s.summary.projectPath, parentSessionId: s.summary.id, parentToolId: task.id, agentType: "general-purpose" }, [user("Run the tests and report.")], { mode: "live", status: "running" });
    upsert(c);
    const cm = asst([tool("Bash", "shell", { command: "bun test" }, undefined, { status: "running" })]);
    c.timers.push(setTimeout(() => emit(c, { type: "msg", isNew: true, msg: cm }), 500));
    c.timers.push(setTimeout(() => emit(c, { type: "tool", msgId: cm.id, toolId: (cm.parts[0] as ToolPart).id, patch: { status: "done", output: "12 pass\n0 fail" } }), 2500));
    c.timers.push(
      setTimeout(() => {
        emit(c, { type: "msg", isNew: true, msg: asst([{ type: "text", text: "All **12** tests pass." }]) });
        emit(c, { type: "state", state: { status: "idle" } });
        upsert(c);
      }, 3000),
    );
  });
  at(t0 + 4200, () => emit(s, { type: "tool", msgId: m.id, toolId: task.id, patch: { status: "done", output: "All 12 tests pass." } }));
  at(t0 + 4400, () => {
    const cur = s.messages.find((x) => x.id === m.id)!;
    emit(s, { type: "msg", msg: { ...cur, streaming: false, parts: [...cur.parts, { type: "text", text: "Done. Everything passes." }] } });
    emit(s, { type: "state", state: { status: "idle" } });
    upsert(s);
  });
  return null;
}

conn.start();
console.log(`fake runner ${runnerId} dialing ${url}`);
