import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import type { Msg, Part } from "../../shared/transcript";
import { actionLabel, copyTextOf, doneLabel, fetchExport, noticeArrived, onNoticeAction, sentHere, sessionsTarget, setActionResult, takeAction } from "./noticeActions";

(globalThis as any).location ??= { protocol: "http:", host: "localhost" };
(globalThis as any).document ??= { addEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {} };
(globalThis as any).requestAnimationFrame ??= () => 0;
const { Message } = await import("./components/Message");
const { SessionCtx } = await import("./components/sessionContext");

const notice = (action: Msg["action"], extra: Partial<Msg> = {}): Msg => ({ id: `n-${Math.random()}`, role: "notice", level: "info", ts: 1, parts: [{ type: "text", text: "Opening Diff." }], action, ...extra });

test("only this page's own send gets its notice's action done at once, and only once; never a question", () => {
  const mine = sentHere();
  expect(takeAction(notice({ kind: "diff" }, { actionFor: "someone-else" }))).toBe(false);
  expect(takeAction(notice({ kind: "diff" }))).toBe(false);
  expect(takeAction(notice({ kind: "diff" }, { actionFor: mine }))).toBe(true);
  expect(takeAction(notice({ kind: "diff" }, { actionFor: mine }))).toBe(false);
  const asked = sentHere();
  expect(takeAction(notice({ kind: "confirm", text: "/ultrareview" }, { actionFor: asked }))).toBe(false);
});

test("a notice arriving goes to its open session view, after the store has it", async () => {
  const done: string[] = [];
  const off = onNoticeAction("r\u0000claude:s", (m) => done.push(m.action!.kind));
  noticeArrived("r\u0000claude:s", notice({ kind: "usage" }, { actionFor: sentHere() }));
  // Another session's view isn't open: its notice is left for its button.
  const other = sentHere();
  noticeArrived("r\u0000claude:other", notice({ kind: "usage" }, { actionFor: other }));
  expect(done).toEqual([]);
  await Bun.sleep(5);
  expect(done).toEqual(["usage"]);
  expect(takeAction(notice({ kind: "usage" }, { actionFor: other }))).toBe(true);
  off();
});

test("the buttons say what they do, and how it went", () => {
  expect(actionLabel({ kind: "diff" })).toBe("Open Diff");
  expect(actionLabel({ kind: "diff", scope: "turn" })).toBe("Open Turn");
  expect(actionLabel({ kind: "sessions", query: "x" })).toBe("Search");
  expect(actionLabel({ kind: "export" })).toBe("Download");
  expect(doneLabel({ kind: "copy", msgId: "a", parts: [0] }, "done")).toBe("Copied");
  expect(doneLabel({ kind: "copy", msgId: "a", parts: [0] }, "failed")).toBe("Couldn't copy: try again");
  expect(doneLabel({ kind: "export" }, "busy")).toBe("Preparing…");
});

test("/copy takes the reply's parts as the page has them, fetching any cut short", async () => {
  const parts: Part[] = [{ type: "text", text: "Looking." }, { type: "tool", id: "t", name: "Bash", kind: "shell", status: "done", input: {} }, { type: "text", text: "cut", truncated: 99 }];
  const fetched: number[] = [];
  const text = await copyTextOf(parts, [0, 2], async (i) => (fetched.push(i), { type: "text", text: "the whole answer" }));
  expect(text).toBe("Looking.\n\nthe whole answer");
  expect(fetched).toEqual([2]);
  // Not loaded on the page (an older reply): each part fetched.
  expect(await copyTextOf(undefined, [0], async () => ({ type: "text", text: "old" }))).toBe("old");
  // Indexes count the whole message: the page's copy left its first 5 parts out.
  const tail: Part[] = [{ type: "tool", id: "t", name: "Bash", kind: "shell", status: "done", input: {} }, { type: "text", text: "the answer" }];
  const got: number[] = [];
  expect(await copyTextOf(tail, [6], async (i) => (got.push(i), { type: "text", text: "fetched" }), 5)).toBe("the answer");
  expect(await copyTextOf(tail, [2, 6], async (i) => (got.push(i), { type: "text", text: "earlier" }), 5)).toBe("earlier\n\nthe answer");
  expect(got).toEqual([2]);
});

test("/export joins the file's slices", async () => {
  const file = "a".repeat(10) + "b".repeat(5);
  const calls: unknown[] = [];
  const r = await fetchExport(async (a) => {
    calls.push(a);
    const offset = a.offset ?? 0;
    const chunk = file.slice(offset, offset + 6);
    return { exportId: "e1", name: "x.md", chunk, done: offset + chunk.length >= file.length };
  });
  expect(r).toEqual({ name: "x.md", text: file });
  expect(calls).toEqual([{}, { exportId: "e1", offset: 6 }, { exportId: "e1", offset: 12 }]);
});

test("/resume: words search; bare, Home on a phone and the search panel elsewhere", () => {
  expect(sessionsTarget("auth", true)).toBe("search");
  expect(sessionsTarget(undefined, true)).toBe("home");
  expect(sessionsTarget(undefined, false)).toBe("search");
});

const render = (msg: Msg, act?: (m: Msg) => void) => renderToStaticMarkup(createElement(SessionCtx.Provider, { value: { runnerId: "r", sessionId: "claude:s", ...(act ? { act } : {}) } }, createElement(Message, { msg })));

test("a notice shows its action's button; a question shows Run and Cancel, then which it was", () => {
  expect(render(notice({ kind: "diff" }), () => {})).toContain(">Open Diff</button>");
  const copied = notice({ kind: "copy", msgId: "a", parts: [0] });
  setActionResult(copied.id, "done");
  expect(render(copied, () => {})).toContain(">Copied</button>");
  const ask = notice({ kind: "confirm", text: "/ultrareview" }, { parts: [{ type: "text", text: "/ultrareview costs about $5–25. Run it?" }] });
  const html = render(ask);
  expect(html).toContain(">Run</button>");
  expect(html).toContain(">Cancel</button>");
  expect(render({ ...ask, action: { kind: "confirm", text: "/ultrareview", answer: "run" } })).toContain("Ran.");
  expect(render({ ...ask, action: { kind: "confirm", text: "/ultrareview", answer: "cancel" } })).toContain("Cancelled.");
  // A fork's notice has its link; no second button.
  const fork = render(notice({ kind: "open" }, { link: { sessionId: "claude:f", label: "Open it" } }), () => {});
  expect(fork.match(/<button/g)?.length).toBe(1);
});
