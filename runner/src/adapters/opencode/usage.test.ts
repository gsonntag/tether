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
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
      INSERT INTO session VALUES ('session', '/p/app', 0);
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
    // Cost 0 with tokens used: OpenCode has no price for the model, so unpriced (not free).
    expect(report().byModel).toMatchObject([{ harness: "opencode", model: "custom/model", input: 10, output: 5, cacheRead: 7, cacheWrite: 4, requests: 1, unpriced: 1 }]);
    expect(report().byProject).toMatchObject([{ path: "/p/app", requests: 1 }]);

    db.run("UPDATE message SET data = ? WHERE id = 'recent'", [JSON.stringify({ ...data, cost: 0.25 })]);
    await scanner.scan();
    expect(report().total).toMatchObject({ requests: 1, usd: 0.25 });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenCode usage: a fork's copies aren't counted again; a message's steps are summed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tether-oc-usage-"));
  const path = join(dir, "private.db");
  const now = Date.UTC(2026, 11, 7, 12);
  const db = new Database(path);
  try {
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
    `);
    const t0 = now - 60_000;
    db.run("INSERT INTO session VALUES ('orig', '/p/app', ?)", [t0]);
    db.run("INSERT INTO session VALUES ('fork', '/p/app', ?)", [now]);
    // Two steps: the message keeps the last step's tokens, and the whole cost.
    const msg = { role: "assistant", providerID: "p", modelID: "m", cost: 1.5, time: { created: t0 + 1 }, tokens: { input: 200, output: 20, cache: { read: 0, write: 0 } } };
    db.run("INSERT INTO message VALUES ('m1', 'orig', ?, ?)", [t0 + 1, JSON.stringify(msg)]);
    db.run("INSERT INTO part VALUES ('s1', 'm1', 'orig', ?)", [JSON.stringify({ type: "step-finish", cost: 0.5, tokens: { input: 100, output: 10, cache: { read: 0, write: 0 } } })]);
    db.run("INSERT INTO part VALUES ('s2', 'm1', 'orig', ?)", [JSON.stringify({ type: "step-finish", cost: 1, tokens: { input: 200, output: 20, cache: { read: 0, write: 0 } } })]);
    // The fork's copy: a new id, the original's times.
    db.run("INSERT INTO message VALUES ('m1copy', 'fork', ?, ?)", [t0 + 1, JSON.stringify(msg)]);
    db.run("INSERT INTO part VALUES ('s1c', 'm1copy', 'fork', ?)", [JSON.stringify({ type: "step-finish", cost: 0.5, tokens: { input: 100, output: 10 } })]);
    const scanner = new UsageScanner({ roots: () => [], sources: () => [opencodeUsageSource(path)], now: () => now });
    await scanner.scan();
    const r = buildReport({ files: scanner.records(), days: 30, timeZone: "UTC", now, source: () => "unknown" });
    expect(r.total).toMatchObject({ requests: 1, usd: 1.5 });
    expect(r.byModel).toMatchObject([{ input: 300, output: 30 }]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
