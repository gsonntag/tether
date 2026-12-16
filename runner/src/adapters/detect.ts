// Which harnesses this machine has, and their versions (`<bin> --version`). The adapters
// themselves arrive in P1 (Claude) and P4 (Codex).

import type { HarnessInfo } from "../../../shared/protocol";
import type { HarnessId } from "../../../shared/transcript";
import { parseVersion } from "../../../shared/harnessUpdates";
import { realpathSync, statSync } from "node:fs";
import { childEnv } from "../childEnv";

export { parseVersion };

export const HARNESS_BINS: Record<HarnessId, string> = {
  claude: process.env.CLAUDE_BIN || "claude",
  codex: process.env.CODEX_BIN || "codex",
  antigravity: process.env.AGY_BIN || "agy",
  opencode: process.env.OPENCODE_BIN || "opencode",
};

const TIMED_OUT = Symbol("timed out");

async function versionOf(bin: string, timeoutMs: number): Promise<string | null | typeof TIMED_OUT> {
  let proc: Bun.Subprocess<"ignore", "pipe", "ignore">;
  try {
    proc = Bun.spawn([bin, "--version"], { env: childEnv(), stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  } catch {
    return null; // not installed
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Not waiting on stdout after a timeout: a wrapper script's children can hold the pipe open.
  const timedOut = new Promise<typeof TIMED_OUT>((ok) => (timer = setTimeout(() => (proc.kill(), ok(TIMED_OUT)), timeoutMs)));
  const answered = Promise.all([new Response(proc.stdout).text(), proc.exited]).then(([out, code]) => (code === 0 ? parseVersion(out) : null));
  const version = await Promise.race([answered, timedOut]).catch(() => null);
  clearTimeout(timer);
  return version;
}

/** The versions seen last: a check that times out (a loaded machine) keeps the harness, not drops it. */
const lastSeen = new Map<HarnessId, string>();

export async function detectHarnesses(bins = HARNESS_BINS, timeoutMs = 30_000): Promise<HarnessInfo[]> {
  const found = await Promise.all(
    (Object.entries(bins) as [HarnessId, string][]).map(async ([id, bin]) => {
      const v = await versionOf(bin, timeoutMs);
      const version = v === TIMED_OUT ? lastSeen.get(id) : v;
      if (v === TIMED_OUT) console.log(`${bin} --version didn't answer in ${Math.round(timeoutMs / 1000)} s${version ? "; keeping the version seen before" : "; looking again later"}`);
      else if (v) lastSeen.set(id, v);
      else lastSeen.delete(id);
      return version ? { id, version } : null;
    }),
  );
  return found.filter((h): h is HarnessInfo => !!h);
}

/** The binary a harness runs as, by its real path, size and time changed: a new one (an update in place, a downgrade) changes it. */
function binStamp(id: HarnessId): string | undefined {
  const bin = HARNESS_BINS[id];
  const path = bin.includes("/") ? bin : Bun.which(bin, { PATH: childEnv().PATH ?? process.env.PATH ?? "" });
  if (!path) return undefined;
  try {
    const real = realpathSync(path);
    const st = statSync(real);
    // ctime and the inode change with any replacement, even one that keeps the time it was made.
    return `${real}\0${st.ino}\0${st.size}\0${st.mtimeMs}\0${st.ctimeMs}`;
  } catch {
    return undefined;
  }
}

const freshSeen = new Map<HarnessId, { stamp: string; version: string }>();
/** A binary that gave no version: not asked again for a minute (each start would wait for it). */
const freshFailed = new Map<HarnessId, { stamp: string; at: number }>();

/**
 * A harness's version as the binary that will run says it now: asked again whenever the binary
 * changed since (updated in place, replaced, downgraded), never taken from an earlier detection.
 * For what an older version would get wrong (agy's hooks: `{}` denied a call before 1.5.30).
 * Null: not installed, or it didn't answer.
 */
export async function versionFresh(id: HarnessId, timeoutMs = 5_000): Promise<string | null> {
  const stamp = binStamp(id);
  if (!stamp) return null;
  const had = freshSeen.get(id);
  if (had?.stamp === stamp) return had.version;
  const failed = freshFailed.get(id);
  if (failed?.stamp === stamp && Date.now() - failed.at < 60_000) return null;
  const v = await versionOf(HARNESS_BINS[id], timeoutMs);
  if (typeof v !== "string") {
    if (failed?.stamp !== stamp) console.log(`${HARNESS_BINS[id]} --version gave no version${v === TIMED_OUT ? ` in ${Math.round(timeoutMs / 1000)} s` : ""}: what needs its version is off for now`);
    freshFailed.set(id, { stamp, at: Date.now() });
    return null;
  }
  // Changed while it answered: not kept, so the next asks again.
  if (binStamp(id) === stamp) freshSeen.set(id, { stamp, version: v });
  return v;
}

/** Tests: forget the versions seen. */
export function forgetVersionsForTests() {
  lastSeen.clear();
  freshSeen.clear();
  freshFailed.clear();
}
