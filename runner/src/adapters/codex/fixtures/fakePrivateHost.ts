// Tests (homes.test.ts): a stand-in for a private host, its own process. It answers the app-server
// calls retirement makes on the home's socket, with the thread's status given on the command line,
// and its socket closes when it's stopped, as a real host's does.
export {};
const [socket, threadStatus = "idle"] = process.argv.slice(2);
if (!socket) throw new Error("usage: fakePrivateHost.ts <socket> [status]");
Bun.serve({
  unix: socket,
  fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
  websocket: {
    message(ws, raw) {
      const m = JSON.parse(String(raw));
      if (m.id === undefined) return;
      const result = m.method === "initialize" ? {}
        : m.method === "thread/read" ? { thread: { id: m.params.threadId, status: { type: threadStatus } } }
        : m.method === "thread/backgroundTerminals/list" ? { data: [] }
        : m.method === "thread/list" ? { data: [] }
        : undefined;
      ws.send(JSON.stringify(result ? { id: m.id, result } : { id: m.id, error: { code: -32601, message: "not here" } }));
    },
  },
});
process.on("SIGTERM", () => process.exit(0));
