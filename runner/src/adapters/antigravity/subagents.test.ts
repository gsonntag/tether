import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childrenIn, hookArgs, hooksIn } from "./hooks";
import { childInfo, childrenOf, matchCalls } from "./subagents";

const dir = mkdtempSync(join(tmpdir(), "tether agy's hooks-"));
hooksIn(dir);
const unlock = () => {
  for (const d of ["antigravity-hooks", "antigravity-hooks/.agents"]) if (existsSync(join(dir, d))) chmodSync(join(dir, d), 0o700);
};
afterAll(() => {
  unlock();
  rmSync(dir, { recursive: true, force: true });
});

const P = "9544409d-dd88-489e-a4f2-c30b612311f1";
const C = "ee7e7aa7-d654-47c5-9661-8ef7d2124455";
/** As agy 1.5.23 sent it. */
const input = (over: object = {}) => ({
  conversationId: P,
  rootConversationId: P,
  hookEventName: "PostToolUse",
  lastUserInput: "private words",
  result: `Created the following subagent:\n{\n  "conversationId":  "${C}",\n  "logAbsoluteUri":  "file:///x"\n}`,
  toolCall: { id: "call_1", name: "invoke_subagent", args: { Prompt: "Say pong", Role: "Responder", TypeName: "self" } },
  ...over,
});

test("a hook input names the subagent, its parent and the call that started it", () => {
  expect(childrenIn(input(), 5)).toEqual([{ nativeId: C, parent: P, toolId: "call_1", prompt: "Say pong", role: "Responder", type: "self", at: 5 }]);
});

test("anything else is no subagent", () => {
  expect(childrenIn(null)).toEqual([]);
  expect(childrenIn(input({ conversationId: "../x" }))).toEqual([]);
  expect(childrenIn(input({ result: `"conversationId": "../../etc"` }))).toEqual([]);
  expect(childrenIn(input({ result: `"conversationId": "${P}"` }))).toEqual([]);
  expect(childrenIn(input({ toolCall: { id: "c", name: "run_command", args: {} } }))).toEqual([]);
});

test("the hook's own command hands its input over; only ids and the call are kept, and survive a restart", async () => {
  const [flag, added] = hookArgs();
  expect(flag).toBe("--add-dir");
  const file = join(added!, ".agents", "hooks.json");
  expect(statSync(file).mode & 0o777).toBe(0o400);
  hookArgs(); // again over the read-only one
  const command = JSON.parse(readFileSync(file, "utf8"))["tether-subagents"].PostToolUse[0].hooks[0].command;
  const p = Bun.spawn(["sh", "-c", command], { env: { PATH: process.env.PATH! }, stdin: new Blob([JSON.stringify(input())]), stdout: "pipe" });
  expect((await new Response(p.stdout).text()).trim()).toBe("{}");
  expect(childrenOf(P).map((c) => c.nativeId)).toEqual([C]);
  expect(readdirSync(join(dir, "antigravity-events"))).toEqual([]);
  expect(readFileSync(join(dir, "antigravity-subagents.jsonl"), "utf8")).not.toContain("private words");
  hooksIn(dir);
  expect(childInfo(C)?.parent).toBe(P);
});

test("the hook's folder is read-only, and anything put in it is gone at the next start", () => {
  const added = hookArgs()[1]!;
  expect(statSync(added).mode & 0o222).toBe(0);
  expect(statSync(join(added, ".agents")).mode & 0o222).toBe(0);
  unlock();
  mkdirSync(join(added, ".agents", "plugins", "x"), { recursive: true });
  writeFileSync(join(added, ".agents", "plugins", "x", "hooks.json"), "{}");
  hookArgs();
  expect(readdirSync(join(added, ".agents"))).toEqual(["hooks.json"]);
});

test("subagents pair with calls by the call's id", () => {
  const kid = (nativeId: string, toolId: string) => ({ nativeId, toolId, parent: P, prompt: "same", at: 0 });
  const m = matchCalls([kid("a", "c2"), kid("b", "c1"), kid("d", "gone")], [{ toolId: "c1" }, { toolId: "c2" }]);
  expect([...m].map(([k, c]) => [k, c.toolId])).toEqual([["a", "c2"], ["b", "c1"]]);
});
