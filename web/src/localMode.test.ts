import { expect, test } from "bun:test";
import { fetchLocal, localFrom, localOwnerName, signedOutCopy } from "./localMode";
import { isPageVisible, visibleSettingsPages, defaultSettingsPage, resolveSettingsPage, SETTINGS_PAGES } from "./settings";
import { formatRoute, parseRoute } from "./route";
import { pausedRunners } from "./runners";

test("local comes only from /api/me's local: true", async () => {
  expect(localFrom({ local: true })).toBe(true);
  expect(localFrom({ local: "true" })).toBe(false);
  expect(localFrom({ name: "x", allowed: true, dev: false })).toBe(false);
  expect(localFrom(null)).toBe(false);
  const res = (status: number, body: unknown, type = "application/json") => (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": type } })) as unknown as typeof fetch;
  expect(await fetchLocal(res(200, { local: true }))).toBe(true);
  expect(await fetchLocal(res(200, { allowed: true }))).toBe(false);
  // Signed out, Foliation's sign-in page, or offline: unknown, never local.
  expect(await fetchLocal(res(401, { error: "x" }))).toBeUndefined();
  expect(await fetchLocal(res(200, "<html>", "text/html"))).toBeUndefined();
  expect(await fetchLocal((async () => Promise.reject(new Error("offline"))) as unknown as typeof fetch)).toBeUndefined();
});

test("the local owner's name, and the 401 wording: the cloud's is unchanged", () => {
  expect(localOwnerName("gavin")).toBe("gavin");
  expect(localOwnerName("")).toBe("You");
  expect(localOwnerName("unknown")).toBe("You");
  expect(localOwnerName(undefined)).toBe("You");
  expect(signedOutCopy(false)).toEqual({ title: "Sign in to use Tether", description: "Your Foliation session has ended. Reload to sign in again." });
  const local = signedOutCopy(true);
  expect(local.title).not.toContain("Sign in");
  expect(local.description).not.toContain("Foliation");
  expect(local.description).toContain("quit Tether and open it again");
});

test("settings: local mode hides Notifications (Web Push); the cloud's pages are unchanged", () => {
  const owned = [{ access: undefined }];
  expect(visibleSettingsPages(owned, "owner")).toEqual(visibleSettingsPages(owned, "owner", false));
  expect(visibleSettingsPages(owned, "owner")).toContain("notifications");
  expect(isPageVisible(owned, "notifications", "owner", true)).toBe(false);
  expect(visibleSettingsPages(owned, "owner", true)).toEqual(SETTINGS_PAGES.filter((p) => p !== "notifications"));
  expect(resolveSettingsPage("notifications", owned, "owner", true)).toBe("credentials");
  expect(resolveSettingsPage("notifications", owned, "owner")).toBe("notifications");
  // No runner at all: the cloud lands on Notifications as before; local mode on Display.
  expect(defaultSettingsPage([], "viewer")).toBe("notifications");
  expect(defaultSettingsPage([], "viewer", true)).toBe("display");
});

test("the host page's route (the desktop app), and nothing else moves", () => {
  expect(parseRoute("#/host/h_0123456789abcdef")).toEqual({ page: "host", hostId: "h_0123456789abcdef" });
  expect(formatRoute({ page: "host", hostId: "h_0123456789abcdef" })).toBe("#/host/h_0123456789abcdef");
  expect(parseRoute("#/host/../x")).toEqual({ page: "home" });
  expect(parseRoute("#/host/")).toEqual({ page: "home" });
  expect(parseRoute("#/s/r1/s1")).toEqual({ page: "session", runnerId: "r1", sessionId: "s1" });
  expect(parseRoute("#/settings/notifications")).toEqual({ page: "notifications" });
});

test("paused runners: online, paused by Stop, and the person's own", () => {
  const r = (x: object) => ({ id: "a", online: true, ...x });
  expect(pausedRunners([r({ paused: "stopped" })]).length).toBe(1);
  expect(pausedRunners([r({}), r({ paused: "stopped", online: false }), r({ paused: "stopped", access: "drive" })]).length).toBe(0);
});
