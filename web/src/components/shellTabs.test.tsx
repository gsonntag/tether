// The side panel's shell tabs with this Mac's shells beside an SSH host's (SPEC §3a, §8).

import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ShellInfo } from "../../../shared/protocol";

(globalThis as any).location ??= { protocol: "http:", host: "localhost" };
(globalThis as any).document ??= { addEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {} };
(globalThis as any).localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
(globalThis as any).requestAnimationFrame ??= () => 0;

// bun's module mocks last for the whole run, so each one passes through to the real module outside
// these tests (`ours`): other files see their usual connection, terminal view and store.
let ours = false;
const realConn = await import("../connection");
const realTerm = await import("./TermView");
const realStore = await import("../store");

// No relay here: the ops a test makes are recorded.
const calls: { runnerId: string; op: string; args: unknown }[] = [];
mock.module("../connection", () => ({
  ...realConn,
  rpc: (runnerId: string, op: string, args: unknown, ms?: number) => {
    if (!ours) return (realConn.rpc as (...a: unknown[]) => unknown)(runnerId, op, args, ms);
    calls.push({ runnerId, op, args });
    return new Promise(() => {});
  },
}));
// The terminal a tab attaches: which runner, which shell.
const attached: { runnerId: string; target: unknown }[] = [];
mock.module("./TermView", () => ({
  ...realTerm,
  TermView: (p: { runnerId: string; target: unknown }) => {
    if (!ours) return createElement(realTerm.TermView as never, p);
    attached.push({ runnerId: p.runnerId, target: p.target });
    return null;
  },
}));
// The store, as a test sets it (the server renderer reads only a zustand store's initial state).
const storeState: { local: boolean; runners: unknown[] } = { local: false, runners: [] };
const realUseStore = realStore.useStore as unknown as (sel: (s: unknown) => unknown) => unknown;
mock.module("../store", () => ({
  ...realStore,
  useStore: Object.assign((sel: (s: unknown) => unknown) => (ours ? sel(storeState) : realUseStore(sel)), realStore.useStore),
}));
beforeEach(() => void (ours = true));
afterEach(() => void (ours = false));

const { LOCAL_RUNNER_ID } = await import("../localMode");
const { afterShellGone, localShellsHere, localTab, nextShellTab, panelShell, shellTabs } = await import("./shellTabs");
const { PanelStrip } = await import("./PanelStrip");
const { TerminalPanel } = await import("./TerminalPanel");
const { useShells } = await import("./useShells");

const sh = (id: string, n: number, command = "zsh"): ShellInfo => ({ id, projectPath: "/p", n, command });
const host = [sh("sh-p-1", 1), sh("sh-p-2", 2, "npm")];
const mac = [sh("sh-home-1", 1)];

test("this Mac's shells: only in the Mac app, only on an SSH host's runner", () => {
  const localRunner = { name: "Local", online: true, userHome: "/Users/me" };
  expect(localShellsHere(true, "runner-devbox", localRunner)).toEqual({ runnerId: LOCAL_RUNNER_ID, name: "Local", home: "/Users/me" });
  // a session on the Local runner itself: its shells are this Mac's already
  expect(localShellsHere(true, LOCAL_RUNNER_ID, localRunner)).toBeUndefined();
  // the web app
  expect(localShellsHere(false, "runner-devbox", localRunner)).toBeUndefined();
  // no Local runner, or one that hasn't said where its home is
  expect(localShellsHere(true, "runner-devbox", undefined)).toBeUndefined();
  expect(localShellsHere(true, "runner-devbox", { name: "Local" })).toBeUndefined();
  expect(localShellsHere(true, "runner-devbox", { name: " ", userHome: "/Users/me" })?.name).toBe("Local");
});

const base = {
  hostName: "devbox",
  pick: () => {},
  openShell: () => {},
  newShell: () => {},
  closeShell: () => {},
};

test("without this Mac's shells: the strip as it was (Shell n, a plain +)", () => {
  const tabs = shellTabs({ ...base, panel: { tab: "sh-p-1" }, shells: host });
  expect(tabs.map((t) => t.label)).toEqual(["Shell 1", "Shell 2", "New shell"]);
  expect(tabs[0]!.selected).toBe(true);
  expect(tabs.at(-1)!.menu).toBeUndefined();
  expect(tabs.at(-1)!.title).toBe("New shell in this folder");
  // a tab's tooltip says the folder it runs in (a draft's folder can change after it opened), and what runs
  expect(tabs.slice(0, 2).map((t) => t.title)).toEqual(["In /p: zsh", "In /p: npm"]);
  expect(shellTabs({ ...base, panel: null, shells: [{ id: "x", projectPath: "/q", n: 1 }] })[0]!.title).toBe("In /q");
  // none yet: "Shell"
  expect(shellTabs({ ...base, panel: null, shells: [] }).map((t) => t.label)).toEqual(["Shell", "New shell"]);
});

test("on a host in the Mac app: host tabs, then this Mac's (labelled), and + is a menu of the two", () => {
  const picked: string[] = [];
  const made: string[] = [];
  const closed: string[] = [];
  const tabs = shellTabs({
    ...base,
    panel: { tab: localTab("sh-home-1") },
    shells: host,
    local: { name: "Local", shells: mac },
    pick: (t) => picked.push(t),
    newShell: (w) => made.push(w),
    closeShell: (w, id) => closed.push(`${w}:${id}`),
  });
  expect(tabs.map((t) => t.label)).toEqual(["Shell 1", "Shell 2", "Local · Shell 1", "New shell"]);
  const localOne = tabs[2]!;
  expect(localOne.selected).toBe(true);
  expect(tabs[0]!.selected).toBe(false);
  expect(localOne.className).toContain("t-term-local");
  expect(localOne.title).toBe("On this computer (Local), in /p: zsh");
  expect(localOne.icon).toBeDefined();
  expect(localOne.closeLabel).toBe("Close Local shell 1");
  localOne.onPick();
  expect(picked).toEqual(["local:sh-home-1"]);
  // × on this Mac's tab closes it there; on the host's, there
  localOne.onClose!();
  tabs[1]!.onClose!();
  expect(closed).toEqual(["local:sh-home-1", "host:sh-p-2"]);
  const add = tabs.at(-1)!;
  expect(add.menu!.map((m) => m.label)).toEqual(["New shell on devbox", "New shell on Local"]);
  add.menu![0]!.onPick();
  add.menu![1]!.onPick();
  expect(made).toEqual(["host", "local"]);
});

test("only this Mac's shells: no stray \"Shell\" tab unless ❯_ waits for the host's", () => {
  expect(shellTabs({ ...base, panel: { tab: localTab("sh-home-1") }, shells: [], local: { name: "Local", shells: mac } }).map((t) => t.label)).toEqual(["Local · Shell 1", "New shell"]);
  expect(shellTabs({ ...base, panel: { tab: "shell" }, shells: [], local: { name: "Local", shells: mac } }).map((t) => t.label)).toEqual(["Shell", "Local · Shell 1", "New shell"]);
});

test("a tab of this Mac's attaches through the Local runner", () => {
  const local = { runnerId: LOCAL_RUNNER_ID, name: "Local", shells: mac };
  expect(panelShell(localTab("sh-home-1"), "runner-devbox", host, local)).toEqual({ shell: mac[0], runnerId: LOCAL_RUNNER_ID, title: "Local · Shell 1", local: true });
  expect(panelShell("sh-p-2", "runner-devbox", host, local)).toEqual({ shell: host[1], runnerId: "runner-devbox", title: "Shell 2", local: false });
  // the same id on both computers: the tab says which
  const same = [sh("sh-x-1", 1)];
  expect(panelShell(localTab("sh-x-1"), "runner-devbox", same, { ...local, shells: same }).runnerId).toBe(LOCAL_RUNNER_ID);
  expect(panelShell("sh-x-1", "runner-devbox", same, { ...local, shells: same }).runnerId).toBe("runner-devbox");
});

test("closing a shell: the host's first comes forward, then this Mac's; the last closes the panel", () => {
  const front = { tab: localTab("sh-home-1") };
  expect(afterShellGone(front, localTab("sh-home-1"), nextShellTab(host, []))).toEqual({ tab: "sh-p-1" });
  expect(afterShellGone({ tab: "sh-p-1" }, "sh-p-1", nextShellTab([], mac))).toEqual({ tab: "local:sh-home-1" });
  expect(afterShellGone(front, localTab("sh-home-1"), nextShellTab([], []))).toBeNull();
  // another tab in front: it stays
  expect(afterShellGone({ tab: "sh-p-2" }, localTab("sh-home-1"), "sh-p-1")).toEqual({ tab: "sh-p-2" });
});

test("the strip draws this Mac's tabs and + as a menu button", () => {
  const withMac = renderToStaticMarkup(<PanelStrip tabs={{ items: shellTabs({ ...base, panel: { tab: localTab("sh-home-1") }, shells: host, local: { name: "Local", shells: mac } }) }} onClose={() => {}} closeLabel="Close terminal panel" />);
  expect(withMac).toContain("Local · Shell 1");
  expect(withMac).toContain("t-term-local");
  expect(withMac).toContain('aria-label="Close Local shell 1"');
  expect(withMac).toMatch(/aria-label="New shell"[^>]*aria-haspopup="menu"|aria-haspopup="menu"[^>]*aria-label="New shell"/);
  const plain = renderToStaticMarkup(<PanelStrip tabs={{ items: shellTabs({ ...base, panel: { tab: "sh-p-1" }, shells: host }) }} onClose={() => {}} closeLabel="Close terminal panel" />);
  expect(plain).not.toContain("aria-haspopup");
  expect(plain).not.toContain("Local");
});

const panelProps = (tab: string) => ({
  variant: "shells" as const,
  runnerId: "runner-devbox",
  projectPath: "/p",
  panel: { tab },
  setPanel: () => {},
  cover: false,
  shells: host,
  shellsLoaded: true,
  newShell: () => {},
  shellGone: () => {},
  onClose: () => {},
  local: { runnerId: LOCAL_RUNNER_ID, name: "Local", home: "/Users/me", shells: mac, shellGone: () => {} },
});

test("the panel attaches this Mac's tab through the Local runner, the host's through the host's", () => {
  attached.length = 0;
  renderToStaticMarkup(<TerminalPanel {...panelProps(localTab("sh-home-1"))} />);
  expect(attached).toEqual([{ runnerId: LOCAL_RUNNER_ID, target: { shellId: "sh-home-1" } }]);
  attached.length = 0;
  renderToStaticMarkup(<TerminalPanel {...panelProps("sh-p-2")} />);
  expect(attached).toEqual([{ runnerId: "runner-devbox", target: { shellId: "sh-p-2" } }]);
});

/** useShells, rendered once with the store as given: its tabs. */
function tabsOf(local: boolean, runnerId: string, panel: { tab: string } | null = null) {
  Object.assign(storeState, {
    local,
    runners: [
      { id: LOCAL_RUNNER_ID, name: "Local", hostname: "mac", version: "1", protocol: 1, harnesses: [], online: true, lastSeen: 1, userHome: "/Users/me" },
      { id: "runner-devbox", name: "devbox", hostname: "devbox", version: "1", protocol: 1, harnesses: [], online: true, lastSeen: 1, userHome: "/home/me" },
    ],
  });
  let out: ReturnType<typeof useShells> | undefined;
  const Probe = () => {
    out = useShells({ runnerId, projectPath: "/p", enabled: true, panel, setPanel: () => {} });
    return null;
  };
  renderToStaticMarkup(<Probe />);
  return out!;
}

test("useShells offers this Mac's shells only for a host's session in the Mac app", () => {
  const onHost = tabsOf(true, "runner-devbox");
  expect(onHost.local).toMatchObject({ runnerId: LOCAL_RUNNER_ID, name: "Local", home: "/Users/me" });
  expect(onHost.tabs.at(-1)!.menu!.map((m) => m.label)).toEqual(["New shell on devbox", "New shell on Local"]);
  // a new shell on this Mac: in its home folder, through the Local runner
  calls.length = 0;
  onHost.tabs.at(-1)!.menu![1]!.onPick();
  expect(calls).toEqual([{ runnerId: LOCAL_RUNNER_ID, op: "newShell", args: { projectPath: "/Users/me" } }]);
  calls.length = 0;
  onHost.tabs.at(-1)!.menu![0]!.onPick();
  expect(calls).toEqual([{ runnerId: "runner-devbox", op: "newShell", args: { projectPath: "/p" } }]);

  const onLocal = tabsOf(true, LOCAL_RUNNER_ID);
  expect(onLocal.local).toBeUndefined();
  expect(onLocal.tabs.at(-1)!.menu).toBeUndefined();

  const web = tabsOf(false, "runner-devbox");
  expect(web.local).toBeUndefined();
  expect(web.tabs.map((t) => t.label)).toEqual(["Shell", "New shell"]);
  expect(web.tabs.at(-1)!.menu).toBeUndefined();
});
