// The desktop app's runners from the web app (cloud bridge, `via: "cloud"`) in the window's store:
// hidden on this Mac, gone on sign-out, never remembered across reloads.
(globalThis as any).location ??= { protocol: "http:", host: "localhost", hash: "", search: "" };
(globalThis as any).document ??= { addEventListener() {}, removeEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {}, removeEventListener() {} };
const saved = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v), removeItem: (k: string) => void saved.delete(k) };

import { expect, test } from "bun:test";
import { emptySummary } from "../../shared/summary";

const { useStore, setHiddenCloud, cloudLink, rememberListed } = await import("./store");
const { saveKnown, loadKnown } = await import("./runners");

const r = (id: string, over: object = {}) => ({ id, name: id, hostname: id, version: "0", protocol: 2, harnesses: [], online: true, lastSeen: 1, ...over }) as any;

test("hiding a web app runner here: it and its sessions go now; shown again, it is back only when the server lists it", () => {
  useStore.setState({ runners: [r("runner-local"), r("runner-build", { via: "cloud" }), r("runner-dev")], summaries: { "runner-build": emptySummary(), "runner-dev": emptySummary() }, hiddenCloud: [] });
  setHiddenCloud(["runner-build", "runner-dev"]);
  // Only the web app's runner goes (one connected here never is hidden).
  expect(useStore.getState().runners.map((x) => x.id)).toEqual(["runner-local", "runner-dev"]);
  expect(Object.keys(useStore.getState().summaries)).toEqual(["runner-dev"]);
  expect(useStore.getState().hiddenCloud).toEqual(["runner-build", "runner-dev"]);
  setHiddenCloud([]);
  expect(useStore.getState().hiddenCloud).toEqual([]);
});

test("signed out (the link goes off): the web app's runners that went offline are dropped, not kept offline", () => {
  useStore.setState({ runners: [r("runner-local"), r("runner-build", { via: "cloud", online: false }), r("runner-old", { online: false })], summaries: { "runner-build": emptySummary() } });
  cloudLink("unreachable", "x");
  expect(useStore.getState().runners).toHaveLength(3);
  expect(useStore.getState().cloudNotice).toBe("x");
  cloudLink("off");
  expect(useStore.getState().runners.map((x) => x.id)).toEqual(["runner-local", "runner-old"]);
  expect(useStore.getState().summaries["runner-build"]).toBeUndefined();
  expect(useStore.getState().cloudNotice).toBeUndefined();
});

test("a hidden web app runner shown again comes back from the server's list, but not from before a sign-out", () => {
  const listed = [r("runner-local"), r("runner-build", { via: "cloud" })];
  rememberListed(listed);
  useStore.setState({ runners: [r("runner-local")], summaries: {}, hiddenCloud: ["runner-build"] });
  setHiddenCloud([]);
  expect(useStore.getState().runners.map((x) => x.id).sort()).toEqual(["runner-build", "runner-local"]);
  rememberListed(listed);
  useStore.setState({ runners: [r("runner-local")], summaries: {}, hiddenCloud: ["runner-build"] });
  cloudLink("off");
  setHiddenCloud([]);
  expect(useStore.getState().runners.map((x) => x.id)).toEqual(["runner-local"]);
});

test("the web app's runners aren't remembered across reloads in the desktop app", () => {
  saveKnown([r("runner-local"), r("runner-build", { via: "cloud" })], "me@x");
  expect(loadKnown("me@x").map((x) => x.id)).toEqual(["runner-local"]);
});
