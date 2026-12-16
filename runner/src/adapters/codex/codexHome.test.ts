// Tests never reach the person's own Codex home or daemon (testSetup.ts), and the runner won't start
// a daemon in a home whose `packages` is linked into ~/.codex (daemon.ts linkedIntoRealHome).

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_HOME, DAEMON_SOCKET } from "./rpc";
import { connect, linkedIntoRealHome, setConnector } from "./daemon";

const realHome = join(homedir(), ".codex");

test("tests run on a throwaway CODEX_HOME and daemon socket, never ~/.codex", () => {
  expect(process.env.CODEX_HOME).toBe(CODEX_HOME);
  expect(CODEX_HOME.startsWith(realHome)).toBe(false);
  expect(CODEX_HOME.startsWith(tmpdir())).toBe(true);
  expect(process.env.CODEX_DAEMON_SOCKET).toBe(DAEMON_SOCKET);
  expect(DAEMON_SOCKET.startsWith(CODEX_HOME)).toBe(true);
});

test("a test that connects without a scripted daemon fails; it never starts a real one", async () => {
  setConnector(undefined);
  const err: any = await connect("codex-home-test").catch((e) => e);
  expect(String(err?.message)).toContain("isn't running");
});

const dir = mkdtempSync(join(tmpdir(), "tether-codex-link-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const fakeReal = join(dir, "real", ".codex");
mkdirSync(join(fakeReal, "packages", "app-server-daemon", "releases"), { recursive: true });

test("a home whose packages links into the real ~/.codex is refused for a daemon start", () => {
  const h = join(dir, "linked");
  mkdirSync(h);
  symlinkSync(join(fakeReal, "packages"), join(h, "packages"));
  expect(linkedIntoRealHome(h, fakeReal)).toBe(join(h, "packages"));
});

test("so is one whose packages/app-server-daemon links there", () => {
  const h = join(dir, "deep");
  mkdirSync(join(h, "packages"), { recursive: true });
  symlinkSync(join(fakeReal, "packages", "app-server-daemon"), join(h, "packages", "app-server-daemon"));
  expect(linkedIntoRealHome(h, fakeReal)).toBe(join(h, "packages", "app-server-daemon"));
});

test("so is a link to the whole of ~/.codex under another name", () => {
  const alias = join(dir, "alias");
  symlinkSync(fakeReal, alias);
  expect(linkedIntoRealHome(alias, fakeReal)).toBe(alias);
});

test("a home of its own, or ~/.codex by its name or its real path, is fine", () => {
  const own = join(dir, "own");
  mkdirSync(join(own, "packages"), { recursive: true });
  expect(linkedIntoRealHome(own, fakeReal)).toBeUndefined();
  expect(linkedIntoRealHome(join(dir, "empty"), fakeReal)).toBeUndefined();
  expect(linkedIntoRealHome(fakeReal, fakeReal)).toBeUndefined();
  expect(linkedIntoRealHome(fakeReal + "/", fakeReal)).toBeUndefined();
  // ~/.codex itself a link to elsewhere: CODEX_HOME may name either end.
  const moved = join(dir, "moved");
  mkdirSync(join(moved, "packages"), { recursive: true });
  const linkedHome = join(dir, "home-link");
  symlinkSync(moved, linkedHome);
  expect(linkedIntoRealHome(linkedHome, linkedHome)).toBeUndefined();
  expect(linkedIntoRealHome(moved, linkedHome)).toBeUndefined();
});
