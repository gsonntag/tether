import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  keepPlan,
  keptPlan,
  parseQuotaSummary,
  parseUsage,
  poolIdOf,
  windowsIn,
} from "./quota";

const MOCK_QUOTA_RESPONSE = {
  response: {
    groups: [
      {
        displayName: "Gemini Models",
        description: "Models within this group: Gemini 3.8 Flash",
        buckets: [
          {
            bucketId: "gemini-weekly",
            displayName: "Weekly Limit Remaining",
            window: "weekly",
            remainingFraction: 0.96,
            resetTime: "2026-11-27T23:00:42Z",
          },
          {
            bucketId: "gemini-5h",
            displayName: "Five Hour Limit Remaining",
            window: "5h",
            remainingFraction: 0.92,
            resetTime: "2026-11-21T10:08:19Z",
          },
        ],
      },
      {
        displayName: "Claude and GPT models",
        description: "Models within this group: Claude Sonnet 4.6, Claude Opus 4.6",
        buckets: [
          {
            bucketId: "3p-weekly",
            displayName: "Weekly Limit Remaining",
            window: "weekly",
            remainingFraction: 0.47,
            resetTime: "2026-11-28T08:11:02Z",
          },
          {
            bucketId: "3p-5h",
            displayName: "Five Hour Limit Remaining",
            window: "5h",
            remainingFraction: 0,
            resetTime: "2026-11-21T13:11:02Z",
          },
        ],
      },
    ],
  },
};

let tempDir: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "quota-test-"));
  windowsIn(join(tempDir, "antigravity-windows.json"));
});

afterEach(() => {
  windowsIn(undefined);
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

test("poolIdOf identifies gemini vs other pools", () => {
  expect(poolIdOf("Gemini Models")).toBe("gemini");
  expect(poolIdOf("gemini-pro")).toBe("gemini");
  expect(poolIdOf("Claude and GPT models")).toBe("other");
  expect(poolIdOf("3p models")).toBe("other");
  expect(poolIdOf("Custom Group")).toBe("custom_group");
});

test("parseQuotaSummary parses multi-pool structure with Gemini and Other models", () => {
  const at = Date.UTC(2026, 10, 21, 8, 30);
  const plan = parseQuotaSummary(MOCK_QUOTA_RESPONSE, at);

  expect(plan.complete).toBe(true);
  expect(plan.pools?.length).toBe(2);

  const gemini = plan.pools?.find((p) => p.id === "gemini");
  expect(gemini?.name).toBe("Gemini Models");
  expect(gemini?.fiveHour?.percent).toBe(8); // 1 - 0.92 = 0.08
  expect(gemini?.fiveHour?.resetsAt).toBe(Date.parse("2026-11-21T10:08:19Z"));
  expect(gemini?.fiveHour?.exhausted).toBeUndefined();
  expect(gemini?.week?.percent).toBe(4); // 1 - 0.96 = 0.04
  expect(gemini?.week?.resetsAt).toBe(Date.parse("2026-11-27T23:00:42Z"));

  const other = plan.pools?.find((p) => p.id === "other");
  expect(other?.name).toBe("Claude and GPT models");
  expect(other?.fiveHour?.percent).toBe(100); // 1 - 0 = 1.00
  expect(other?.fiveHour?.exhausted).toBe(true);
  expect(other?.fiveHour?.resetsAt).toBe(Date.parse("2026-11-21T13:11:02Z"));
  expect(other?.week?.percent).toBe(53); // 1 - 0.47 = 0.53

  // Root windows mirror the primary (Gemini) pool
  expect(plan.fiveHour?.percent).toBe(8);
  expect(plan.week?.percent).toBe(4);
});

test("keepPlan and keptPlan persist plan limits to disk", () => {
  const plan = parseQuotaSummary(MOCK_QUOTA_RESPONSE);
  keepPlan(plan);

  const loaded = keptPlan();
  expect(loaded?.pools?.length).toBe(2);
  expect(loaded?.pools?.find((p) => p.id === "gemini")?.fiveHour?.percent).toBe(8);
  expect(loaded?.pools?.find((p) => p.id === "other")?.fiveHour?.percent).toBe(100);
});

test("parseUsage reads agy usage --json; an untouched limit has no reset", () => {
  const bucket = (window: string, remaining_fraction: number, reset_time: string) => ({ id: "x", window, remaining_fraction, reset_time });
  const out = (groups: unknown[]) => JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } });
  const plan = parseUsage(
    out([
      { name: "Gemini Models", buckets: [bucket("weekly", 0.66, "2026-12-08T08:53:31Z"), bucket("5h", 0.8, "2026-12-04T01:29:17Z")] },
      { name: "Claude and GPT models", buckets: [bucket("weekly", 1, "1970-01-01T00:00:00Z"), bucket("5h", 1, "1970-01-01T00:00:00Z")] },
    ]),
  );
  expect(plan.pools?.map((p) => [p.id, p.fiveHour?.percent, p.week?.percent])).toEqual([["gemini", 20, 34], ["other", 0, 0]]);
  expect(plan.fiveHour?.resetsAt).toBe(Date.parse("2026-12-04T01:29:17Z"));
  expect(plan.pools?.[1]?.week?.resetsAt).toBeUndefined();
  expect(() => parseUsage(out([]))).toThrow("no limits");
});
