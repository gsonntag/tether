(globalThis as any).location ??= { protocol: "http:", host: "localhost", hash: "", search: "" };
(globalThis as any).document ??= { addEventListener() {}, removeEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {}, removeEventListener() {} };
(globalThis as any).localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };

import { afterAll, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { FoliationStatus, HostView } from "../desktop";

const calls: string[] = [];
const hostsApi = new Proxy({}, { get: (_t, k) => (...a: unknown[]) => (calls.push(`${String(k)} ${JSON.stringify(a)}`), Promise.resolve()) });
(globalThis as any).tetherDesktop = { desktop: true, platform: "darwin", hosts: hostsApi, foliation: {} };
afterAll(() => delete (globalThis as any).tetherDesktop);

const { YourComputers, ComputersSheet, computerRow } = await import("./FoliationComputers");
const { useHosts } = await import("../desktop");
const { useStore } = await import("../store");

const host = (over: Partial<HostView>): HostView =>
  ({ id: "h_0000000000000001", alias: "devbox", name: "Dev box", runnerId: "runner-devbox", use: "guest", setupDone: true, state: "connected", busy: null, tunnel: "up", detail: "", steps: [], error: null, via: "ssh", path: "ssh", onWebApp: true, webAppChecked: true, link: "connected", ...over }) as HostView;
const status: FoliationStatus = { state: "signedIn", keychain: "keychain", foliation: "console.foliation.dev", lastApp: null, app: { org: "acme", slug: "tether", url: null }, link: "connected" };

const hostsInitial = { ...useHosts.getInitialState() };
const storeInitial = { runners: useStore.getInitialState().runners, hiddenCloud: useStore.getInitialState().hiddenCloud };
afterAll(() => {
  Object.assign(useHosts.getInitialState(), hostsInitial);
  Object.assign(useStore.getInitialState(), storeInitial);
});
function world(hosts: HostView[], runners: object[] = [], hiddenCloud: string[] = []) {
  const h = { hosts, loaded: true };
  const r = { runners: runners as any, hiddenCloud };
  Object.assign(useHosts.getInitialState(), h);
  Object.assign(useStore.getInitialState(), r);
  useHosts.setState(h);
  useStore.setState(r);
}

test("each row: a guest the web app lists is ticked (nothing on the host); own-mode hosts and the rest unticked, with why", () => {
  expect(computerRow(host({}), "connected")).toEqual({ movable: true, ticked: true, note: "Its runner is on the web app already: nothing changes on devbox." });
  expect(computerRow(host({ use: "own" }), "connected")).toEqual({ movable: false, ticked: false, note: "Needs changes on devbox — coming next. It stays on SSH." });
  // Listed, but its runner over SSH doesn't vouch (another runner may have its id), or it isn't over SSH to ask.
  expect(computerRow(host({ webAppChecked: false }), "connected")).toMatchObject({ movable: false, ticked: false, note: expect.stringContaining("may be another runner") });
  expect(computerRow(host({ webAppChecked: false, path: null }), "connected")).toMatchObject({ movable: false, note: expect.stringContaining("Connect it over SSH first") });
  expect(computerRow(host({ onWebApp: false }), "connected")).toMatchObject({ movable: false, ticked: false, note: expect.stringContaining("doesn't list runner-devbox now") });
  expect(computerRow(host({ onWebApp: false }), "connecting")).toMatchObject({ movable: false, note: "Waiting for the web app…" });
  expect(computerRow(host({ setupDone: false }), "connected")).toMatchObject({ movable: false, ticked: false });
  expect(computerRow(host({ via: "foliation", path: "foliation" }), "connected")).toEqual({ movable: false, ticked: true, note: "Foliation (SSH if Foliation is down) · now through Foliation" });
});

test("Your computers: Move to Foliation for a guest on the web app; own-mode said so; the web app's other runners with Hide, hidden ones with Show", () => {
  world(
    [host({}), host({ id: "h_0000000000000002", alias: "own", name: "Own box", runnerId: "runner-own", use: "own" }), host({ id: "h_0000000000000003", alias: "moved", name: "Moved", runnerId: "runner-moved", via: "foliation", path: "foliation" })],
    [
      { id: "runner-build", name: "Build box", hostname: "b", version: "0", protocol: 2, harnesses: [], online: true, via: "cloud" },
      { id: "runner-moved", name: "Moved", hostname: "m", version: "0", protocol: 2, harnesses: [], online: true, via: "cloud" },
    ],
    ["runner-old"],
  );
  const html = renderToStaticMarkup(<YourComputers status={status} onReview={() => {}} />);
  expect(html).toContain("Your computers");
  expect(html.match(/Move to Foliation/g)?.length).toBe(1);
  expect(html).toContain("Needs changes on own — coming next.");
  expect(html).toContain("Change…");
  // The web app's runners that aren't hosts: Build box (Hide), and the hidden one (Show); never a host's.
  expect(html).toContain("Build box");
  expect(html).toContain(">Hide<");
  expect(html).toContain("runner-old");
  expect(html).toContain(">Show<");
  expect(html.split("Moved").length - 1).toBe(1);
  expect(html).toContain("Pick computers for Foliation…");
});

test("the checklist after signing in: This Mac (coming next here), each host ticked or not with why, and the web app's others", () => {
  world([host({}), host({ id: "h_0000000000000002", alias: "own", name: "Own box", runnerId: "runner-own", use: "own" })], [{ id: "runner-build", name: "Build box", hostname: "b", version: "0", protocol: 2, harnesses: [], online: true, via: "cloud" }]);
  const html = renderToStaticMarkup(<ComputersSheet status={status} onClose={() => {}} />);
  expect(html).toContain("Your computers on Foliation");
  expect(html).toContain("This Mac");
  expect(html).toContain("coming next");
  expect(html).toMatch(/<input type="checkbox" checked=""\/?>Dev box/);
  expect(html).toMatch(/<input type="checkbox" disabled=""\/?>Own box/);
  expect(html).toContain("Needs changes on own — coming next.");
  expect(html).toContain("Also on acme/tether: Build box.");
  expect(html).toContain("Use Foliation for the ticked");
  expect(calls).toEqual([]);
});
