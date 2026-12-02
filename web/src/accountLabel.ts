import { useEffect, useState } from "react";
import type { BillingSource } from "../../shared/credentials";
import type { HarnessAccount } from "../../shared/harnessLogin";
import type { HarnessId } from "../../shared/transcript";
import { resolveAccountLabels, type AccountLabelEntry } from "./accountLabels";
import { rpc } from "./connection";
import { accessOf } from "./runners";
import { useStore } from "./store";

export interface CachedAccounts {
  labels: Partial<Record<BillingSource, string>>;
  entries: Partial<Record<BillingSource, AccountLabelEntry>>;
  probes: Partial<Record<BillingSource, HarnessAccount["probe"]>>;
}

const cache = new Map<string, CachedAccounts>();
const inFlight = new Map<string, Promise<void>>();
const generations = new Map<string, number>();
/** When each key was last (re)loaded: a mount within REVALIDATE_MS of it reuses that read (G8). */
const loadedAt = new Map<string, number>();
const REVALIDATE_MS = 10_000;
const listeners = new Map<string, Set<() => void>>();

function genOf(key: string): number {
  return generations.get(key) ?? 0;
}

function bumpGen(key: string): number {
  const next = genOf(key) + 1;
  generations.set(key, next);
  return next;
}

function notify(key: string) {
  for (const fn of [...(listeners.get(key) ?? [])]) fn();
}

function subscribe(key: string, fn: () => void): () => void {
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(fn);
  return () => {
    set!.delete(fn);
    if (!set!.size) listeners.delete(key);
  };
}

function fetchAccountLabels(
  runnerId: string,
  harness: HarnessId,
  force = false,
  callRpc: typeof rpc = rpc,
): Promise<void> {
  const key = `${runnerId}\0${harness}`;
  if (!force && inFlight.has(key)) return inFlight.get(key)!;
  const myGen = force ? bumpGen(key) : genOf(key);
  loadedAt.set(key, Date.now());
  const run = Promise.all([
    callRpc(runnerId, "harnessLoginStatus", { harness }).catch(() => undefined),
    harness === "claude" ? callRpc(runnerId, "listHarnessAccounts", { harness }).catch(() => undefined) : Promise.resolve([]),
  ]).then(([status, accounts]) => {
    if (genOf(key) !== myGen) return;
    // A failed read keeps what was known (nothing cached means the next mount tries again).
    if (!status && !accounts) return;
    if (!accounts) accounts = cache.get(key) ? undefined : [];
    if (!accounts) return;
    const items = [
      ...(status ? [{ source: "subscription" as BillingSource, status }] : []),
      ...accounts.map((a) => ({
        source: a.source as BillingSource,
        status: a.status,
        available: a.available,
        probe: a.probe,
        managedBy: a.managedBy,
        hint: a.hint,
      })),
    ];
    const next = resolveAccountLabels(items);
    // A failed status read keeps the main login's label from before.
    const prior = cache.get(key);
    if (!status && prior?.entries.subscription) {
      next.labels.subscription = prior.labels.subscription;
      next.entries.subscription = prior.entries.subscription;
    }
    cache.set(key, next);
    notify(key);
  }).finally(() => {
    if (inFlight.get(key) === run) inFlight.delete(key);
  });
  inFlight.set(key, run);
  return run;
}

/** Invalidates cached account labels for a runner/harness after login, logout, or rename. */
export function invalidateAccountLabelCache(runnerId: string, harness: HarnessId) {
  const key = `${runnerId}\0${harness}`;
  bumpGen(key);
  cache.delete(key);
  inFlight.delete(key);
  notify(key);
}

/** Tests: reset module-level account label cache. */
export function clearAccountLabelCache() {
  for (const key of new Set([...cache.keys(), ...inFlight.keys(), ...generations.keys()])) bumpGen(key);
  cache.clear();
  inFlight.clear();
  loadedAt.clear();
}

/** Tests: make the cached read older than the revalidate window. */
export function ageAccountLabelCache(runnerId: string, harness: HarnessId) {
  loadedAt.set(`${runnerId}\0${harness}`, 0);
}

/** Tests: read cached labels for a (runnerId, harness). */
export function getCachedAccountLabels(runnerId: string, harness: HarnessId): CachedAccounts | undefined {
  return cache.get(`${runnerId}\0${harness}`);
}

/** Test/internal: subscribe to cache updates for a (runnerId, harness), reloading on invalidation if absent. */
export function subscribeAccountLabels(
  runnerId: string,
  harness: HarnessId,
  onChange: () => void,
  callRpc: typeof rpc = rpc,
): () => void {
  const key = `${runnerId}\0${harness}`;
  const unsub = subscribe(key, () => {
    onChange();
    if (!cache.has(key)) void fetchAccountLabels(runnerId, harness, false, callRpc);
  });
  // Cached labels show at once and are read again when a view opens, so a rename or removal made
  // elsewhere (another browser, cswap) shows. Views opening together share one read (G8: each read
  // runs `claude auth status` per account): a read in flight, or one from the last few seconds, is reused.
  const fresh = inFlight.has(key) || Date.now() - (loadedAt.get(key) ?? -Infinity) < REVALIDATE_MS;
  if (!cache.has(key) || !fresh) void fetchAccountLabels(runnerId, harness, cache.has(key) && !inFlight.has(key), callRpc);
  return unsub;
}

/** Test/internal: directly invoke the deduplicated loader (used by hook and tests). */
export function loadAccountLabels(
  runnerId: string,
  harness: HarnessId,
  force = false,
  callRpc: typeof rpc = rpc,
): Promise<void> {
  return fetchAccountLabels(runnerId, harness, force, callRpc);
}

/** Tests: seed module-level cache for static render tests. */
export function seedAccountLabelCache(runnerId: string, harness: HarnessId, value: CachedAccounts) {
  const key = `${runnerId}\0${harness}`;
  bumpGen(key);
  cache.set(key, value);
  notify(key);
}

/**
 * Read account details through the owner-only op, separate from the shared billing sources.
 * Cached per (runnerId, harness) with in-flight deduplication and generation guards so
 * SessionHeader, BillingChip, and dialogs share probes and reload cleanly after invalidation (G8).
 */
export function useAccountLabel(runnerId: string | undefined, harness: HarnessId, wanted: boolean) {
  const reactiveLink = useStore((s) => s.link);
  const reactiveRunner = useStore((s) => s.runners.find((r) => r.id === runnerId));
  // Under renderToStaticMarkup (unit tests without DOM), Zustand's server snapshot returns initial state;
  // fall back to live getState() only when there is no real DOM so SSR tests can seed useStore.
  const hasDom = typeof document !== "undefined" && typeof document.createElement === "function";
  const live = hasDom ? undefined : useStore.getState();
  const link = live ? live.link : reactiveLink;
  const runner = live ? live.runners.find((r) => r.id === runnerId) : reactiveRunner;
  const allowed = wanted && link === "open" && !!runner?.online && accessOf(runner) === "manage";
  const key = runnerId ? `${runnerId}\0${harness}` : "";
  const [, tick] = useState(0);

  useEffect(() => {
    if (!allowed || !runnerId || !key) return;
    return subscribeAccountLabels(runnerId, harness, () => tick((n) => n + 1));
  }, [allowed, runnerId, harness, key]);

  const data = allowed && key ? cache.get(key) : undefined;
  return {
    label: data?.labels.subscription,
    labels: data?.labels,
    entries: data?.entries,
    probes: data?.probes,
    refresh: () => {
      if (allowed && runnerId) void fetchAccountLabels(runnerId, harness, true);
    },
  };
}
