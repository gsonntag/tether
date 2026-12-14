// A runner's notification for the desktop app (protocol.ts AppNotice), as the server parses it.

import { expect, test } from "bun:test";
import { parseRunnerMessage } from "./wire";

const frame = (n: unknown) => parseRunnerMessage(JSON.stringify({ t: "notify", n }));

test("a notice parses, rebuilt from the fields that count", () => {
  expect(frame({ kind: "request", title: "app · Claude", body: "Claude wants to run a command.", sessionId: "claude:a", tag: "req-1", viewed: true, extra: "dropped" })).toEqual({
    t: "notify",
    n: { kind: "request", title: "app · Claude", body: "Claude wants to run a command.", sessionId: "claude:a", tag: "req-1", viewed: true },
  });
  expect(frame({ kind: "message", title: "t", body: "Deploy is done." })).toEqual({ t: "notify", n: { kind: "message", title: "t", body: "Deploy is done." } });
});

test("anything else doesn't", () => {
  expect(frame({ kind: "text", title: "t", body: "b" })).toBeNull();
  expect(frame({ kind: "finished", title: 3, body: "b" })).toBeNull();
  expect(frame({ kind: "finished", title: "t", body: "x".repeat(3000) })).toBeNull();
  expect(frame(undefined)).toBeNull();
});
