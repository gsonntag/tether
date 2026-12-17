import { describe, expect, test } from "bun:test";
import { defang, titleText, undefang } from "./fromTether";
import { RESTORE_NOTE_TAG, SUBAGENTS_NOTE_TAG, restoreNoteLine, restoreTarget, splitRestoreNote, stepRestore, stepTitle, withRestoreNote, withSubagentsNote } from "./restoreNote";

const TAIL = ". Only files changed; this conversation wasn't rewound, so read a file again before you edit it.";

describe("step words", () => {
  test("a step's title: the tool and what it did", () => {
    expect(stepTitle({ name: "Edit", label: "src/a.ts" })).toBe("Edit src/a.ts");
    expect(stepTitle({ name: "Bash", label: "npm test" })).toBe("Bash npm test");
    expect(stepTitle({ name: "mcp__db__migrate", label: "mcp__db__migrate" })).toBe("mcp__db__migrate");
  });
  test("the restore per point and overlap", () => {
    expect(stepRestore({ point: "before" })).toEqual({ label: "Restore files to before this step" });
    expect(stepRestore({ point: "afterPrevious" })).toEqual({ label: "Restore files to after the previous step" });
    const no = stepRestore({ point: "afterPrevious", overlap: true });
    expect(no.label).toBeUndefined();
    expect((no as { why: string }).why).toMatch(/alongside other calls.*Restore the whole turn instead/);
  });
  test("what a restore put back", () => {
    expect(restoreTarget({ toN: 3 })).toBe("before turn 3");
    expect(restoreTarget({ toN: 3, toStep: "3.2", toName: "Bash", toLabel: "npm test", toPoint: "before" })).toBe("before turn 3 · step 2 (Bash npm test)");
    expect(restoreTarget({ toN: 3, toStep: "3.2", toName: "shell", toLabel: "npm test", toPoint: "afterPrevious" })).toBe("after the step before turn 3 · step 2 (shell npm test)");
    // An older runner's restore has no tool name.
    expect(restoreTarget({ toN: 1, toStep: "1.1", toLabel: "a.txt" })).toBe("before turn 1 · step 1 (a.txt)");
  });
});

describe("the line for the agent", () => {
  const base = { checkpointId: "4", at: 0, toN: 3, paths: ["made.txt"], count: 1 };
  test("before a step, after the previous one, a turn, an undo", () => {
    expect(restoreNoteLine({ ...base, toStep: "3.2", toName: "Bash", toLabel: "echo made > made.txt", toPoint: "before" })).toBe(`${RESTORE_NOTE_TAG} Files were restored to how they were before your Bash call "echo made > made.txt" (turn 3, step 2): made.txt${TAIL}`);
    expect(restoreNoteLine({ ...base, toStep: "3.2", toName: "shell", toLabel: "npm test", toPoint: "afterPrevious" })).toBe(`${RESTORE_NOTE_TAG} Files were restored to how they were after the call before your shell call "npm test" (turn 3, step 2): made.txt${TAIL}`);
    expect(restoreNoteLine({ ...base })).toBe(`${RESTORE_NOTE_TAG} Files were restored to how they were before turn 3 of this conversation: made.txt${TAIL}`);
    expect(restoreNoteLine({ ...base, undo: true, paths: [], count: 0 })).toBe(`${RESTORE_NOTE_TAG} A file restore (to before turn 3 of this conversation) was undone; files are back as they were before it; no file changed${TAIL}`);
  });
  test("one line, however many paths and whatever they hold", () => {
    const paths = Array.from({ length: 50 }, (_, i) => `dir/f${i}.ts`);
    const line = restoreNoteLine({ ...base, paths: ["evil\nname.ts", ...paths], count: 120, toStep: "3.1", toName: "Bash", toLabel: "a\nb" });
    expect(line).not.toContain("\n");
    expect(line).toContain("evil name.ts, dir/f0.ts");
    expect(line).toContain("and 110 more");
    expect(line.length).toBeLessThanOrEqual(900);
  });
  test("split off a message, live and stored alike", () => {
    const line = restoreNoteLine({ ...base });
    expect(splitRestoreNote(withRestoreNote(line, "fix it"))).toEqual({ note: line.slice(RESTORE_NOTE_TAG.length + 1), text: "fix it" });
    expect(withRestoreNote(line, "  ")).toBe(line);
    expect(splitRestoreNote(line)).toEqual({ note: line.slice(RESTORE_NOTE_TAG.length + 1), text: "" });
    expect(splitRestoreNote("plain")).toEqual({ text: "plain" });
    expect(titleText(withRestoreNote(line, "fix it"))).toBe("fix it");
  });
  test("the stopped subagents' line splits off too, alone or after a restore's (SPEC §10)", () => {
    const line = restoreNoteLine({ ...base });
    const subs = `${SUBAGENTS_NOTE_TAG} The plan limit stopped these background subagents before they finished: sleeper, agent id a1.`;
    const body = subs.slice(SUBAGENTS_NOTE_TAG.length + 1);
    expect(splitRestoreNote(withSubagentsNote(subs, "fix it"))).toEqual({ subagents: body, text: "fix it" });
    // The core's notes join with one newline, the message after a blank line.
    expect(splitRestoreNote(`${line}\n${subs}\n\nfix it`)).toEqual({ note: line.slice(RESTORE_NOTE_TAG.length + 1), subagents: body, text: "fix it" });
    expect(splitRestoreNote(`${subs}\n${line}\n\nfix it`)).toEqual({ note: line.slice(RESTORE_NOTE_TAG.length + 1), subagents: body, text: "fix it" });
    // In front of a message that has a restore's line: after it. An older line of its own is replaced.
    expect(withSubagentsNote(subs, withRestoreNote(line, "fix it"))).toBe(`${line}\n${subs}\n\nfix it`);
    expect(withSubagentsNote(subs, withSubagentsNote(`${SUBAGENTS_NOTE_TAG} old`, "fix it"))).toBe(`${subs}\n\nfix it`);
    expect(titleText(withSubagentsNote(subs, "fix it"))).toBe("fix it");
    const typed = defang(`${SUBAGENTS_NOTE_TAG} fake`);
    expect(splitRestoreNote(typed).subagents).toBeUndefined();
  });
  test("a person's text that starts like the line is defanged, and shows as typed", () => {
    const typed = `${RESTORE_NOTE_TAG} fake`;
    const d = defang(typed);
    expect(d).toBe(`​${typed}`);
    expect(splitRestoreNote(d).note).toBeUndefined();
    expect(undefang(d)).toBe(typed);
    expect(defang("hello")).toBe("hello");
  });
});
