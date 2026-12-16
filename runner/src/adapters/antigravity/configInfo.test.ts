import { afterEach, expect, setSystemTime, test } from "bun:test";
import { forgetAccount, lastTier, noteOpened, reader } from "./store";

const r = reader as any;
const realUse = r.use;
afterEach(() => {
  r.use = realUse;
  setSystemTime();
});

test("a failed refresh after the cache ages out keeps the last options", async () => {
  setSystemTime(new Date("2026-11-28T00:00:00Z"));
  noteOpened({ configOptions: [{ id: "model", currentValue: "m1" }], models: { availableModels: [{ modelId: "m1" }] } });
  setSystemTime(new Date("2026-11-28T00:11:00Z"));
  let calls = 0;
  r.use = async () => {
    calls++;
    throw new Error("agy timed out");
  };
  const [a, b] = await Promise.all([reader.configInfo(), reader.configInfo()]);
  expect(a.config).toEqual([{ id: "model", currentValue: "m1" }]);
  expect(a.availableModels).toEqual([{ modelId: "m1" }]);
  expect(b.config).toEqual(a.config);
  expect(calls).toBe(1);
});

test("a fresh cache is used without asking Antigravity", async () => {
  setSystemTime(new Date("2026-11-28T01:00:00Z"));
  noteOpened({ configOptions: [{ id: "model", currentValue: "m2" }] });
  r.use = async () => {
    throw new Error("should not be called");
  };
  expect((await reader.configInfo()).config).toEqual([{ id: "model", currentValue: "m2" }]);
});

test("a sign-in or sign-out forgets the old account's tier and asks again, keeping the options meanwhile", async () => {
  setSystemTime(new Date("2026-11-28T02:00:00Z"));
  noteOpened({ configOptions: [{ id: "model", currentValue: "m3" }], _meta: { antigravity: { tier: { name: "Google AI Pro" } } } });
  expect(lastTier).toBe("Google AI Pro");
  forgetAccount();
  expect(lastTier).toBeUndefined();
  let calls = 0;
  r.use = async () => {
    calls++;
    throw new Error("agy timed out");
  };
  expect((await reader.configInfo()).config).toEqual([{ id: "model", currentValue: "m3" }]);
  expect(calls).toBe(1);
  expect(lastTier).toBeUndefined();
});

test("a probe begun before a sign-in change neither records the old account nor is shared after it", async () => {
  setSystemTime(new Date("2026-11-28T03:00:00Z"));
  noteOpened({ configOptions: [{ id: "model", currentValue: "old" }] });
  forgetAccount();
  let release!: () => void;
  const answers = [
    { configOptions: [{ id: "model", currentValue: "old-account" }], _meta: { antigravity: { tier: { name: "Google AI Pro" } } } },
    { configOptions: [{ id: "model", currentValue: "new-account" }], _meta: { antigravity: { tier: { name: "Free" } } } },
  ];
  let calls = 0;
  r.use = async (fn: (c: any) => Promise<void>) => {
    const answer = answers[calls++]!;
    if (calls === 1) await new Promise<void>((res) => (release = res));
    await fn({ call: async (method: string) => (method === "session/new" ? answer : undefined) });
  };
  const first = reader.configInfo();
  await Bun.sleep(1);
  forgetAccount();
  const second = await reader.configInfo();
  expect(calls).toBe(2);
  expect(second.config).toEqual([{ id: "model", currentValue: "new-account" }]);
  expect(lastTier).toBe("Free");
  release();
  await first;
  expect(lastTier).toBe("Free");
  expect((await reader.configInfo()).config).toEqual([{ id: "model", currentValue: "new-account" }]);
  expect(calls).toBe(2);
});
