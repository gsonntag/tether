import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { KnownRunner } from "../runners";

(globalThis as any).location ??= { protocol: "http:", host: "localhost" };
(globalThis as any).document ??= { addEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {}, PushManager: {}, Notification: { permission: "default" } };
(globalThis as any).navigator ??= { serviceWorker: { register: () => Promise.resolve(), ready: Promise.resolve() } };

const { DeviceNotifications } = await import("./DeviceNotifications");

const runner = (id: string, extra: Partial<KnownRunner> = {}): KnownRunner => ({
  id,
  name: id,
  hostname: `${id}.local`,
  version: "0.2.0",
  protocol: 1,
  harnesses: [],
  online: true,
  lastSeen: 1,
  ...extra,
});

test("offers no texts alongside notifications", () => {
  const html = renderToStaticMarkup(<DeviceNotifications runners={[runner("box-managed")]} pushKey="test-push-key" state="off" />);
  expect(html).toContain("Turn on");
  expect(html).not.toContain("Get texts");
});
