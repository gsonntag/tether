// Antigravity's rate limits (SPEC §5), from its own `agy usage --json`.
//
// Antigravity partitions quota into separate pools: Gemini models (shared unified pool) and
// Other models (Claude and GPT models with separate fixed rate limits). Limits are cached in
// antigravity-windows.json across runner restarts.

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { mergePlan, reportedAt } from "../../../../shared/labels";
import type { PlanPool, PlanUsage, PlanWindow } from "../../../../shared/transcript";
import { CONFIG_DIR } from "../../config";
import { childEnv } from "../../childEnv";
import { HARNESS_BINS } from "../detect";

interface Windows {
  plan?: PlanUsage;
}

let file: string | undefined = process.env.NODE_ENV === "test" ? undefined : join(CONFIG_DIR, "antigravity-windows.json");
let kept: Windows | undefined;

/** Tests: where it's kept (undefined: memory only), starting empty. */
export function windowsIn(path: string | undefined) {
  file = path;
  kept = undefined;
}

function load(): Windows {
  if (kept) return kept;
  kept = {};
  if (file) {
    try {
      kept = { ...kept, ...JSON.parse(readFileSync(file, "utf8")) };
    } catch {}
  }
  return kept!;
}

function save() {
  if (!file || !kept) return;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(kept), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch {}
}

/** The latest report, kept for stored sessions across restarts. */
export function keepPlan(report: PlanUsage) {
  const w = load();
  w.plan = mergePlan(w.plan, reportedAt(report));
  save();
}

export const keptPlan = (): PlanUsage | undefined => load().plan;

/** Normalizes pool IDs to "gemini" and "other" (or sanitized name). */
export function poolIdOf(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes("gemini")) return "gemini";
  if (lower.includes("claude") || lower.includes("gpt") || lower.includes("3p") || lower.includes("other")) return "other";
  return lower.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "default";
}

/**
 * Parses the `data` of `agy usage --json` into multi-pool PlanUsage.
 */
export function parseQuotaSummary(raw: any, at = Date.now()): PlanUsage {
  const data = raw?.response ?? raw?.userQuotaSummary ?? raw ?? {};
  const groups = Array.isArray(data.groups) ? data.groups : [];
  const pools: PlanPool[] = [];

  for (const g of groups) {
    const name: string = g?.displayName ?? g?.name ?? "";
    const id = poolIdOf(name || (pools.length === 0 ? "gemini" : "other"));
    const buckets = Array.isArray(g?.buckets) ? g.buckets : Array.isArray(g?.limits) ? g.limits : [];
    let fiveHour: PlanWindow | undefined;
    let week: PlanWindow | undefined;

    for (const b of buckets) {
      const windowType: string = b?.window ?? b?.duration ?? "";
      const left = b?.remaining_fraction ?? b?.remainingFraction;
      const remaining: number | undefined = typeof left === "number" ? left : undefined;
      if (remaining === undefined) continue;

      const percent = Math.min(100, Math.max(0, Math.round((1 - remaining) * 100)));
      const exhausted = remaining <= 0 || b?.exhausted === true;
      const reset = b?.reset_time ?? b?.resetTime;
      // An untouched limit has no reset: Antigravity says 1970.
      const resetsAt = typeof reset === "string" ? Date.parse(reset) : undefined;
      const win: PlanWindow = { percent, ...(resetsAt !== undefined && resetsAt > 0 ? { resetsAt } : {}), ...(exhausted ? { exhausted: true } : {}), at };

      if (windowType === "5h" || windowType === "five_hour") {
        fiveHour = win;
      } else if (windowType === "weekly" || windowType === "seven_day") {
        week = win;
      }
    }

    if (fiveHour || week) {
      pools.push({
        id,
        name: name || (id === "gemini" ? "Gemini Models" : "Claude and GPT models"),
        ...(fiveHour ? { fiveHour } : {}),
        ...(week ? { week } : {}),
      });
    }
  }

  // Root fiveHour/week reflect the primary pool (Gemini) for single-pool callers.
  const primary = pools.find((p) => p.id === "gemini") ?? pools[0];
  return {
    ...(primary?.fiveHour ? { fiveHour: primary.fiveHour } : {}),
    ...(primary?.week ? { week: primary.week } : {}),
    ...(pools.length > 0 ? { pools } : {}),
    complete: true,
  };
}

/** What `agy usage --json` printed, as plan limits; throws when it isn't that. */
export function parseUsage(output: string, at = Date.now()): PlanUsage {
  const raw = JSON.parse(output);
  const plan = raw?.command?.name === "usage" && Array.isArray(raw.command.data?.groups) ? parseQuotaSummary(raw.command.data, at) : undefined;
  if (!plan?.pools?.length) throw new Error("Antigravity reported no limits.");
  return plan;
}

/** A report is reused this long: each one starts a process. */
const FRESH_MS = 10_000;
let asking: Promise<PlanUsage | undefined> | undefined;
let askedAt = 0;

/** The limits now (`agy usage --json`, agy 1.5.22 and later); the last ones known when it can't say. */
export function refreshAntigravityQuota(): Promise<PlanUsage | undefined> {
  if (asking) return asking;
  if (Date.now() - askedAt < FRESH_MS) return Promise.resolve(keptPlan());
  askedAt = Date.now();
  asking = (async () => {
    try {
      const p = Bun.spawn([HARNESS_BINS.antigravity, "usage", "--json"], { cwd: homedir(), env: childEnv(), stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 20_000 });
      const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      if (code === 0) keepPlan(parseUsage(out));
    } catch {}
    return keptPlan();
  })().finally(() => (asking = undefined));
  return asking;
}
