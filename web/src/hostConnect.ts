// Connect on demand (desktop app): a host that isn't connected (Always connect off, or Disconnect)
// connects when something needs its runner, such as opening one of its sessions or marking them read,
// instead of reporting the runner offline.

import { hostConnection, hostOfRunner, hostsBridge, useHosts } from "./desktop";
import { useStore } from "./store";

const WAIT_MS = 45_000;

/** The SSH host behind a runner (desktop app), if it is one. */
export const hostFor = (runnerId: string) => hostOfRunner(useHosts.getState().hosts, runnerId);

/** Starts connecting the runner's host when it's not connected; true when it's a host (connected or now connecting). */
export function connectHostOf(runnerId: string): boolean {
  const host = hostFor(runnerId);
  if (!host) return false;
  if (hostConnection(host) === "connect") void hostsBridge()?.connect(host.id).catch(() => {});
  return true;
}

/** Resolves once the runner is online, connecting its host first if it has one; rejects after a while. */
export function runnerReady(runnerId: string): Promise<void> {
  const up = () => !!useStore.getState().runners.find((r) => r.id === runnerId)?.online;
  if (up()) return Promise.resolve();
  if (!connectHostOf(runnerId)) return Promise.reject(new Error("The runner is offline."));
  return new Promise((resolve, reject) => {
    const off = useStore.subscribe(() => {
      if (!up()) return;
      off();
      clearTimeout(t);
      resolve();
    });
    const t = setTimeout(() => {
      off();
      reject(new Error(`Couldn't connect to ${hostFor(runnerId)?.name ?? "the host"}.`));
    }, WAIT_MS);
  });
}
