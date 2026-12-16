// The process start-time helper on both systems: Linux reads /proc (a fixture folder here), macOS
// asks ps (fixture output here), so the macOS branch is tested on Linux.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forceProcPlatform, processStart, survivorStart } from "./procStart";
import { killLeftover } from "./core/shellRuns";

afterEach(() => forceProcPlatform(undefined));

/** ps -o stat= -o lstart= -p <pid>, as macOS prints it, asked in UTC and the C locale. */
const macPs = (table: Record<number, string>) => (args: string[], env: Record<string, string>) => {
  expect(args.slice(0, 4)).toEqual(["-o", "stat=", "-o", "lstart="]);
  expect(env).toMatchObject({ TZ: "UTC", LC_ALL: "C" });
  const pid = Number(args[args.indexOf("-p") + 1]);
  return table[pid];
};

describe("macOS (ps)", () => {
  test("reads the start time; no such process is undefined; a zombie is gone only when asked", () => {
    forceProcPlatform({ platform: "other", ps: macPs({ 101: "Ss   Mon Dec 14 09:31:02 2026\n", 102: "Z    Sun Dec 13 23:59:59 2026\n", 103: "garbage" }) });
    expect(processStart(101)).toBe("Mon Dec 14 09:31:02 2026");
    expect(processStart(102)).toBe("Sun Dec 13 23:59:59 2026");
    expect(processStart(102, { zombieGone: true })).toBeUndefined();
    expect(processStart(103)).toBeUndefined();
    expect(processStart(104)).toBeUndefined();
    expect(processStart(0)).toBeUndefined();
  });

  test("the real ps answers for this process the same way whatever the runner's time zone (where ps exists)", () => {
    if (!Bun.which("ps")) return;
    forceProcPlatform({ platform: "other" });
    const tz = process.env.TZ;
    try {
      process.env.TZ = "America/Los_Angeles";
      const a = processStart(process.pid);
      expect(a).toBeTruthy();
      process.env.TZ = "Asia/Tokyo";
      expect(processStart(process.pid)).toBe(a!);
      // And it is UTC: what ps prints with TZ=UTC asked directly.
      const direct = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(process.pid)], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" } }).stdout.toString().trim().replace(/\s+/g, " ");
      expect(a).toBe(direct);
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });

  test("killLeftover never kills a group whose leader's start time can't be told", async () => {
    const leader = Bun.spawn(["sleep", "30"], { detached: true });
    try {
      // ps can't say (undefined) while the leader lives: left alone.
      forceProcPlatform({ platform: "other", ps: () => undefined });
      killLeftover(leader.pid, "Mon Dec 14 09:31:02 2026");
      // ps says another start time: a stranger, left alone.
      forceProcPlatform({ platform: "other", ps: macPs({ [leader.pid]: "S    Tue Dec 15 10:00:00 2026" }) });
      killLeftover(leader.pid, "Mon Dec 14 09:31:02 2026");
      // No start time written down: left alone.
      forceProcPlatform({ platform: "other", ps: macPs({ [leader.pid]: "S    Mon Dec 14 09:31:02 2026" }) });
      killLeftover(leader.pid, undefined);
      await Bun.sleep(100);
      expect(leader.exitCode).toBeNull();
      // The same start time: it is the command's group, ended.
      killLeftover(leader.pid, "Mon Dec 14 09:31:02 2026");
      await leader.exited;
      expect(leader.signalCode).toBe("SIGKILL");
    } finally {
      leader.kill();
    }
  });
});

describe("Linux (/proc)", () => {
  test("field 22 of stat, after a command name with spaces and parens; zombies", () => {
    const proc = mkdtempSync(join(tmpdir(), "tether-proc-"));
    const stat = (pid: number, state: string, start: string) => {
      mkdirSync(join(proc, String(pid)));
      const after = [state, ...Array.from({ length: 18 }, (_, i) => String(i)), start, "0", "0"].join(" ");
      writeFileSync(join(proc, String(pid), "stat"), `${pid} (a (weird) name) ${after}\n`);
    };
    stat(201, "S", "123456");
    stat(202, "Z", "999");
    forceProcPlatform({ platform: "linux", proc });
    expect(processStart(201)).toBe("123456");
    expect(processStart(202)).toBe("999");
    expect(processStart(202, { zombieGone: true })).toBeUndefined();
    expect(processStart(203)).toBeUndefined();
  });

  test("this process, for real", () => {
    if (process.platform !== "linux") return;
    expect(processStart(process.pid)).toMatch(/^\d+$/);
  });
});

test("a process that must outlive the runner: a systemd scope under systemd, else detached", () => {
  expect(survivorStart({ INVOCATION_ID: "x" }, true)).toBe("systemd");
  expect(survivorStart({ INVOCATION_ID: "x" }, false)).toBe("detached");
  expect(survivorStart({}, true)).toBe("detached");
});
