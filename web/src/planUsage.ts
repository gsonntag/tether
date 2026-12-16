// Home's Usage: every subscription's plan limits from every runner, one card per account. The same
// account signed in on several runners (the Mac and an SSH host) is one card, with its newest report.

import type { PlanUsage, PlanWindow } from "../../shared/transcript";

export interface RunnerPlan {
  runnerId: string;
  harness: string;
  source: string;
  plan: PlanUsage;
  identity?: { email: string; organization: string; accountId?: string };
  tier?: string;
}

export interface PlanCard {
  key: string;
  harness: string;
  /** whose it is: the email when the harness says, else nothing (one card per runner then) */
  email?: string;
  /** its tier ("Max", "Pro", "Plus"), when a runner said */
  tier?: string;
  plan: PlanUsage;
  /** the runners it's signed in on */
  runnerIds: string[];
}

const windows = (p: PlanUsage): PlanWindow[] => [p.fiveHour, p.week, p.month, ...(p.pools ?? []).flatMap((x) => [x.fiveHour, x.week, x.month])].filter((w): w is PlanWindow => !!w);
/** When its newest window was reported (0: not known). */
export const reportedAt = (p: PlanUsage) => Math.max(0, ...windows(p).map((w) => w.at ?? 0));
const hasWindows = (p: PlanUsage) => windows(p).length > 0;

/**
 * Without an identity (Codex, Antigravity): its windows, as they say whose they are. Two runners on
 * one account report the same use and the same reset times (to the minute); two accounts rarely do.
 */
const fingerprint = (p: PlanUsage) => {
  const w = (x?: PlanWindow) => (x ? `${Math.round(x.percent)}@${x.resetsAt ? Math.round(x.resetsAt / 60_000) : "-"}` : "");
  return [w(p.fiveHour), w(p.week), ...(p.month ? [w(p.month)] : []), ...(p.pools ?? []).map((x) => `${x.id}:${w(x.fiveHour)}/${w(x.week)}${x.month ? `/${w(x.month)}` : ""}`)].join("|");
};

/** Tiers sold under another name than the harness reports. */
const TIER_NAMES: Record<string, string> = { max_20x: "Ultra" };

/** A tier as people say it: "max_20x" -> "Ultra", "max" -> "Max", "claude_max_5x" -> "Max 5x", "plus" -> "Plus". */
export function tierLabel(tier: string): string {
  const named = TIER_NAMES[tier.toLowerCase().replace(/^(claude|chatgpt)[ _-]?/, "").replace(/[ -]/g, "_")];
  if (named) return named;
  const words = tier.replace(/^(claude|chatgpt)[ _-]?/i, "").split(/[ _-]+/).filter(Boolean);
  return words.map((w) => (/^\d+x$/i.test(w) ? w.toLowerCase() : w === "AI" ? "AI" : w[0]!.toUpperCase() + w.slice(1).toLowerCase())).join(" ") || tier;
}

/** One card per account: by its identity (account id, else email and organization), else by its windows. */
export function mergePlans(list: RunnerPlan[]): PlanCard[] {
  const cards = new Map<string, PlanCard>();
  for (const p of list) {
    if (!hasWindows(p.plan)) continue;
    const who = p.identity ? (p.identity.accountId || `${p.identity.email.toLowerCase()}\u0000${p.identity.organization}`) : `windows\u0000${fingerprint(p.plan)}`;
    const key = `${p.harness}\u0000${who}`;
    const had = cards.get(key);
    if (!had) {
      cards.set(key, { key, harness: p.harness, ...(p.identity ? { email: p.identity.email } : {}), ...(p.tier ? { tier: tierLabel(p.tier) } : {}), plan: p.plan, runnerIds: [p.runnerId] });
      continue;
    }
    if (!had.tier && p.tier) had.tier = tierLabel(p.tier);
    if (!had.runnerIds.includes(p.runnerId)) had.runnerIds.push(p.runnerId);
    if (reportedAt(p.plan) > reportedAt(had.plan)) had.plan = p.plan;
  }
  const order = ["claude", "codex", "antigravity", "opencode"];
  return [...cards.values()].sort((a, b) => (order.indexOf(a.harness) + 1 || 99) - (order.indexOf(b.harness) + 1 || 99) || (a.email ?? "").localeCompare(b.email ?? ""));
}
