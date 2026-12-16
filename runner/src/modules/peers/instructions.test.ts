import { describe, expect, test } from "bun:test";
import type { ToolServer } from "../../core/adapter";
import { claudeToolServerFor, claudeTools } from "../../adapters/claude/setup";
import { codexTools, withTools } from "../../adapters/codex/driver";
import { CONCISE_RULE, sessionInstructions, STARTED_RULE } from "./instructions";

describe("the instructions Tether adds to its sessions", () => {
  test("concise replies on by default, off when turned off; the archive rule always, and no texts to the person", () => {
    expect(sessionInstructions({})).toContain(CONCISE_RULE);
    expect(sessionInstructions({ conciseReplies: true })).toContain(CONCISE_RULE);
    const off = sessionInstructions({ conciseReplies: false });
    expect(off).not.toContain(CONCISE_RULE);
    for (const s of [sessionInstructions({}), off]) {
      expect(s).not.toMatch(/\btext(s|ing)? the person\b|can text/i);
      expect(s).toContain(STARTED_RULE);
    }
  });

  /** The tool server as the peers module gives it, with settings the test controls. */
  function server(settings: { conciseReplies?: boolean }): ToolServer {
    return {
      name: "tether",
      command: "bun",
      args: ["mcp.ts"],
      env: (id) => ({ ID: id }),
      timeoutMs: 60_000,
      instructions: () => sessionInstructions(settings),
    };
  }

  test("Claude: appended to the system prompt", () => {
    const settings: { conciseReplies?: boolean } = {};
    const unset = claudeTools.set(server(settings));
    try {
      const on = claudeToolServerFor("/p/app", "abc")!;
      expect(on.append).toContain(CONCISE_RULE);
      // Read at each process start: a changed setting applies from the next one.
      settings.conciseReplies = false;
      const off = claudeToolServerFor("/p/app", "abc")!;
      expect(off.append).not.toContain(CONCISE_RULE);
      expect(off.append).toContain(STARTED_RULE);
    } finally {
      unset();
    }
  });

  test("Codex: developer instructions on start and resume", () => {
    const settings: { conciseReplies?: boolean } = {};
    const unset = codexTools.set(server(settings));
    try {
      const t: any = withTools("/p/app");
      expect(t.developerInstructions).toContain(CONCISE_RULE);
      expect(Object.keys(t.config)).toEqual(["mcp_servers.tether"]);
      settings.conciseReplies = false;
      expect((withTools("/p/app") as any).developerInstructions).not.toContain(CONCISE_RULE);
    } finally {
      unset();
    }
  });
});
