// Which harnesses this machine has, and their versions (`<bin> --version`). The adapters
// themselves arrive in P1 (Claude) and P4 (Codex).

import type { HarnessInfo } from "../../../shared/protocol";
import type { HarnessId } from "../../../shared/transcript";
import { parseVersion } from "../../../shared/harnessUpdates";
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

/** When a harness last gave no version to versionNow: not asked again for a minute. */
const unknownAt = new Map<HarnessId, number>();

/** A harness's version: as detected last, else asked now (null: not installed, or it didn't answer). */
export async function versionNow(id: HarnessId, timeoutMs = 5_000): Promise<string | null> {
  const known = lastSeen.get(id);
  if (known) return known;
  if (Date.now() - (unknownAt.get(id) ?? -Infinity) < 60_000) return null;
  const v = await versionOf(HARNESS_BINS[id], timeoutMs);
  if (typeof v !== "string") {
    unknownAt.set(id, Date.now());
    return null;
  }
  lastSeen.set(id, v);
  return v;
}

/** Tests: forget the versions seen. */
export function forgetVersionsForTests() {
  lastSeen.clear();
  unknownAt.clear();
}
