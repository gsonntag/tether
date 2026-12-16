// A stand-in for `opencode serve` in tests: the routes Tether calls (Basic auth checked), every call
// recorded, and `push` to send events on `/global/event` as the real server frames them.

export interface Call {
  method: string;
  path: string;
  directory?: string | null;
  body?: any;
}

export class FakeServe {
  calls: Call[] = [];
  password = "pw";
  status: Record<string, { type: string }> = {};
  sessions = new Map<string, any>();
  messages = new Map<string, any[]>();
  providers: any = { providers: [], default: {} };
  config: any = {};
  commands: any[] = [];
  answer = "an answer";
  /** the one-shot answer's info (cost, tokens) and how long it takes */
  answerInfo: any = {};
  answerDelayMs = 0;
  /** pending requests, as `GET /permission` and `GET /question` list them */
  permissions: any[] = [];
  questions: any[] = [];
  /** a route answering 500, to test what's done when the server can't say */
  failing = new Set<string>();
  private streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private server: ReturnType<typeof Bun.serve>;
  private n = 0;

  constructor() {
    this.server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: (req) => this.handle(req) });
  }

  get endpoint() {
    return { url: `http://127.0.0.1:${this.server.port}`, password: this.password };
  }

  stop() {
    for (const s of this.streams) {
      try {
        s.close();
      } catch {}
    }
    this.server.stop(true);
  }

  /** Sends an event to every open stream. */
  push(payload: { type: string; properties: any }, directory = "/tmp") {
    const bytes = new TextEncoder().encode(`data: ${JSON.stringify({ directory, payload })}\n\n`);
    for (const s of this.streams) s.enqueue(bytes);
  }

  /** Drops every open stream (the client reconnects). */
  drop() {
    for (const s of this.streams) {
      try {
        s.close();
      } catch {}
    }
    this.streams.clear();
  }

  get connected() {
    return this.streams.size;
  }

  posted(pathEnd: string) {
    return this.calls.filter((c) => c.method !== "GET" && c.path.endsWith(pathEnd));
  }

  private async handle(req: Request): Promise<Response> {
    if (req.headers.get("authorization") !== `Basic ${btoa(`opencode:${this.password}`)}`) return new Response("unauthorized", { status: 401 });
    const u = new URL(req.url);
    const text = req.method === "GET" ? "" : await req.text();
    const body = text ? JSON.parse(text) : undefined;
    this.calls.push({ method: req.method, path: u.pathname, directory: u.searchParams.get("directory"), ...(body !== undefined ? { body } : {}) });
    const p = u.pathname;
    if (p === "/global/health") return Response.json({ healthy: true });
    if (p === "/global/event") {
      let ctl!: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({
        start: (c) => {
          ctl = c;
          this.streams.add(c);
          c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ payload: { type: "server.connected", properties: {} } })}\n\n`));
        },
        cancel: () => void this.streams.delete(ctl),
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }
    if (this.failing.has(p)) return new Response("failing", { status: 500 });
    if (p === "/session/status") return Response.json(this.status);
    if (p === "/permission") return Response.json(this.permissions);
    if (p === "/question") return Response.json(this.questions);
    if (p === "/config/providers") return Response.json(this.providers);
    if (p === "/config") return Response.json(this.config);
    if (p === "/command") return Response.json(this.commands);
    if (p === "/session" && req.method === "POST") {
      const id = `ses_fake${++this.n}`;
      const s = { id, directory: u.searchParams.get("directory"), title: "New session", ...(body?.permission ? { permission: body.permission } : {}) };
      this.sessions.set(id, s);
      return Response.json(s);
    }
    let m = p.match(/^\/session\/([^/]+)$/);
    if (m) {
      const s = this.sessions.get(m[1]!);
      if (!s) return new Response("not found", { status: 404 });
      if (req.method === "PATCH" && body?.permission) s.permission = [...(s.permission ?? []), ...body.permission];
      if (req.method === "PATCH" && body?.title) s.title = body.title;
      if (req.method === "DELETE") this.sessions.delete(m[1]!);
      return Response.json(s);
    }
    m = p.match(/^\/session\/([^/]+)\/children$/);
    if (m) return Response.json([...this.sessions.values()].filter((s) => s.parentID === m![1]));
    m = p.match(/^\/session\/([^/]+)\/message$/);
    if (m && req.method === "POST") {
      // What it has spent shows in its history while it runs.
      this.messages.set(m[1]!, [...(this.messages.get(m[1]!) ?? []), { info: { id: "msg_answer", role: "assistant", ...this.answerInfo }, parts: [] }]);
      if (this.answerDelayMs) await Bun.sleep(this.answerDelayMs);
      return Response.json({ info: { id: "msg_answer", role: "assistant", ...this.answerInfo }, parts: [{ id: "prt_a", type: "text", text: this.answer }] });
    }
    if (m) return Response.json(this.messages.get(m[1]!) ?? []);
    m = p.match(/^\/session\/([^/]+)\/fork$/);
    if (m) {
      const id = `ses_fork${++this.n}`;
      const all = this.messages.get(m[1]!) ?? [];
      const cut = body?.messageID ? all.findIndex((x) => x.info.id === body.messageID) : all.length;
      this.messages.set(id, all.slice(0, cut < 0 ? all.length : cut));
      this.sessions.set(id, { id, directory: u.searchParams.get("directory"), title: "fork" });
      return Response.json(this.sessions.get(id));
    }
    m = p.match(/^\/session\/([^/]+)\/(revert|unrevert)$/);
    if (m && req.method === "POST") {
      const s = this.sessions.get(m[1]!);
      if (!s) return new Response("not found", { status: 404 });
      if (m[2] === "revert") s.revert = { messageID: body?.messageID };
      else delete s.revert;
      return Response.json(s);
    }
    if (/^\/session\/[^/]+\/summarize$/.test(p)) return Response.json(true);
    if (/^\/session\/[^/]+\/(prompt_async|abort|command)$/.test(p)) return p.endsWith("prompt_async") ? new Response(null, { status: 204 }) : Response.json(true);
    if (/^\/(permission|question)\/[^/]+\/(reply|reject)$/.test(p)) return Response.json(true);
    return new Response("not found", { status: 404 });
  }
}
