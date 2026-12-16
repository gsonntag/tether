import { expect, test } from "bun:test";
import { mergePlans, tierLabel } from "./planUsage";

const id = (email: string) => ({ email, organization: "Org", accountId: email });

test("the same account on two runners is one card with the newest report", () => {
  const cards = mergePlans([
    { runnerId: "mac", harness: "claude", source: "subscription", identity: id("a@x.dev"), plan: { week: { percent: 40, at: 100 } } },
    { runnerId: "dev", harness: "claude", source: "account:1", identity: id("a@x.dev"), plan: { week: { percent: 52, at: 200 } } },
    { runnerId: "dev", harness: "claude", source: "subscription", identity: id("b@x.dev"), plan: { fiveHour: { percent: 10 } } },
  ]);
  expect(cards.map((c) => [c.email, c.runnerIds, c.plan.week?.percent ?? c.plan.fiveHour?.percent])).toEqual([
    ["a@x.dev", ["mac", "dev"], 52],
    ["b@x.dev", ["dev"], 10],
  ]);
});

test("tiers read as people say them, and a card takes the first runner's tier", () => {
  const cards = mergePlans([
    { runnerId: "mac", harness: "claude", source: "subscription", identity: id("a@x.dev"), plan: { week: { percent: 1 } } },
    { runnerId: "dev", harness: "claude", source: "account:1", identity: id("a@x.dev"), tier: "claude_max_20x", plan: { week: { percent: 2 } } },
    { runnerId: "dev", harness: "codex", source: "subscription", identity: id("c@x.dev"), tier: "plus", plan: { week: { percent: 3 } } },
  ]);
  expect(cards.map((c) => c.tier)).toEqual(["Ultra", "Plus"]);
});

test("no identity: one card per set of windows; no windows: no card; Claude first", () => {
  const cards = mergePlans([
    { runnerId: "mac", harness: "codex", source: "subscription", plan: { week: { percent: 5, resetsAt: 600_000 } } },
    { runnerId: "dev", harness: "codex", source: "subscription", plan: { week: { percent: 7, resetsAt: 600_000 } } },
    { runnerId: "box", harness: "codex", source: "subscription", plan: { week: { percent: 7, resetsAt: 600_010 } } },
    { runnerId: "dev", harness: "claude", source: "subscription", identity: id("a@x.dev"), plan: {} },
    { runnerId: "dev", harness: "claude", source: "account:2", identity: id("c@x.dev"), plan: { week: { percent: 1 } } },
  ]);
  expect(cards.map((c) => `${c.harness}:${c.runnerIds.join(",")}`)).toEqual(["claude:dev", "codex:mac", "codex:dev,box"]);
});

test("tier names: max_20x is sold as Ultra; Max and the rest as the harness says them", () => {
  expect(["max_20x", "claude_max_20x", "max", "max_5x", "plus", "pro", "free", "Google AI Pro"].map(tierLabel)).toEqual(["Ultra", "Ultra", "Max", "Max 5x", "Plus", "Pro", "Free", "Google AI Pro"]);
});

test("monthly windows and multi-pool plans produce cards", () => {
  const cards = mergePlans([
    { runnerId: "mac", harness: "codex", source: "subscription", identity: { email: "c@x.dev", organization: "" }, tier: "free", plan: { month: { percent: 61, resetsAt: 1_799_735_579_000 } } },
    {
      runnerId: "mac",
      harness: "antigravity",
      source: "subscription",
      tier: "Google AI Pro",
      plan: {
        fiveHour: { percent: 5, resetsAt: 1_797_477_033_000 },
        pools: [
          { id: "gemini", name: "Gemini Models", fiveHour: { percent: 5, resetsAt: 1_797_477_033_000 }, week: { percent: 2, resetsAt: 1_797_877_594_000 } },
          { id: "other", name: "Claude and GPT models", fiveHour: { percent: 0 }, week: { percent: 0 } },
        ],
      },
    },
  ]);
  expect(cards.map((c) => [c.harness, c.email, c.tier])).toEqual([
    ["codex", "c@x.dev", "Free"],
    ["antigravity", undefined, "Google AI Pro"],
  ]);
  expect(cards[0]?.plan.month?.percent).toBe(61);
  expect(cards[1]?.plan.pools?.length).toBe(2);
});
