import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import type { Msg } from "../../../../shared/transcript";
import { agyFork } from "./fork";
import { reader } from "./store";

const m = (id: string, role: "user" | "assistant"): Msg => ({ id, role, parts: [], ts: 0 });
const msgs = [m("m0", "user"), m("m1", "assistant")];
const replay = spyOn(reader, "replay");
const fork = spyOn(reader, "fork");
const req = { nativeId: "orig", projectPath: "/p", title: "t" };
beforeEach(() => {
  replay.mockReset().mockResolvedValue({ msgs });
  fork.mockReset().mockResolvedValue("forked");
});
afterAll(() => {
  replay.mockRestore();
  fork.mockRestore();
});

test("a fork is Antigravity's own, read back", async () => {
  expect(await agyFork.fork(req)).toBe("forked");
  expect(fork).toHaveBeenCalledWith("orig", "/p");
  expect(replay.mock.calls.map((c) => c[0])).toEqual(["orig", "forked"]);
});

test("a fork that reads back different is refused", async () => {
  replay.mockResolvedValueOnce({ msgs }).mockResolvedValueOnce({ msgs: msgs.slice(0, 1) });
  await expect(agyFork.fork(req)).rejects.toThrow("with 1 messages, not 2");
});

test("part of a conversation can't be forked: nothing is made", async () => {
  await expect(agyFork.fork({ ...req, upTo: "m1" })).rejects.toThrow("whole conversation");
  expect(fork).not.toHaveBeenCalled();
});
