// Home's Usage (planUsage.ts): each subscription's plan limits, one card per account across runners,
// as bars for its 5-hour and weekly windows (and each pool's, for harnesses that split them).

import { useEffect, useMemo, useState } from "react";
import { resetTime } from "../../../shared/labels";
import { HARNESS_LABELS, type HarnessId, type PlanWindow } from "../../../shared/transcript";
import { rpc } from "../connection";
import { mergePlans, type RunnerPlan } from "../planUsage";
import { accessOf } from "../runners";
import { useStore } from "../store";
import { HarnessGlyph } from "./SessionRow";
import { useNow } from "./useNow";

const POLL_MS = 60_000;

export function HomeUsage() {
  const runners = useStore((s) => s.runners);
  const linkOpen = useStore((s) => s.link === "open");
  // Plan usage names accounts: only runners the person manages.
  const mine = useMemo(() => runners.filter((r) => r.online && accessOf(r) === "manage"), [runners]);
  const key = mine.map((r) => r.id).join(",");
  const [list, setList] = useState<RunnerPlan[]>();
  const now = useNow();

  useEffect(() => {
    if (!linkOpen || !mine.length) return;
    let gone = false;
    const load = async (refresh: boolean) => {
      const got = await Promise.all(mine.map((r) => rpc(r.id, "planUsages", refresh ? { refresh } : {}).then((x) => x.plans.map((p) => ({ ...p, runnerId: r.id }))).catch(() => [] as RunnerPlan[])));
      if (!gone) setList(got.flat());
    };
    void load(true);
    const t = setInterval(() => void load(false), POLL_MS);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [key, linkOpen]);

  const cards = useMemo(() => mergePlans(list ?? []), [list]);
  if (!cards.length) return null;
  const many = mine.length > 1;
  const runnerName = (id: string) => runners.find((r) => r.id === id)?.name || id;

  return (
    <section className="t-section" aria-labelledby="t-home-usage">
      <div className="t-section-head">
        <h2 id="t-home-usage">Usage</h2>
      </div>
      <div className="t-usage-cards" role="list">
        {cards.map((c) => {
          const rows: { name: string; w: PlanWindow; week: boolean }[] = [];
          const add = (prefix: string, p: { fiveHour?: PlanWindow; week?: PlanWindow; month?: PlanWindow }) => {
            if (p.fiveHour && !(p.fiveHour.resetsAt && p.fiveHour.resetsAt <= now)) rows.push({ name: `${prefix}5 hours`, w: p.fiveHour, week: false });
            if (p.week && !(p.week.resetsAt && p.week.resetsAt <= now)) rows.push({ name: `${prefix}Week`, w: p.week, week: true });
            if (p.month && !(p.month.resetsAt && p.month.resetsAt <= now)) rows.push({ name: `${prefix}Month`, w: p.month, week: true });
          };
          if (c.plan.pools?.length) c.plan.pools.forEach((p) => add(`${p.name} · `, p));
          else add("", c.plan);
          return (
            <div key={c.key} className="t-usage-card" role="listitem">
              <div className="t-usage-card-head">
                <HarnessGlyph harness={c.harness as HarnessId} />
                <span className="t-usage-card-name" title={c.email}>{c.email ?? HARNESS_LABELS[c.harness as HarnessId] ?? c.harness}</span>
                {c.tier && <span className="t-usage-card-tier">{c.tier}</span>}
              </div>
              {many && <div className="t-usage-card-where">On {c.runnerIds.map(runnerName).join(", ")}</div>}
              {rows.length === 0 && <div className="t-usage-card-reset">Nothing used in its current windows.</div>}
              {rows.map((r) => {
                const pct = Math.max(0, Math.min(100, Math.round(r.w.percent)));
                const level = r.w.exhausted || pct >= 100 ? "full" : pct >= 80 ? "high" : "";
                return (
                  <div key={r.name} className="t-usage-row">
                    <div className="t-usage-row-label">
                      <span>{r.name}</span>
                      <span className={`t-usage-pct ${level}`}>{r.w.exhausted ? "Out" : `${pct}%`}</span>
                    </div>
                    <div className="t-usage-bar-track" role="meter" aria-label={`${r.name}: ${pct}%`} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                      <div className={`t-usage-bar-fill ${level}`} style={{ width: `${pct}%` }} />
                    </div>
                    {r.w.resetsAt && <div className="t-usage-card-reset">Resets {resetTime(r.w.resetsAt, r.week)}</div>}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </section>
  );
}
