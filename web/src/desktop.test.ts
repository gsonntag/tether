import { expect, test } from "bun:test";
import { bridgeError, desktopBridge, HOST_STATE_LABEL, hostConnection, hostDot, hostOfRunner, hostPathLabel, hostWait, splitSteps, viaOf, type HostStep, type HostView } from "./desktop";

test("no bridge in a browser (or a test): nothing desktop shows", () => {
  expect(desktopBridge()).toBeUndefined();
  (globalThis as any).tetherDesktop = { desktop: "yes" };
  expect(desktopBridge()).toBeUndefined();
  (globalThis as any).tetherDesktop = { desktop: true, platform: "darwin" };
  expect(desktopBridge()?.platform).toBe("darwin");
  delete (globalThis as any).tetherDesktop;
});

test("bridge errors read as their message", () => {
  expect(bridgeError(new Error("Error invoking remote method 'hosts:add': Error: devbox is already in the list."))).toBe("devbox is already in the list.");
  expect(bridgeError(new Error("plain"))).toBe("plain");
});

test("the checklist: passed, the current step, and the ones not reached", () => {
  const s = (id: string, status: HostStep["status"]): HostStep => ({ id, label: id, status });
  const { passed, current, later } = splitSteps([s("reach", "ok"), s("host_key", "action"), s("sign_in", "pending"), s("platform", "pending")]);
  expect(passed.map((x) => x.id)).toEqual(["reach"]);
  expect(current?.id).toBe("host_key");
  expect(later.map((x) => x.id)).toEqual(["sign_in", "platform"]);
  expect(splitSteps([s("reach", "ok")]).current).toBeUndefined();
  expect(hostDot("connected")).toBe("on");
  expect(hostDot("attention")).toBe("attention");
  expect(hostDot("setting_up")).toBe("busy");
  expect(hostDot("disconnected")).toBe("off");
  const h = { id: "h_1", runnerId: "runner-devbox" } as HostView;
  expect(hostOfRunner([h], "runner-devbox")).toBe(h);
  expect(hostOfRunner([h], "runner-local")).toBeUndefined();
});

test("a host not connected is gray and offers Connect; a connected (or connecting) one offers Disconnect; busy ones neither", () => {
  expect(hostDot("disconnected")).toBe("off");
  expect(HOST_STATE_LABEL.disconnected).toBe("Not connected");
  expect(hostConnection({ state: "disconnected", tunnel: "stopped", busy: null })).toBe("connect");
  expect(hostConnection({ state: "connected", tunnel: "up", busy: null })).toBe("disconnect");
  expect(hostConnection({ state: "reconnecting", tunnel: "down", busy: null })).toBe("disconnect");
  expect(hostConnection({ state: "connecting", tunnel: "connecting", busy: null })).toBe("disconnect");
  expect(hostConnection({ state: "setting_up", tunnel: "stopped", busy: "setup" })).toBeUndefined();
  expect(hostConnection({ state: "removing", tunnel: "stopped", busy: "remove" })).toBeUndefined();
});

test("a host whose runner isn't here yet: connecting, couldn't reach (why; Retry once it waits), attention, not connected", () => {
  const h = (over: Partial<HostView>): HostView =>
    ({ id: "h_1", alias: "devbox", name: "Dev box", runnerId: "runner-devbox", setupDone: true, state: "connecting", busy: null, tunnel: "connecting", detail: "", failure: null, steps: [], error: null, ...over }) as HostView;
  // Nothing in a browser (no host), once the runner is here, or for a host with no sessions yet.
  expect(hostWait(undefined, false)).toBeUndefined();
  expect(hostWait(h({ state: "connected", tunnel: "up" }), true)).toBeUndefined();
  expect(hostWait(h({ setupDone: false, state: "attention" }), false)).toBeUndefined();
  expect(hostWait(h({ runnerId: null }), false)).toBeUndefined();
  expect(hostWait(h({ state: "removing", busy: "remove" }), false)).toBeUndefined();

  expect(hostWait(h({}), false)).toEqual({ kind: "connecting", title: "Connecting to Dev box via SSH…", trying: true });
  // The tunnel is up (or the app sees the runner) but this page hasn't yet: its runner is on its way.
  expect(hostWait(h({ tunnel: "up" }), undefined)?.detail).toBe("Waiting for its runner.");
  expect(hostWait(h({ state: "connected", tunnel: "up" }), false)?.kind).toBe("connecting");
  expect(hostWait(h({ state: "setting_up", busy: "update" }), false)?.title).toBe("Setting up Dev box…");

  // Failed: waiting to try again offers Retry (trying false); while the next try runs, it still says why.
  const down = hostWait(h({ state: "reconnecting", tunnel: "down", detail: "The host could not be reached.", failure: "The host could not be reached." }), false);
  expect(down).toEqual({ kind: "failed", title: "Couldn't reach Dev box", detail: "The host could not be reached.", trying: false });
  expect(hostWait(h({ state: "connecting", tunnel: "connecting", failure: "The host could not be reached." }), false)).toMatchObject({ kind: "failed", trying: true });
  // An older app (no `failure`): a tunnel that's down still says why; "Trying again." is the page's to say.
  expect(hostWait(h({ state: "reconnecting", tunnel: "down", detail: "The host refused the connection's socket forward. Trying again.", failure: undefined }), false)?.detail).toBe("The host refused the connection's socket forward.");

  expect(hostWait(h({ state: "attention", tunnel: "stopped", error: "Another computer set it up." }), false)).toEqual({ kind: "attention", title: "Dev box needs attention", detail: "Another computer set it up.", trying: false });
  expect(hostWait(h({ state: "attention", tunnel: "stopped", steps: [{ id: "reach", label: "Reach", status: "failed", message: "ssh: no route" }] }), false)?.detail).toBe("ssh: no route");
  expect(hostWait(h({ state: "disconnected", tunnel: "stopped" }), false)).toEqual({ kind: "off", title: "Dev box isn't connected", trying: false });
});

test("a host reached through Foliation: no Connect or Disconnect; waiting says via Foliation; falling back says why it's on SSH", () => {
  const h = (over: Partial<HostView>): HostView =>
    ({ id: "h_1", alias: "devbox", name: "Dev box", runnerId: "runner-devbox", setupDone: true, state: "connecting", busy: null, tunnel: "stopped", detail: "", failure: null, steps: [], error: null, via: "foliation", fallback: false, link: "connected", ...over }) as HostView;
  expect(hostConnection(h({ state: "connected" }))).toBeUndefined();
  expect(hostConnection(h({ via: "ssh", state: "connected" }))).toBe("disconnect");
  // Waiting for the web app to list it (the SSH wording is for the fallback only).
  expect(hostWait(h({}), false)).toEqual({ kind: "connecting", title: "Connecting to Dev box via Foliation…", detail: "Waiting for the web app to list it. SSH takes over if it isn't there within 30 seconds.", trying: true });
  expect(hostWait(h({ link: "unreachable" }), false)?.detail).toBe("Waiting for Foliation. SSH takes over if it isn't there within 30 seconds.");
  expect(hostWait(h({ via: "foliation-only", link: "connecting" }), false)?.detail).toBe("Waiting for Foliation.");
  // Foliation only, gone a while: why, while it keeps waiting.
  expect(hostWait(h({ via: "foliation-only", failure: "The web app doesn't list runner-devbox now." }), false)).toEqual({ kind: "failed", title: "Couldn't reach Dev box through Foliation", detail: "The web app doesn't list runner-devbox now.", trying: true });
  // The fallback: SSH's wording, saying why.
  expect(hostWait(h({ fallback: true, tunnel: "connecting" }), false)).toEqual({ kind: "connecting", title: "Connecting to Dev box via SSH…", detail: "Foliation is down, so Tether uses SSH meanwhile.", trying: true });
  expect(hostWait(h({ fallback: true, tunnel: "down", state: "reconnecting", failure: "ssh: no route" }), false)).toMatchObject({ kind: "failed", detail: "Foliation is down, so Tether uses SSH meanwhile. ssh: no route", trying: false });
  // Through Foliation and on the web app: nothing to say.
  expect(hostWait(h({ state: "connected", path: "foliation" }), true)).toBeUndefined();
  expect(hostPathLabel({ path: "foliation" })).toBe("Through Foliation");
  expect(hostPathLabel({ path: "ssh", fallback: true })).toBe("Over SSH while Foliation is down");
  expect(hostPathLabel({ path: null })).toBeUndefined();
  expect(viaOf({})).toBe("ssh");
});
