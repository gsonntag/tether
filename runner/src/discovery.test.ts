import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoveryDir, removeDiscovery, serviceName, upstreamsDirFrom, upstreamsMaxFrom, writeDiscovery, type Discovery } from "./discovery";

const d = (over: Partial<Discovery> = {}): Discovery => ({ runnerId: "instance-1", name: "dev", pid: process.pid, version: "0.1.0", protocol: 2, configDir: "/c", upstreamsDir: "/c/upstreams.d", multiHome: 1, desktop: false, ...over });

test("the discovery file: written mode 600 in a 700 folder, removed only by the runner that wrote it", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "tether-disc-")), "runners");
  const path = writeDiscovery(d(), dir);
  expect(path).toBe(join(dir, "instance-1.json"));
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(d());
  // Another process wrote it since: left alone.
  writeFileSync(path, JSON.stringify(d({ pid: 1 })));
  removeDiscovery(path);
  expect(existsSync(path)).toBe(true);
  writeDiscovery(d(), dir);
  removeDiscovery(path);
  expect(existsSync(path)).toBe(false);
  // An odd id never makes a path.
  expect(writeDiscovery(d({ runnerId: "../x/y" }), dir)).toBe(join(dir, "__x_y.json"));
});

test("where it goes, which service runs it, and TETHER_UPSTREAMS_DIR / _MAX", () => {
  expect(discoveryDir({}, "/home/me")).toBe("/home/me/.local/state/tether/runners");
  expect(discoveryDir({ TETHER_DISCOVERY_DIR: "/t/d" }, "/home/me")).toBe("/t/d");
  expect(serviceName({ INVOCATION_ID: "x" }, () => "0::/user.slice/user-1000.slice/user@1000.service/app.slice/tether-runner.service\n")).toBe("tether-runner");
  expect(serviceName({}, () => "0::/x/tether-runner.service")).toBeUndefined();
  expect(serviceName({ XPC_SERVICE_NAME: "dev.tether.runner" })).toBe("dev.tether.runner");
  expect(serviceName({ XPC_SERVICE_NAME: "0" })).toBeUndefined();
  expect(upstreamsDirFrom({}, "/c")).toEqual({});
  expect(upstreamsDirFrom({ TETHER_UPSTREAMS_DIR: "0" }, "/c")).toEqual({});
  expect(upstreamsDirFrom({ TETHER_UPSTREAMS_DIR: "1" }, "/c")).toEqual({ dir: "/c/upstreams.d" });
  expect(upstreamsDirFrom({ TETHER_UPSTREAMS_DIR: "/x/up/" }, "/c")).toEqual({ dir: "/x/up" });
  expect(upstreamsDirFrom({ TETHER_UPSTREAMS_DIR: "~/up" }, "/c", "/home/me")).toEqual({ dir: "/home/me/up" });
  expect(upstreamsDirFrom({ TETHER_UPSTREAMS_DIR: "up" }, "/c")).toMatchObject({ error: expect.stringContaining("absolute path") });
  // Never the home folder itself (it would be made 700 and read for tokens), nor /.
  for (const v of ["~", "~/", "/home/me", "/home/me/", "/home/me/x/..", "/"]) expect(upstreamsDirFrom({ TETHER_UPSTREAMS_DIR: v }, "/c", "/home/me")).toMatchObject({ error: expect.stringContaining("can't be") });
  expect(upstreamsMaxFrom({})).toBeUndefined();
  expect(upstreamsMaxFrom({ TETHER_UPSTREAMS_MAX: "3" })).toBe(3);
  expect(upstreamsMaxFrom({ TETHER_UPSTREAMS_MAX: "-1" })).toBeUndefined();
  expect(upstreamsMaxFrom({ TETHER_UPSTREAMS_MAX: "x" })).toBeUndefined();
});

test("the discovery folder is closed to 700 when it's ours; a stale temp file (even a link) never redirects the write", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "tether-disc-")), "runners");
  mkdirSync(dir, { mode: 0o755 });
  chmodSync(dir, 0o755);
  const victim = join(dir, "..", "victim");
  writeFileSync(victim, "keep me");
  symlinkSync(victim, join(dir, `instance-1.json.${process.pid}.tmp`));
  const path = writeDiscovery(d(), dir);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readFileSync(victim, "utf8")).toBe("keep me");
  expect(existsSync(join(dir, `instance-1.json.${process.pid}.tmp`))).toBe(false);
  // A link in place of the folder: refused.
  const other = join(dir, "..", "linked");
  symlinkSync(dir, other);
  expect(() => writeDiscovery(d(), other)).toThrow("link");
});
