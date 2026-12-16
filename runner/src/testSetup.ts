// Preloaded by `bun test` (bunfig.toml). On macOS $TMPDIR is under /var, a symbolic link to
// /private/var, and the runner resolves folders to their real path (git, lsof and the harnesses do
// too), so a test comparing a mkdtemp path with what came back would see two names for one folder.
// Tests make their folders under the real path instead. Nothing changes on Linux.
//
// Codex: every test runs on a throwaway CODEX_HOME and a daemon socket that isn't there, so nothing a
// test does reaches the person's own ~/.codex or its daemon (with CODEX_DAEMON_SOCKET set, connect()
// never starts a daemon). codexHome.test.ts checks.

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.TMPDIR = realpathSync(tmpdir());

const codexHome = mkdtempSync(join(process.env.TMPDIR, "tether-test-codex-home-"));
process.env.CODEX_HOME = codexHome;
process.env.CODEX_DAEMON_SOCKET = join(codexHome, "app-server-control", "app-server-control.sock");
process.on("exit", () => rmSync(codexHome, { recursive: true, force: true }));
