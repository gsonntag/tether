// Pieces of the live adapter checked on their own: the snapshot merge, the server check, the busy check.

import { expect, test } from "bun:test";
import { FakeServe } from "./fakeServe";
import { OcClient } from "./client";
import { busyAnywhere } from "./daemon";
import { isServeArgv, isServer, processStart } from "./proc";
import { OcStream } from "./stream";

test("a snapshot doesn't overwrite what events changed while it was fetched", () => {
  const s = new OcStream();
  const info = { id: "msg_a", role: "assistant" as const, time: { created: 1 } };
  s.seed([{ info, parts: [{ id: "prt_1", messageID: "msg_a", type: "text", text: "old" }] }]);
  s.drain();
  s.watch();
  // While the snapshot is on its way: a newer whole part, and a part removed.
  s.part({ id: "prt_1", messageID: "msg_a", type: "text", text: "newer text" });
  s.seed([{ info, parts: [{ id: "prt_1", messageID: "msg_a", type: "text", text: "old" }, { id: "prt_2", messageID: "msg_a", type: "text", text: "kept" }] }], true);
  const msgs = s.drain().filter((e) => e.type === "msg").map((e: any) => e.msg);
  expect(msgs.at(-1).parts.map((p: any) => p.text)).toEqual(["newer text", "kept"]);
  // Without a watch, the snapshot is the truth.
  s.seed([{ info, parts: [{ id: "prt_1", messageID: "msg_a", type: "text", text: "final" }] }], true);
  expect((s.drain().at(-1) as any).msg.parts.map((p: any) => p.text)).toEqual(["final"]);
});

test("the stream keeps only the latest finished messages", () => {
  const s = new OcStream();
  for (let i = 0; i < 400; i++) {
    s.message({ id: `msg_${String(i).padStart(4, "0")}`, role: "user", time: { created: i } });
    s.drain();
  }
  expect(s.has("msg_0000")).toBe(false);
  expect(s.has("msg_0399")).toBe(true);
});

test("the server is ours only by its PID, start time, command and listening port", async () => {
  expect(isServeArgv(["opencode", "serve", "--hostname", "127.0.0.1", "--port", "4100"], 4100)).toBe(true);
  expect(isServeArgv(["/x/opencode.exe", "serve", "--port", "4100"], 4100)).toBe(true);
  expect(isServeArgv(["opencode", "serve", "--port", "4101"], 4100)).toBe(false);
  expect(isServeArgv(["python", "-m", "http.server", "--port", "4100"], 4100)).toBe(false);
  // Something else on the port (this test's own process): not ours, so no password goes to it.
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const start = (await processStart(process.pid))!;
  expect(start).toBeTruthy();
  expect(await isServer({ pid: process.pid, start, port: s.port! })).toBe(false);
  // A PID that's gone, or recycled (another start time).
  expect(await isServer({ pid: 2 ** 22 + 7, start, port: s.port! })).toBe(false);
  s.stop(true);
});

test("busy anywhere: every folder is asked; a failure counts as busy", async () => {
  const fake = new FakeServe();
  const c = new OcClient(fake.endpoint);
  // No store: only the folders given (OpenCode's own store would add the person's).
  const was = process.env.OPENCODE_DB;
  process.env.OPENCODE_DB = "/nonexistent/opencode.db";
  try {
    expect(await busyAnywhere(c, ["/tmp"])).toBe(false);
    fake.status = { ses_x: { type: "busy" } };
    expect(await busyAnywhere(c, ["/tmp"])).toBe(true);
    expect(fake.calls.filter((x) => x.path === "/session/status").every((x) => !!x.directory)).toBe(true);
    fake.status = {};
    fake.failing.add("/session/status");
    expect(await busyAnywhere(c, ["/tmp"])).toBe(true);
  } finally {
    if (was === undefined) delete process.env.OPENCODE_DB;
    else process.env.OPENCODE_DB = was;
    c.close();
    fake.stop();
  }
});
