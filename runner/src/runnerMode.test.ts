import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runnerMode } from "./runnerMode";

const home = "/home/someone";
function desktop(over: Record<string, string | undefined> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tether-mode-"));
  return { dir, env: { TETHER_DESKTOP_RUNNER: "1", TETHER_CONFIG_DIR: join(dir, "config"), TETHER_DATA_DIR: join(dir, "data"), TETHER_TMUX_SOCKET: "tether-desktop", TMUX_TMPDIR: join(dir, "tmux"), TETHER_RUNNER_ID: "runner-desk", ...over } };
}
const error = (r: ReturnType<typeof runnerMode>) => ("error" in r ? r.error : "");

test("a desktop runner with its own folders, tmux socket and a private TMUX_TMPDIR starts (the folder is made 0700)", () => {
  const { env } = desktop();
  expect(runnerMode(env, home)).toEqual({ desktop: true, fake: false });
  expect(runnerMode({ ...env, TETHER_FAKE_HARNESS: "1" }, home)).toEqual({ desktop: true, fake: true });
  // TETHER_URL_FILE makes it a desktop runner too.
  const { TETHER_DESKTOP_RUNNER: _, ...rest } = env;
  expect(runnerMode({ ...rest, TETHER_URL_FILE: "/x/url.json" }, home)).toEqual({ desktop: true, fake: false });
  expect(error(runnerMode({ TETHER_URL_FILE: "/x/url.json" }, home))).toContain("TETHER_CONFIG_DIR");
});

test("a desktop runner refuses defaults and anything missing", () => {
  const cases: [Record<string, string | undefined>, string][] = [
    [{ TETHER_CONFIG_DIR: undefined }, "set TETHER_CONFIG_DIR"],
    [{ TETHER_DATA_DIR: undefined }, "set TETHER_DATA_DIR"],
    [{ TETHER_CONFIG_DIR: `${home}/.config/tether` }, "TETHER_CONFIG_DIR is the default"],
    [{ TETHER_DATA_DIR: `${home}/.config/tether/` }, "TETHER_DATA_DIR is the default"],
    [{ TETHER_TMUX_SOCKET: undefined }, "set TETHER_TMUX_SOCKET"],
    [{ TETHER_TMUX_SOCKET: "tether" }, 'the default "tether"'],
    [{ TMUX_TMPDIR: undefined }, "set TMUX_TMPDIR"],
    [{ TMUX_TMPDIR: "/tmp" }, "shared /tmp"],
    [{ TMUX_TMPDIR: "/tmp/" }, "shared /tmp"],
    [{ TETHER_RUNNER_ID: undefined }, "set TETHER_RUNNER_ID"],
  ];
  for (const [over, want] of cases) expect(error(runnerMode(desktop(over).env, home))).toContain(want);
});

test("TMUX_TMPDIR must be a real folder of this user's with mode 0700", () => {
  const open = desktop();
  mkdirSync(open.env.TMUX_TMPDIR!, { mode: 0o700 });
  chmodSync(open.env.TMUX_TMPDIR!, 0o755);
  expect(error(runnerMode(open.env, home))).toContain("mode 755");
  const link = desktop();
  const real = join(link.dir, "real");
  mkdirSync(real, { mode: 0o700 });
  symlinkSync(real, link.env.TMUX_TMPDIR!);
  expect(error(runnerMode(link.env, home))).toContain("isn't a folder (or is a link)");
  const other = desktop();
  expect(error(runnerMode(other.env, home, (process.getuid?.() ?? 0) + 1))).toContain("isn't owned by this user");
});

test("the fake harness only with TETHER_DEV=1 or as a desktop runner", () => {
  expect(error(runnerMode({ TETHER_FAKE_HARNESS: "1", TETHER_URL: "https://x", TETHER_TOKEN: "t" }, home))).toContain("TETHER_FAKE_HARNESS=1 is for tests");
  expect(runnerMode({ TETHER_FAKE_HARNESS: "1", TETHER_DEV: "1" }, home)).toEqual({ desktop: false, fake: true });
  expect(runnerMode({ TETHER_URL: "https://x", TETHER_TOKEN: "t" }, home)).toEqual({ desktop: false, fake: false });
});
