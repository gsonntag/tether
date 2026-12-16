import { expect, test } from "bun:test";
import { canCompact, COMPACT, compactKind, compactNow, compactWait } from "./compact";
import type { HarnessCapabilities } from "../../shared/transcript";

const caps = { commands: true } as HarnessCapabilities;
const main = {};

test("the ring compacts only where a typed /compact would go", () => {
  expect(canCompact(main, caps, false)).toBe(true);
  // Shared to view only: nothing to send with.
  expect(canCompact(main, caps, true)).toBe(false);
  // A subagent takes its instructions from the main session; a side chat refuses commands.
  expect(canCompact({ parentSessionId: "claude:p" }, caps, false)).toBe(false);
  expect(canCompact({ sideOf: "claude:p" }, caps, false)).toBe(false);
  // An older runner (no command routing), a harness Tether only reads.
  expect(canCompact(main, {} as HarnessCapabilities, false)).toBe(false);
  expect(canCompact(main, undefined, false)).toBe(false);
  expect(canCompact(main, { ...caps, transcriptOnly: "Read only." }, false)).toBe(false);
});

test("it goes as the box would send it now", () => {
  expect(compactKind({ running: false, canSteer: true, inTerminal: false })).toBe("send");
  expect(compactKind({ running: true, canSteer: true, inTerminal: false })).toBe("steer");
  expect(compactKind({ running: true, canSteer: false, inTerminal: false })).toBe("queue");
  expect(compactKind({ running: false, canSteer: true, inTerminal: true })).toBe("queue");
});

test("a press sends /compact: idle as a pending send, mid-turn through the box's steer or queue", async () => {
  const calls: unknown[][] = [];
  const io = { sendNow: (...a: unknown[]) => void calls.push(["now", ...a]), send: async (...a: unknown[]) => void calls.push(["send", ...a]), failed: (m: string) => void calls.push(["failed", m]) };
  compactNow({ running: false, canSteer: false, inTerminal: false }, io);
  compactNow({ running: true, canSteer: true, inTerminal: false }, io);
  compactNow({ running: true, canSteer: false, inTerminal: false }, io);
  // In the terminal there's no pending copy: it waits in the queue.
  compactNow({ running: false, canSteer: true, inTerminal: true }, { ...io, sendNow: undefined });
  await Bun.sleep(0);
  expect(calls).toEqual([
    ["now", "send", COMPACT, []],
    ["send", "steer", COMPACT, []],
    ["send", "queue", COMPACT, []],
    ["send", "queue", COMPACT, []],
  ]);
});

test("a refused /compact shows in the chat", async () => {
  const failed: string[] = [];
  compactNow({ running: true, canSteer: false, inTerminal: false }, { send: () => Promise.reject(new Error("The runner is offline.")), failed: (m) => void failed.push(m) });
  await Bun.sleep(0);
  expect(failed).toEqual(["The runner is offline."]);
});

test("it waits while offline or while a /compact is already on its way", () => {
  expect(compactWait({ queue: [], pending: [] })).toBeUndefined();
  expect(compactWait({ disabled: "Reconnecting…", queue: [], pending: [] })).toBe("Reconnecting…");
  expect(compactWait({ queue: [{ text: "/compact" }], pending: [] })).toBe("Compacting is already on its way");
  expect(compactWait({ queue: [], pending: [{ text: "/compact", status: "sending" }] })).toBe("Compacting is already on its way");
  // A failed copy, a scheduled one or another message doesn't hold it.
  expect(compactWait({ queue: [], pending: [{ text: "/compact", status: "failed" }] })).toBeUndefined();
  expect(compactWait({ queue: [{ text: "/compact", at: 1 }, { text: "hello" }], pending: [] })).toBeUndefined();
});
