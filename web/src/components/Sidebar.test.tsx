import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionSummary } from "../../../shared/transcript";

// The sidebar reaches the app's connection module, which reads the page's address when loaded.
(globalThis as any).location ??= { protocol: "http:", host: "localhost", hash: "" };
(globalThis as any).document ??= { addEventListener() {}, removeEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {}, removeEventListener() {} };
(globalThis as any).requestAnimationFrame ??= () => 0;
const store = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
// The route and the width handle subscribe with no server snapshot: the home page, and no handle.
const route = await import("../route");
mock.module("../route", () => ({ ...route, useRoute: () => ({ page: "home" }) }));
const handle = await import("./WidthHandle");
mock.module("./WidthHandle", () => ({ ...handle, SidebarHandle: () => null }));
const { Sidebar } = await import("./Sidebar");
const { useStore } = await import("../store");
// A server render reads the store's initial state (zustand's server snapshot): each test sets that.
const setState = (patch: object) => Object.assign(useStore.getInitialState(), patch);

const s = (id: string, updatedAt: number, extra: Partial<SessionSummary> = {}): SessionSummary => ({ id, harness: "claude", nativeId: id, projectPath: "/p/web", title: `T ${id}`, mode: "stored", status: "idle", updatedAt, ...extra });
const runner = (id: string) => ({ id, name: id, hostname: id, version: "1", protocol: 1, harnesses: [], online: true }) as any;

function render(sessions: Record<string, SessionSummary>, closed: string[] = [], recentOpen = true) {
  store.clear();
  store.set("tether.sidebar.tree", JSON.stringify(Object.fromEntries(closed.map((id) => [`runner:${id}`, false]))));
  store.set("tether.sidebar.recent", JSON.stringify(recentOpen));
  setState({
    runners: [runner("dev"), runner("vm4")],
    summaries: { dev: { epoch: "e", seq: 1, sessions }, vm4: { epoch: "e", seq: 1, sessions: { other: s("other", 1) } } },
    projects: {},
    link: "open",
  });
  return renderToStaticMarkup(<Sidebar />);
}
/** The rows under the dev runner: what follows its row up to the next runner. */
const underDev = (html: string) => html.slice(html.indexOf(">dev<"), html.indexOf(">vm4<"));
const titles = (html: string) => [...html.matchAll(/Open session: ([^"]+)"/g)].map((m) => m[1]);

const sessions = {
  work: s("work", 5, { status: "running" }),
  done: s("done", 4, { unread: "finished" }),
  read1: s("read1", 3),
  read2: s("read2", 2),
};

test("a closed runner still lists its working and finished-unread sessions, not the read idle ones", () => {
  const whole = render(sessions, ["dev"], false);
  expect(whole).toMatch(/aria-expanded="false" title="Connected">(?:(?!<\/button>).)*>dev</);
  const html = underDev(whole);
  expect(html).toContain("t-runner-folded");
  expect(titles(html)).toEqual(["T work", "T done"]);
  // the header looks as before: no count or extra line
  expect(html).not.toContain("t-tree-more");
});

test("opened, the runner lists everything as before", () => {
  const html = underDev(render(sessions, [], false));
  expect(html).not.toContain("t-runner-folded");
  expect(titles(html)).toEqual(["T work", "T done", "T read1", "T read2"]);
});

test("once read and idle a session leaves the closed runner; a closed runner with nothing going lists nothing", () => {
  expect(titles(underDev(render({ ...sessions, done: s("done", 4) }, ["dev"], false)))).toEqual(["T work"]);
  expect(titles(underDev(render({ read1: s("read1", 3) }, ["dev"], false)))).toEqual([]);
});

test("Recent sits between Pinned and the runners: the newest five, not pinned, folding remembered", () => {
  const html = render({ ...sessions, pin: s("pin", 9, { pinned: 1 }), r5: s("r5", 1.5), r6: s("r6", 1.2) }, ["dev"]);
  const pinnedAt = html.indexOf(">Pinned<");
  const recentAt = html.indexOf(">Recent<");
  const runnersAt = html.indexOf(">Runners<");
  expect(pinnedAt).toBeGreaterThan(-1);
  expect(pinnedAt < recentAt && recentAt < runnersAt).toBe(true);
  expect(titles(html.slice(recentAt, runnersAt))).toEqual(["T work", "T done", "T read1", "T read2", "T r5"]);
  // closed: just its header
  const closed = render(sessions, [], false);
  expect(closed).toContain(">Recent<");
  expect(titles(closed.slice(closed.indexOf(">Recent<"), closed.indexOf(">Runners<")))).toEqual([]);
});
