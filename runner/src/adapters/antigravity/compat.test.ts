import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAntigravityCompatibility, realCompatDeps, realScreenCheck, type CompatDeps } from "./compat";

const scratch = mkdtempSync(join(tmpdir(), "tether-agy-compat-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
/** An executable script in the scratch folder. */
const script = (name: string, body: string) => {
  const f = join(scratch, name);
  writeFileSync(f, body);
  chmodSync(f, 0o755);
  return f;
};

function fakeCompatDeps(over: Partial<CompatDeps> = {}): CompatDeps {
  return {
    which: (bin) => (bin === "agy" ? "/bin/agy" : null),
    run: async (argv) => (argv[1] === "--version" ? { code: 0, output: "1.5.14", timedOut: false } : { code: 0, output: "", timedOut: false }),
    initAcp: async () => ({
      version: "1.5.14",
      capabilities: { loadSession: true, sessionCapabilities: { fork: {} } },
      configOptions: [{ id: "model", options: [] }, { id: "thought_level", options: [] }],
      listCount: 2,
    }),
    testUsage: async () => ({ ok: true, detail: "2 limit groups" }),
    testScreenParsing: async () => ({ ok: true, detail: "trust question, idle prompt box and typed text read from the real TUI" }),
    testLiveTurn: async () => true,
    ...over,
  };
}

describe("Antigravity compatibility check", () => {
  test("all checks pass when components behave as expected", async () => {
    const deps = fakeCompatDeps();
    const result = await checkAntigravityCompatibility({}, deps);
    expect(result.ok).toBe(true);
    expect(result.version).toBe("1.5.14");
    expect(result.checks.every((c) => c.ok)).toBe(true);
    expect(result.output).toContain("All Antigravity compatibility checks passed for agy 1.5.14");
  });

  test("binary missing reports failure", async () => {
    const deps = fakeCompatDeps({ which: () => null });
    const result = await checkAntigravityCompatibility({}, deps);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('binary "agy" not found');
    expect(result.output).toContain("FAIL agy binary");
  });

  test("binary --version failure reports failure", async () => {
    const deps = fakeCompatDeps({ run: async () => ({ code: 1, output: "", timedOut: false }) });
    const result = await checkAntigravityCompatibility({}, deps);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("could not determine agy version");
    expect(result.output).toContain("FAIL agy binary");
  });

  test("ACP server failure reports failure", async () => {
    const deps = fakeCompatDeps({
      initAcp: async () => {
        throw new Error("connection refused");
      },
    });
    const result = await checkAntigravityCompatibility({}, deps);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("connection refused");
    expect(result.output).toContain("FAIL agy acp server");
  });

  test("ACP server missing model config options reports failure", async () => {
    const deps = fakeCompatDeps({
      initAcp: async () => ({
        version: "1.5.14",
        capabilities: { loadSession: true },
        configOptions: [],
        listCount: 0,
      }),
    });
    const result = await checkAntigravityCompatibility({}, deps);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("missing model configOptions");
    expect(result.output).toContain("FAIL agy acp server");
  });

  test("an agy with no session/fork reports failure", async () => {
    const deps = fakeCompatDeps({ initAcp: async () => ({ version: "1.5.19", capabilities: { loadSession: true, sessionCapabilities: {} }, configOptions: [{ id: "model" }], listCount: 0 }) });
    const result = await checkAntigravityCompatibility({}, deps);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("no session/fork");
  });

  test("agy usage failure reports failure", async () => {
    const result = await checkAntigravityCompatibility({}, fakeCompatDeps({ testUsage: async () => ({ ok: false, detail: "exited with 1" }) }));
    expect(result.ok).toBe(false);
    expect(result.output).toContain("FAIL agy usage");
  });

  test("screen parsing failure reports failure", async () => {
    const deps = fakeCompatDeps({
      testScreenParsing: async () => ({ ok: false, detail: "the idle prompt box wasn't recognized" }),
    });
    const result = await checkAntigravityCompatibility({}, deps);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("screen parsing failed: the idle prompt box wasn't recognized");
    expect(result.output).toContain("FAIL screen parsing");
  });

  test("live turn is executed when requested with live: true", async () => {
    let ranLive = false;
    const deps = fakeCompatDeps({
      testLiveTurn: async () => {
        ranLive = true;
        return true;
      },
    });
    const result = await checkAntigravityCompatibility({ live: true }, deps);
    expect(result.ok).toBe(true);
    expect(ranLive).toBe(true);
    expect(result.output).toContain("ok   live prompt turn");
  });

  test("live turn failure reports failure", async () => {
    const deps = fakeCompatDeps({
      testLiveTurn: async () => false,
    });
    const result = await checkAntigravityCompatibility({ live: true }, deps);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("live prompt turn failed");
    expect(result.output).toContain("FAIL live turn");
  });

  test("what each check verified is reported, and a skipped screen check says so", async () => {
    const deps = fakeCompatDeps({ testScreenParsing: async () => ({ ok: true, skipped: true, detail: "tmux isn't installed" }) });
    const result = await checkAntigravityCompatibility({}, deps);
    expect(result.ok).toBe(true);
    expect(result.output).toContain("ok   agy usage (2 limit groups)");
    expect(result.output).toContain("skip terminal TUI screen parsing (tmux isn't installed)");
  });
});

describe("the real checks", () => {
  test("the live turn reads the reply from the client's updates and declines permission requests", async () => {
    const bin = script("agy-acp", `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fakeAgy.ts")}"\n`);
    expect(await realCompatDeps.testLiveTurn!(bin)).toBe(true);
  });

  test("initAcp verifies session/new, session/load, configOptions, and session/list even when unknown session/load is rejected", async () => {
    const bin = script("agy-acp-init", `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fakeAgy.ts")}"\n`);
    const acp = await realCompatDeps.initAcp!(bin);
    expect(acp.version).toBe("1.5.19");
    expect(acp.configOptions?.some((o: any) => o.id === "model")).toBe(true);
    expect(acp.listCount).toBe(0);
  });

  // A stand-in TUI: the trust question in a folder it isn't told to trust, else the prompt box (what's typed echoes into it).
  const RULE = "─".repeat(40);
  const tui = (prompt: string) =>
    script(
      `agy-tui-${prompt ? "ok" : "bad"}`,
      `#!/bin/sh\nif [ "$1" = "--settings" ]; then printf '${prompt}'; else printf 'Do you trust the contents of this project?\\n\\n> Yes, I trust this folder\\n  No, exit\\n\\n  ↑/↓ Navigate · enter Confirm\\n'; fi\nexec cat >/dev/null\n`,
    );
  test.skipIf(!Bun.which("tmux"))("the screen check reads the TUI's trust question, idle prompt box and typed text", async () => {
    const bin = tui(`${RULE}\\n> \\n${RULE}\\n? for shortcuts\\033[2A\\033[3G`);
    expect(await realScreenCheck(bin, { timeoutMs: 5000 })).toEqual({ ok: true, detail: "trust question, idle prompt box and typed text read from the real TUI" });
  });

  test.skipIf(!Bun.which("tmux"))("a TUI whose prompt box changed fails the screen check, with what it showed", async () => {
    const bin = tui("");
    const r = await realScreenCheck(bin, { timeoutMs: 1500 });
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("the idle prompt box wasn't recognized");
  });
});
