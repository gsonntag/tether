// Checkpoint steps in the web (SPEC §10 Checkpoints): the step list in Diff → Turn, the wording per
// point and overlap, a tool card's ⋯ and its menu, the restore's line over the next message, and an
// older runner (no checkpointSteps) seeing everything as before.

import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { CheckpointInfo, CheckpointList, CheckpointStep, ToolCheckpoint } from "../../../shared/checkpoints";
import { restoreNoteLine, withRestoreNote } from "../../../shared/restoreNote";
import type { Msg, ToolPart } from "../../../shared/transcript";

(globalThis as any).location ??= { protocol: "http:", host: "localhost" };
(globalThis as any).document ??= { addEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {} };
(globalThis as any).requestAnimationFrame ??= () => 0;
const { SessionCtx } = await import("./sessionContext");
const { ToolCard } = await import("./ToolCard");
const { TurnBar, checkpointLabel } = await import("./TurnBar");
const { hasStepMenu, stepMenuItems, CardRestoreLine } = await import("./StepMenu");
const { Message } = await import("./Message");

const turn: CheckpointInfo = { id: "3", n: 3, kind: "turn", at: Date.now(), endedAt: Date.now(), prompt: "fix the parser", files: 3, steps: 3, gapAfter: 1 };
const list = (o: Partial<CheckpointList> = {}): CheckpointList => ({ state: "ok", root: "/r", checkpoints: [turn], others: [], ...o });
const step = (k: number, o: Partial<CheckpointStep>): CheckpointStep => ({ id: `3.${k}`, k, name: "Edit", kind: "edit", label: "src/a.ts", at: 0, point: "before", files: 1, ...o });
const STEPS = [step(1, {}), step(2, { name: "Bash", kind: "shell", label: "npm test", files: 2, gapBefore: 1, late: true }), step(3, { name: "Write", kind: "write", label: "docs/notes.md", sessionId: "claude:s/sub" })];
const bar = (o: { steps?: CheckpointStep[]; step?: string; l?: CheckpointList; picked?: CheckpointInfo } = {}) =>
  renderToStaticMarkup(<TurnBar list={o.l ?? list()} picked={o.picked ?? turn} onPick={() => {}} onRestore={() => {}} restoring={false} steps={o.steps} step={o.step} onStep={() => {}} />);

test("the step list: the whole turn, each call (tool and what it did, files), gaps and flags quietly", () => {
  const html = bar({ steps: STEPS });
  expect(html).toContain('aria-label="Steps"');
  expect(html).toContain("Whole turn");
  // The tool's name and what it did.
  expect(html).toContain(">Edit</span>");
  expect(html).toContain(">src/a.ts</span>");
  expect(html).toContain(">npm test</span>");
  expect(html).toContain("2 files");
  expect(html).toContain("Subagent · Write");
  // Something else changed files before step 2, and after the last.
  expect(html.match(/Changed outside the agent/g)?.length).toBe(2);
  expect(html).toContain(">late</span>");
  // Nothing picked: the whole turn, restored as before.
  expect(html).toMatch(/aria-current="true"[^>]*><span class="t-step-n" aria-hidden="true">○/);
  expect(html).toContain("Restore files to before this turn");
});

test("picking a step words its restore by its point; one that overlapped has none, and says why", () => {
  expect(bar({ steps: STEPS, step: "3.3" })).toContain("Restore files to before this step");
  const codex = [step(1, { name: "shell", kind: "shell", label: "ls", point: "afterPrevious" }), step(2, { name: "shell", kind: "shell", label: "npm test", point: "afterPrevious", overlap: true })];
  const after = bar({ steps: codex, step: "3.1" });
  expect(after).toContain("Restore files to after the previous step");
  expect(after).toContain("just after the previous call");
  const over = bar({ steps: codex, step: "3.2" });
  expect(over).not.toContain("Restore files to");
  expect(over).toMatch(/<span class="t-turnbar-none" title="This step ran alongside other calls[^"]*Restore the whole turn instead.">No restore to this step<\/span>/);
  expect(over).toContain(">overlapped</span>");
  // Late (its snapshot finished after the step began): none either, said so.
  const late = bar({ steps: STEPS, step: "3.2" });
  expect(late).not.toContain("Restore files to");
  expect(late).toMatch(/<span class="t-turnbar-none" title="No restore to this step: its snapshot finished after the step began[^"]*Restore the whole turn instead.">No restore to this step<\/span>/);
  expect(late).toContain("Its snapshot finished after the step began. There&#x27;s no clean point to restore to. Pick Whole turn to restore the turn.");
  expect(late).not.toContain("alongside");
  expect(over).toContain("It ran alongside other calls. There&#x27;s no clean point to restore to.");
});

test("refused while a turn runs, said as for turns", () => {
  const html = bar({ steps: STEPS, step: "3.1", l: list({ blocked: "The session is working. Wait for its turn to finish, or stop it." }) });
  expect(html).toContain("The session is working. Wait for its turn to finish, or stop it.");
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*Restore files to before this step/);
});

test("a restore to a step is labelled with it; its Undo as for turns", () => {
  const r: CheckpointInfo = { id: "4", n: 4, kind: "restore", at: Date.now(), to: "3", toN: 3, toStep: "3.2", toName: "Bash", toLabel: "npm test", toPoint: "before", files: 2 };
  expect(checkpointLabel(r, [r, turn])).toBe("Restored to before turn 3 · step 2 (Bash npm test)");
  expect(checkpointLabel({ ...r, toStep: undefined, toName: undefined, toLabel: undefined }, [r, turn])).toBe("Restored to before turn 3");
  const html = bar({ l: list({ checkpoints: [r, turn] }), picked: r, steps: STEPS });
  expect(html).toContain("Undo restore");
  expect(html).not.toContain('aria-label="Steps"');
});

test("an older runner: no step list, the turn's restore as before", () => {
  const html = bar({ steps: undefined });
  expect(html).not.toContain('aria-label="Steps"');
  expect(html).toContain("Restore files to before this turn");
});

const card = (part: ToolPart, steps?: { show(): void; restored(): number; epoch: number }) =>
  renderToStaticMarkup(
    <SessionCtx.Provider value={{ runnerId: "r", sessionId: "claude:s", ...(steps ? { steps } : {}) }}>
      <ToolCard part={part} />
    </SessionCtx.Provider>,
  );
const bash: ToolPart = { type: "tool", id: "toolu_b", name: "Bash", kind: "shell", status: "done", command: "echo made > made.txt", input: { command: "echo made > made.txt" } };
const acts = { show() {}, restored: () => 1, epoch: 1 };

test("tool cards: a ⋯ on calls that may change files, none on reads, running calls or older runners", () => {
  expect(card(bash, acts)).toContain('aria-label="Step menu"');
  expect(card({ ...bash, id: "e", name: "Edit", kind: "edit", path: "/r/a.ts", input: { file_path: "/r/a.ts" } }, acts)).toContain('aria-label="Step menu"');
  expect(card({ ...bash, id: "r", name: "Read", kind: "read" }, acts)).not.toContain("Step menu");
  expect(card({ ...bash, id: "q", name: "AskUserQuestion", kind: "other" }, acts)).not.toContain("Step menu");
  expect(card({ ...bash, status: "running" }, acts)).not.toContain("Step menu");
  // An older runner (or a subagent's, a side chat's, a view-only session): no steps in the context.
  expect(card(bash)).not.toContain("Step menu");
  expect(hasStepMenu(bash, undefined)).toBe(false);
});

test("the card's menu: asked when opened, then Show changes and the restore worded as in Diff", () => {
  const act = { show() {}, restore() {} };
  const labels = (got: ToolCheckpoint | null | undefined, error?: string) => stepMenuItems(got, error, act).map((i) => ({ label: typeof i.label === "string" ? i.label : renderToStaticMarkup(<>{i.label}</>), off: !!i.isDisabled, d: i.description }));
  expect(labels(undefined)).toEqual([{ label: "Looking up its step…", off: true, d: undefined }]);
  expect(labels(null)[0]).toMatchObject({ label: "No checkpoint for this call", off: true });
  expect(labels(undefined, "Runner offline")[0]).toMatchObject({ off: true, d: "Runner offline" });
  const got: ToolCheckpoint = { checkpointId: "3", step: { ...STEPS[1]!, late: undefined } };
  expect(labels(got)).toEqual([
    { label: "Show changes", off: false, d: undefined },
    { label: "Restore files to before this step", off: false, d: undefined },
  ]);
  expect(labels({ ...got, step: { ...got.step, point: "afterPrevious" } })[1]!.label).toBe("Restore files to after the previous step");
  expect(labels({ ...got, blocked: "The session is working. Wait for its turn to finish, or stop it." })[1]).toEqual({ label: "Restore files to before this step", off: true, d: "The session is working. Wait for its turn to finish, or stop it." });
  const over = labels({ ...got, step: { ...got.step, point: "afterPrevious", overlap: true } })[1]!;
  expect(over.off).toBe(true);
  expect(over.label).toMatch(/^<span title="This step ran alongside other calls[^"]*">No restore to this step<\/span>$/);
  expect(over.d).toBe("It ran alongside other calls. Restore the whole turn in Diff.");
  const late = labels({ ...got, step: STEPS[1]! })[1]!;
  expect(late.off).toBe(true);
  expect(late.label).toMatch(/^<span title="No restore to this step: its snapshot finished after the step began[^"]*">No restore to this step<\/span>$/);
  expect(late.d).toBe("Its snapshot finished after the step began. Restore the whole turn in Diff.");
});

test("the line for the agent shows over the next message, quietly; the message reads as typed", () => {
  const line = restoreNoteLine({ checkpointId: "4", at: 0, toN: 3, toStep: "3.2", toName: "Bash", toLabel: "echo made > made.txt", toPoint: "before", paths: ["made.txt"], count: 1 });
  const msg: Msg = { id: "u2", role: "user", ts: 1, parts: [{ type: "text", text: withRestoreNote(line, "now run the tests") }] };
  const html = renderToStaticMarkup(<Message msg={msg} />);
  expect(html).toContain('class="t-restore-note"');
  expect(html).toContain("Files were restored to how they were before your Bash call &quot;echo made &gt; made.txt&quot; (turn 3, step 2): made.txt.");
  expect(html).not.toContain("[Tether: files restored]");
  expect(html).toMatch(/<div class="t-bubble">now run the tests/);
  // A message without one: no line.
  expect(renderToStaticMarkup(<Message msg={{ ...msg, parts: [{ type: "text", text: "hi" }] }} />)).not.toContain("t-restore-note");
});

test("a step's restore says only the agent's files go back; a turn past its budget says its later calls have no step", () => {
  const picked = bar({ steps: STEPS, step: "3.3" });
  expect(picked).toContain("The files the agent changed from this step on go back as they were just before this call; your other edits stay as they are now.");
  expect(picked).not.toContain("what this step and the later ones changed is undone");
  const budget = bar({ steps: STEPS, picked: { ...turn, stepsBudget: true }, l: list({ checkpoints: [{ ...turn, stepsBudget: true }] }) });
  expect(budget).toContain("Later calls in this turn have no step of their own (taking them took too long in this repository).");
  expect(bar({ steps: STEPS })).not.toContain("took too long");
});

test("a card's restore offers Undo only while it's the newest restore and no turn has started since", () => {
  const line = (epoch: number) =>
    renderToStaticMarkup(
      <SessionCtx.Provider value={{ runnerId: "r", sessionId: "claude:s", steps: { ...acts, epoch } }}>
        <CardRestoreLine result={{ state: "done", id: "5", label: "Restore files to before this step", written: 1, removed: 0, skipped: 0, epoch: 2 }} setResult={() => {}} />
      </SessionCtx.Provider>,
    );
  expect(line(2)).toContain(">Undo</button>");
  expect(line(2)).toContain("The next message tells the agent.");
  // Another restore (here or in Diff), or a turn that started: no Undo on the card any more.
  expect(line(3)).not.toContain(">Undo</button>");
  expect(line(3)).toContain("Restored files to before this step (1 written). To undo it now, use Diff → Turn.");
});
