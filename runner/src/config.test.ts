import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { displayName, isGeneratedHostname, loadConfig, nameTyped, niceName, saveConfig } from "./config";

const dir = () => mkdtempSync(join(tmpdir(), "tether-config-"));

test("a typed name: runner.json's, unless it is the name the app gave it (TETHER_DEFAULT_NAME)", () => {
  expect(nameTyped({ runnerId: "r", name: "Studio" })).toBe(true);
  expect(nameTyped({ runnerId: "r", name: "  " })).toBe(false);
  expect(nameTyped({ runnerId: "r" })).toBe(false);
  // The desktop app writes "Local" itself: not typed, so the web app shows the Mac's own name.
  expect(nameTyped({ runnerId: "runner-local", name: "Local" }, "Local")).toBe(false);
  expect(nameTyped({ runnerId: "runner-local", name: " Local " }, "Local")).toBe(false);
  expect(nameTyped({ runnerId: "runner-local", name: "Studio" }, "Local")).toBe(true);
  expect(nameTyped({ runnerId: "runner-local", name: "local" }, "Local")).toBe(true);
  expect(nameTyped({ runnerId: "runner-local", name: "Local" }, "")).toBe(true);
});

test("first start generates a unique id and keeps it", () => {
  const file = join(dir(), "runner.json");
  const first = loadConfig(file);
  expect(first.runnerId).toMatch(/^[0-9a-f-]{36}$/);
  expect(loadConfig(file).runnerId).toBe(first.runnerId);
  expect(JSON.parse(readFileSync(file, "utf8")).runnerId).toBe(first.runnerId);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(loadConfig(join(dir(), "runner.json")).runnerId).not.toBe(first.runnerId);
});

test("a blank id is replaced; other fields are kept", () => {
  const file = join(dir(), "runner.json");
  writeFileSync(file, '{"runnerId":"  ","name":"Laptop"}');
  const cfg = loadConfig(file);
  expect(cfg.runnerId).toMatch(/^[0-9a-f-]{36}$/);
  expect(cfg.name).toBe("Laptop");
});

test("an existing id is used as is; the name defaults to the hostname", () => {
  const file = join(dir(), "sub", "runner.json");
  saveConfig({ runnerId: "tether-dev" }, file);
  const cfg = loadConfig(file);
  expect(cfg.runnerId).toBe("tether-dev");
  expect(displayName(cfg, "gavins-mbp")).toBe("gavins-mbp");
  expect(displayName({ runnerId: "x", name: "Laptop" })).toBe("Laptop");
});

test("a corrupt file is an error, not a silent reset", () => {
  const file = join(dir(), "runner.json");
  writeFileSync(file, "{");
  expect(() => loadConfig(file)).toThrow(/Can't read/);
});

test("cloud-made hostnames get a stable friendly name instead", () => {
  for (const h of ["instance-20260403-0633", "instance-1", "ip-172-31-5-9", "ip-172-31-5-9.ec2.internal", "a1b2c3d4e5f6", "localhost", "vm-1234"])
    expect(isGeneratedHostname(h)).toBe(true);
  for (const h of ["gavins-mbp", "devbox", "Gavins-MacBook-Pro.local", "studio"]) expect(isGeneratedHostname(h)).toBe(false);
  const name = displayName({ runnerId: "abc" }, "instance-20260403-0633");
  expect(name).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
  expect(name).toBe(niceName("abc"));
  expect(displayName({ runnerId: "abc", name: "Laptop" }, "instance-1")).toBe("Laptop");
});

test("TETHER_RUNNER_ID fixes the id (a desktop runner's matches its token's name) and is written to runner.json", () => {
  const file = join(dir(), "runner.json");
  writeFileSync(file, '{"runnerId":"old-uuid","name":"Mac"}');
  const cfg = loadConfig(file, "runner-mac");
  expect(cfg).toMatchObject({ runnerId: "runner-mac", name: "Mac" });
  expect(JSON.parse(readFileSync(file, "utf8")).runnerId).toBe("runner-mac");
  expect(loadConfig(join(dir(), "runner.json"), "runner-mac:host1").runnerId).toBe("runner-mac:host1");
  // Without it the file's id stands.
  expect(loadConfig(file, "").runnerId).toBe("runner-mac");
  for (const bad of ["has space", "x".repeat(129), "a/b"]) expect(() => loadConfig(file, bad)).toThrow("TETHER_RUNNER_ID");
});
