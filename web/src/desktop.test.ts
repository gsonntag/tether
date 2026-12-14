import { expect, test } from "bun:test";
import { bridgeError, desktopBridge, hostDot, hostOfRunner, splitSteps, type HostStep, type HostView } from "./desktop";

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
