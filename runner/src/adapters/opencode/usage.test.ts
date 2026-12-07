import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReport } from "../../modules/usage/report";
import { RETAIN_MS, UsageScanner } from "../../modules/usage/scan";
import { opencodeUsageSource } from "./usage";

test("OpenCode usage includes provider, tokens and stored cost and rereads updated rows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tether-oc-usage-"));
  const path = join(dir, "private.db");
  const now = Date.UTC(2026, 11, 7, 12);
  const db = new Database(path);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      INSERT INTO session VALUES ('session', '/p/app');
    `);
    const data = { role: "assistant", providerID: "custom", modelID: "model", cost: 0, tokens: { input: 10, output: 3, reasoning: 2, cache: { read: 7, write: 4 } } };
    const insert = db.query("INSERT INTO message VALUES (?, 'session', ?, ?)");
    insert.run("recent", now, JSON.stringify(data));
    insert.run("old", now - RETAIN_MS - 1, JSON.stringify(data));
    insert.run("malformed", now, "{");
    const scanner = new UsageScanner({ roots: () => [], sources: () => [opencodeUsageSource(path)], now: () => now });
    const report = () => buildReport({ files: scanner.records(), days: 30, timeZone: "UTC", now, source: () => "unknown" });

    await scanner.scan();
    expect(scanner.errors).toBe(0);
    expect(report().byModel).toMatchObject([{ harness: "opencode", model: "custom/model", input: 10, output: 5, cacheRead: 7, cacheWrite: 4, requests: 1, usd: 0, unpriced: 0 }]);
    expect(report().byProject).toMatchObject([{ path: "/p/app", requests: 1 }]);

    db.run("UPDATE message SET data = ? WHERE id = 'recent'", [JSON.stringify({ ...data, cost: 0.25 })]);
    await scanner.scan();
    expect(report().total).toMatchObject({ requests: 1, usd: 0.25 });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
