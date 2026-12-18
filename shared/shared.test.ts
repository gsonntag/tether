import { describe, expect, test } from "bun:test";
import { parseSessionId, sessionId } from "./ids";
import { afterSnapshot, checkSeq } from "./sync";
import { decodeChunk, encodeChunk, malformedId, parseBrowserMessage, parseRunnerMessage } from "./wire";

describe("session ids", () => {
  test("round trip, with colons in the native id", () => {
    expect(sessionId("codex", "a:b")).toBe("codex:a:b");
    expect(parseSessionId("codex:a:b")).toEqual({ harness: "codex", nativeId: "a:b" });
  });
  test("reject unknown harnesses, inherited keys and empty parts", () => {
    for (const bad of ["pi:x", "claude:", ":x", "claude", "", "toString:x", "__proto__:x", "constructor:x"]) expect(parseSessionId(bad)).toBeNull();
  });
});

describe("seq", () => {
  test("next applies, old is stale, a jump is a gap", () => {
    expect(checkSeq(4, 5)).toBe("apply");
    expect(checkSeq(4, 4)).toBe("stale");
    expect(checkSeq(4, 2)).toBe("stale");
    expect(checkSeq(4, 6)).toBe("gap");
  });
  test("events buffered during a subscribe fold onto the snapshot", () => {
    const e = (seq: number) => ({ seq });
    expect(afterSnapshot(3, [e(2), e(5), e(3), e(4)])).toEqual([e(4), e(5)]);
    expect(afterSnapshot(3, [])).toEqual([]);
    expect(afterSnapshot(3, [e(4), e(6)])).toBe("gap");
  });
});

describe("wire", () => {
  test("browser frames", () => {
    expect(parseBrowserMessage('{"t":"ping"}')).toEqual({ t: "ping" });
    const rpc = { t: "rpc", id: "1", runnerId: "box", op: "ping", args: {} };
    expect(parseBrowserMessage(JSON.stringify(rpc))).toEqual(rpc as any);
    expect(parseBrowserMessage(new TextEncoder().encode(JSON.stringify(rpc)))).toEqual(rpc as any);
    for (const bad of ["", "nope", "[]", "null", '{"t":"rpc","id":"1","op":"ping"}', '{"t":"rpc","id":1,"runnerId":"b","op":"x"}', '{"t":"hello"}'])
      expect(parseBrowserMessage(bad)).toBeNull();
  });
  test("renew frames carry exactly one well-formed ticket", () => {
    expect(parseBrowserMessage('{"t":"renew","ticket":"eyJzdWIi.c2ln-_x","extra":1}')).toEqual({ t: "renew", ticket: "eyJzdWIi.c2ln-_x" });
    for (const ticket of [undefined, 7, "", "nodot", "a.b.c", "a b.c", ".sig", "pay.", `${"a".repeat(701)}.s`, `p.${"s".repeat(101)}`])
      expect(parseBrowserMessage(JSON.stringify({ t: "renew", ticket }))).toBeNull();
  });
  test("browser rpc frames are rebuilt, and args must be an object", () => {
    expect(parseBrowserMessage('{"t":"rpc","id":"1","runnerId":"b","op":"ping","extra":1}')).toEqual({ t: "rpc", id: "1", runnerId: "b", op: "ping", args: {} });
    expect(parseBrowserMessage('{"t":"rpc","id":"1","runnerId":"b","op":"ping","args":"x"}')).toBeNull();
    expect(parseBrowserMessage('{"t":"rpc","id":"1","runnerId":"b","op":"ping","args":[1]}')).toBeNull();
    expect(parseBrowserMessage(JSON.stringify({ t: "rpc", id: "x".repeat(600), runnerId: "b", op: "ping" }))).toBeNull();
  });
  test("hello's starts waiting for the person (peerStarts) pass checked, and peer frames take the start ops", () => {
    const runner = { id: "runner-local", name: "Local", hostname: "mac", version: "0", protocol: 1, harnesses: [] };
    const start = { id: "ps-1", fromRunner: { id: "runner-dev", name: "dev" }, fromSession: { id: "claude:d@runner-dev", title: "t" }, folder: "/p", harness: "claude", mode: "default", modeWords: "asks", source: "subscription", prompt: "go", at: 1, expiresAt: 2 };
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, peerStarts: [start, { ...start, prompt: 5 }] } })) as any).runner.peerStarts).toEqual([start]);
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, peerStarts: "x" } })) as any).runner.peerStarts).toBeUndefined();
    for (const op of ["start", "cancelStart", "report"]) expect(parseRunnerMessage(JSON.stringify({ t: "peer", to: "runner-dev", m: { k: "req", rid: "1", op, args: {} } }))).toBeTruthy();
    expect(parseRunnerMessage(JSON.stringify({ t: "peer", to: "runner-dev", m: { k: "req", rid: "1", op: "answerPeerStart", args: {} } }))).toBeNull();
  });
  test("hello needs the full runner shape; unknown harnesses are dropped", () => {
    const runner = { id: "u1", name: "box", hostname: "box.local", version: "0.2.0", protocol: 1, harnesses: [{ id: "claude", version: "2.1" }, { id: "pi", version: "1" }, { id: "toString", version: "1" }] };
    expect(parseRunnerMessage(JSON.stringify({ t: "hello", runner }))).toEqual({ t: "hello", runner: { ...runner, harnesses: [{ id: "claude", version: "2.1" }] } });
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, name: undefined } })) as any).runner.name).toBe("box.local");
    // The other servers a runner also serves: well-formed entries pass, rebuilt; the rest are left out.
    const upstreams = [{ kind: "desktop", label: "Tether on mac", connected: true, extra: 1 }, { kind: "cloud", label: " a\nb ", connected: false }, { kind: "other", label: "x", connected: true }, { kind: "cloud", label: 5, connected: true }, "x"];
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, upstreams } })) as any).runner.upstreams).toEqual([{ kind: "desktop", label: "Tether on mac", connected: true }, { kind: "cloud", label: "a b", connected: false }]);
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, upstreams: "no" } })) as any).runner.upstreams).toBeUndefined();
    // A revoked token's error passes; anything else in `error` is dropped.
    const errs = [{ kind: "cloud", label: "a", connected: false, error: "token_revoked" }, { kind: "cloud", label: "b", connected: false, error: "<b>x</b>" }];
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, upstreams: errs } })) as any).runner.upstreams).toEqual([{ kind: "cloud", label: "a", connected: false, error: "token_revoked" }, { kind: "cloud", label: "b", connected: false }]);
    const oddLabels = [{ kind: "cloud", label: "a\u202eb\u200c", connected: true }, { kind: "cloud", label: "\u200b \u2066", connected: true }, { kind: "desktop", label: "😀".repeat(90), connected: true }];
    const got = (parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, upstreams: oddLabels } })) as any).runner.upstreams;
    expect(got.map((u: any) => u.label)).toEqual(["ab", "😀".repeat(80)]);
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, upstreams: Array(40).fill({ kind: "cloud", label: "x", connected: true }) } })) as any).runner.upstreams).toHaveLength(16);
    // stopAll's flags (the desktop app): only their one shape passes.
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, stopAll: true, paused: "stopped" } })) as any).runner).toMatchObject({ stopAll: true, paused: "stopped" });
    const odd = (parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, stopAll: "yes", paused: "maybe" } })) as any).runner;
    expect([odd.stopAll, odd.paused]).toEqual([undefined, undefined]);
    // A draft's "/" menu (listFolderCommands): passes as true only; an older runner has none.
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, folderCommands: true } })) as any).runner.folderCommands).toBe(true);
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, folderCommands: "yes" } })) as any).runner.folderCommands).toBeUndefined();
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner })) as any).runner.folderCommands).toBeUndefined();
    // An older runner's Home agent folder passes when it's an absolute path (browsers hide its chats), and is dropped otherwise.
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, homeFolder: "/home/me/.config/tether/home" } })) as any).runner.homeFolder).toBe("/home/me/.config/tether/home");
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, homeFolder: "rel" } })) as any).runner.homeFolder).toBeUndefined();
    // The runner's home folder (No folder's "~") passes when it's an absolute path.
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, userHome: "/home/me" } })) as any).runner.userHome).toBe("/home/me");
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, userHome: "~" } })) as any).runner.userHome).toBeUndefined();
    // The git module's flag is kept; anything but true is dropped.
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, git: true } })) as any).runner.git).toBe(true);
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, git: "yes" } })) as any).runner.git).toBeUndefined();
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, gitActions: true } })) as any).runner.gitActions).toBe(true);
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, gitActions: 1 } })) as any).runner.gitActions).toBeUndefined();
    // Checkpoint steps (an older runner has none: the web shows turns only).
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, checkpointSteps: true } })) as any).runner.checkpointSteps).toBe(true);
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, checkpointSteps: "yes" } })) as any).runner.checkpointSteps).toBeUndefined();
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner })) as any).runner.checkpointSteps).toBeUndefined();
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, files: true } })) as any).runner.files).toBe(true);
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, files: "yes" } })) as any).runner.files).toBeUndefined();
    // Images a reply names by a path on the runner (SPEC §10 Images on the runner): an older runner can't read them.
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, localImages: true } })) as any).runner.localImages).toBe(true);
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, localImages: "yes" } })) as any).runner.localImages).toBeUndefined();
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, pinning: true } })) as any).runner.pinning).toBe(true);
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, pinning: "yes" } })) as any).runner.pinning).toBeUndefined();
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, spawnedFamily: true } })) as any).runner.spawnedFamily).toBe(true);
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, spawnedFamily: 1 } })) as any).runner.spawnedFamily).toBeUndefined();
    // The build stamp from git: commit, date, branch and dirty.
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, build: { commit: "abc1234", date: "2026-11-21", branch: "main", dirty: false, behind: 3 } } })) as any).runner.build).toEqual({ commit: "abc1234", date: "2026-11-21", branch: "main", dirty: false, behind: 3 });
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, build: { commit: "abc1234", date: "2026-11-21", dirty: true } } })) as any).runner.build).toEqual({ commit: "abc1234", date: "2026-11-21", dirty: true });
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, build: "bogus" } })) as any).runner.build).toBeUndefined();
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, build: { commit: "" } } })) as any).runner.build).toBeUndefined();
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, existingWorktrees: true } })) as any).runner.existingWorktrees).toBe(true);
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, existingWorktrees: 1 } })) as any).runner.existingWorktrees).toBeUndefined();
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, archiveWorktree: true } })) as any).runner.archiveWorktree).toBe(true);
    expect((parseRunnerMessage(JSON.stringify({ t: "hello", runner: { ...runner, archiveWorktree: "yes" } })) as any).runner.archiveWorktree).toBeUndefined();
    for (const bad of [{ id: "x" }, { ...runner, harnesses: "no" }, { ...runner, protocol: "1" }, { ...runner, hostname: 3 }, { ...runner, id: "" }, null])
      expect(parseRunnerMessage(JSON.stringify({ t: "hello", runner: bad }))).toBeNull();
  });
  test("runner frames", () => {
    expect(parseRunnerMessage('{"t":"result","id":"s1","ok":true}')?.t).toBe("result");
    expect(parseRunnerMessage('{"t":"event","sessionId":"claude:x","seq":3,"event":{"type":"reset","messages":[]}}')?.t).toBe("event");
    expect(parseRunnerMessage('{"t":"summary","summary":{"kind":"remove","epoch":"e","seq":1,"ids":[]}}')?.t).toBe("summary");
    // An older runner's Home agent frame isn't understood any more: dropped.
    expect(parseRunnerMessage('{"t":"homeChat","sessionId":"claude:x","rev":5}')).toBeNull();
    expect(parseRunnerMessage('{"t":"result","id":"s1","ok":false,"error":"x","junk":1}')).toEqual({ t: "result", id: "s1", ok: false, data: undefined, error: "x" });
    expect(parseRunnerMessage('{"t":"term","attachId":"a1","data":""}')?.t).toBe("term");
    for (const bad of ['{"t":"hello"}', '{"t":"result","id":"s1"}', '{"t":"event","sessionId":"x","seq":1,"event":{}}', '{"t":"summary","summary":{"kind":"bogus","seq":1}}', '{"t":"summary","summary":{"kind":"all","sessions":[]}}', '{"t":"summary","summary":{"kind":"all","seq":1,"sessions":[]}}', '{"t":"term","attachId":"a"}', '{"t":"event","sessionId":"x","seq":1.5,"event":{}}', '{"t":"rpc"}', "{"])
      expect(parseRunnerMessage(bad)).toBeNull();
  });
  test("terminal chunks survive base64, including large and non-UTF-8 bytes", () => {
    const bytes = new Uint8Array(100_000).map((_, i) => (i * 7) % 256);
    expect(decodeChunk(encodeChunk(bytes))).toEqual(bytes);
    expect(encodeChunk(new TextEncoder().encode("hi"))).toBe("aGk=");
  });
});

test("malformed rpc and result frames still yield their id when it parses", () => {
  expect(malformedId('{"t":"rpc","id":"7","op":3}', "rpc")).toBe("7");
  expect(malformedId('{"t":"result","id":"s1"}', "result")).toBe("s1");
  expect(malformedId('{"t":"rpc","id":7}', "rpc")).toBeNull();
  expect(malformedId("{", "rpc")).toBeNull();
  expect(malformedId('{"t":"result","id":"s1"}', "rpc")).toBeNull();
});
