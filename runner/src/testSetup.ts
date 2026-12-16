// Preloaded by `bun test` (bunfig.toml). On macOS $TMPDIR is under /var, a symbolic link to
// /private/var, and the runner resolves folders to their real path (git, lsof and the harnesses do
// too), so a test comparing a mkdtemp path with what came back would see two names for one folder.
// Tests make their folders under the real path instead. Nothing changes on Linux.

import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";

process.env.TMPDIR = realpathSync(tmpdir());
