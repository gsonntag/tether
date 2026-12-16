// A harness's tool gates reach the runner over a Unix socket (core/toolGates.ts, SPEC §10
// Checkpoints): a small HTTP server in the runner's data folder, private to the user, with a token
// kept beside it. Both stay the same across runner restarts, so a harness process that outlives the
// runner (an OpenCode server) reaches the next one. Used by OpenCode's plugin (opencode/toolGate.ts)
// and Antigravity's hooks (antigravity/toolGate.ts), each on a socket of its own.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../credentials";
import { hookSocketPath } from "../terminal/hooks";

/** The token: kept private in `dir/<name>.key`, the same across restarts. */
export function gateToken(dir: string, name: string): string {
  const file = join(dir, `${name}.key`);
  const read = () => {
    try {
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.mode & 0o077 || st.uid !== process.getuid?.()) return undefined;
        const t = readFileSync(fd, "utf8").trim();
        return /^[0-9a-f]{64}$/.test(t) ? t : undefined;
      } finally {
        closeSync(fd);
      }
    } catch {
      return undefined;
    }
  };
  const known = read();
  if (known) return known;
  const t = randomBytes(32).toString("hex");
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, t, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return t;
}

/** Whether a request carried the token (constant time). */
export function tokenIs(given: unknown, token: string): boolean {
  const g = Buffer.from(typeof given === "string" ? given : "");
  const want = Buffer.from(token);
  return g.length === want.length && timingSafeEqual(g, want);
}

export interface GateAddress {
  /** the socket's path */
  path: string;
  token: string;
}

/**
 * One harness's gate socket, `<data dir>/<name>.sock`, listening from the first `open()`. Under
 * `bun test` with no folder set for tests, it never listens (never in the real data folder).
 */
export class GateSocket {
  private server?: { stop(force?: boolean): void };
  private address?: GateAddress | null;
  private testDir?: string;

  constructor(
    private name: string,
    /** what the harness is called in the log line when it can't listen */
    private label: string,
    private handle: (req: Request, token: string) => Promise<Response>,
  ) {}

  /** Where it listens (listening now if it wasn't); undefined when it can't. */
  open(): GateAddress | undefined {
    if (this.address !== undefined) return this.address ?? undefined;
    const dir = this.testDir ?? (process.env.NODE_ENV === "test" ? undefined : DATA_DIR);
    if (!dir) return undefined;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const path = hookSocketPath(join(dir, `${this.name}.sock`), () => {});
      const token = gateToken(dir, this.name);
      // A socket a previous runner left: ours to take over.
      if (existsSync(path)) unlinkSync(path);
      this.server = Bun.serve({ unix: path, fetch: (req) => this.handle(req, token) });
      chmodSync(path, 0o600);
      this.address = { path, token };
    } catch (e) {
      console.error(`${this.label} tool gates are off: ${(e as Error).message}`);
      this.address = null;
    }
    return this.address ?? undefined;
  }

  /** Tests: listen in `dir` from the next open (none: off), the running server stopped. */
  setDirForTests(dir: string | undefined) {
    this.server?.stop(true);
    this.server = undefined;
    this.address = undefined;
    this.testDir = dir;
  }
}
