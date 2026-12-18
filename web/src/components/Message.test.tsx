import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Msg } from "../../../shared/transcript";

// The message reaches the app's connection module, which reads the page's address when loaded.
(globalThis as any).location ??= { protocol: "http:", host: "localhost" };
(globalThis as any).document ??= { addEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {} };
(globalThis as any).requestAnimationFrame ??= () => 0;
const { Message } = await import("./Message");

const user = (text: string, origin?: Msg["origin"]): Msg => ({ id: "u1", role: "user", ts: 1, ...(origin ? { origin } : {}), parts: [{ type: "text", text }] });
const html = (msg: Msg) => renderToStaticMarkup(<Message msg={msg} />);

test("an old Home agent check-in reads as an ordinary message from Tether, its reply as written", () => {
  const prompt = "Check-in from the Home agent: the person wants to know which sessions are finished.";
  // An old runner's origin may still say what it was for: ignored.
  const out = html(user(prompt, { kind: "tether", purpose: "checkIn" } as Msg["origin"]));
  expect(out).toContain("From Tether, on your behalf");
  expect(out).toContain("which sessions are finished");
  const reply = html({ id: "a1", role: "assistant", ts: 2, parts: [{ type: "text", text: 'Merged.\nTETHER-CHECK-IN: {"done": true}' }] });
  expect(reply).toContain("Merged.");
  expect(reply).toContain("TETHER-CHECK-IN:");
});

test("texted messages show as the person's, labelled with how they came, files as chips", async () => {
  const { FROM_DISCORD, FROM_IMESSAGE } = await import("../../../shared/fromTether");
  const im = html(user(`${FROM_IMESSAGE}start the fix`));
  expect(im).toContain("via iMessage");
  expect(im).toContain("start the fix");
  expect(im).not.toContain("[From iMessage]");
  const dc = html(user(`${FROM_DISCORD}look at this\n\nAttached files:\n- /home/me/.config/tether/attachments/x/1a2b3c4d-shot.pdf (application/pdf, 3 B)`, { kind: "discord" }));
  expect(dc).toContain("via Discord");
  expect(dc).toContain("look at this");
  expect(dc).not.toContain("[From Discord]");
  expect(dc).not.toContain("Attached files:");
  expect(dc).toContain("shot.pdf");
  expect(dc).toContain('class="t-msg user"');
});

test("an origin kind that only exists on Object.prototype isn't a messaging app", () => {
  const out = html(user("hi", { kind: "constructor" } as any));
  expect(out).not.toContain("via ");
  expect(out).not.toContain("undefined");
});

test("a question's Run and Cancel only for someone who may send: not for a view-only share", async () => {
  const { SessionCtx } = await import("./sessionContext");
  const ask: Msg = { id: "n-q", role: "notice", level: "info", ts: 1, action: { kind: "confirm", text: "/ultrareview" }, parts: [{ type: "text", text: "/ultrareview costs money. Run it?" }] };
  const shown = (viewOnly: boolean) => renderToStaticMarkup(<SessionCtx.Provider value={{ runnerId: "r", sessionId: "s", viewOnly }}><Message msg={ask} /></SessionCtx.Provider>);
  expect(shown(false)).toContain(">Run<");
  expect(shown(false)).toContain(">Cancel<");
  expect(shown(true)).not.toContain(">Run<");
  expect(shown(true)).not.toContain(">Cancel<");
  expect(shown(true)).toContain("Run it?");
});

test("a failed reply whose text is its error says it once, in the error box", async () => {
  const { errorEcho } = await import("./Message");
  const limit = "You've hit your 5-hour limit · resets 7:30am (UTC)";
  // Claude Code's limit reply: the same words as text and as the error.
  const out = html({ id: "e1", role: "assistant", ts: 2, parts: [{ type: "text", text: limit }], error: limit });
  expect(out.split("hit your 5-hour limit").length - 1).toBe(1);
  expect(out).toContain('class="t-msg-error"');
  expect(out).not.toContain('class="t-text');
  // Codex's: the error alone, the same box.
  const codex = html({ id: "e2", role: "assistant", ts: 2, parts: [], error: limit });
  expect(codex.split("hit your 5-hour limit").length - 1).toBe(1);
  expect(codex).toContain('class="t-msg-error"');
  // Whitespace aside, it's the same text.
  expect(errorEcho([{ type: "text", text: `  ${limit}\n` }], limit)).toEqual({ hide: 0, box: true });
  // Only the last text counts: an earlier part and a tool after it stay.
  expect(errorEcho([{ type: "text", text: "Looking." }, { type: "text", text: limit }, { type: "tool", id: "c", name: "Bash", kind: "shell", input: {}, status: "error" }], limit)).toEqual({ hide: 1, box: true });
});

test("an error inside a longer reply shows the reply without the box; different text shows both", async () => {
  const { errorEcho } = await import("./Message");
  const err = "Overloaded";
  const longer = html({ id: "e3", role: "assistant", ts: 2, parts: [{ type: "text", text: "I stopped: Overloaded. Try again in a minute." }], error: err });
  expect(longer).toContain("Try again in a minute.");
  expect(longer).not.toContain('class="t-msg-error"');
  expect(errorEcho([{ type: "text", text: "I stopped: Overloaded." }], err)).toEqual({ box: false });
  const other = html({ id: "e4", role: "assistant", ts: 2, parts: [{ type: "text", text: "Half done." }], error: "Connection reset" });
  expect(other).toContain("Half done.");
  expect(other).toContain('class="t-text');
  expect(other).toContain('class="t-msg-error"');
  expect(other).toContain("Connection reset");
  expect(errorEcho([], "x")).toEqual({ box: true });
});

test("Tether's line about stopped subagents shows quietly over your message, not as what you typed", () => {
  const line = "[Tether: subagents stopped] The plan limit stopped these background subagents before they finished: sleeper, agent id a1.";
  const out = html(user(`${line}\n\nfix it`));
  expect(out).toContain('class="t-restore-note"');
  expect(out).toContain("The plan limit stopped these background subagents");
  expect(out).not.toContain("[Tether: subagents stopped]");
  expect(out).toContain(">fix it<");
});

test("a limit's reset shows in this computer's time zone: the box, a reply's text and notices", async () => {
  const { localizeUsageLimitRetry } = await import("../usageLimitTime");
  const ts = Date.UTC(2026, 11, 18, 21, 0);
  const limit = "You've hit your 5-hour limit · resets 1:30am (UTC)";
  // The time as this test process's zone shows it (the browser's own, in the app).
  const local = localizeUsageLimitRetry(limit, undefined, ts).split("resets ")[1]!;
  expect(local).not.toContain("(UTC)");
  const text = (out: string) => out.replace(/&#x27;/g, "'");
  // The failed turn's box (its text, the same words, hidden).
  const failed = text(html({ id: "l1", role: "assistant", ts, parts: [{ type: "text", text: limit }], error: limit }));
  expect(failed).toContain(`resets ${local}`);
  expect(failed).not.toContain("1:30am (UTC)");
  expect(failed.split("hit your 5-hour limit").length - 1).toBe(1);
  // The error inside a longer reply: the reply's text.
  const longer = text(html({ id: "l2", role: "assistant", ts, parts: [{ type: "text", text: `Stopped. ${limit}. Will pick up after.` }], error: limit }));
  expect(longer).toContain(`resets ${local}. Will pick up after.`);
  expect(longer).not.toContain('class="t-msg-error"');
  // A notice that quotes it, at any level.
  for (const level of ["error", "warning", "info"] as const) {
    const notice = text(html({ id: `l3${level}`, role: "notice", level, ts, parts: [{ type: "text", text: `Plan limit reached. ${limit}` }] }));
    expect(notice).toContain(`resets ${local}`);
  }
  // A reply that only mentions the words (code, a quote) stays as written: no error, or not its error.
  const code = `\`\`\`ts\nconst limit = "${limit}";\n\`\`\``;
  for (const msg of [
    { id: "l5", role: "assistant", ts, parts: [{ type: "text", text: code }] },
    { id: "l6", role: "assistant", ts, parts: [{ type: "text", text: code }], error: "Overloaded" },
  ] as Msg[])
    expect(text(html(msg))).toContain("1:30am (UTC)");
  // Text that doesn't parse stays as written.
  const odd = "You've hit your 5-hour limit · resets 1:30am (Mars/Olympus)";
  expect(text(html({ id: "l4", role: "assistant", ts, parts: [], error: odd }))).toContain(odd);
});

test("a move notice says its reset once: the ISO time in its words gives way to Plan resets", () => {
  const resetsAt = Date.UTC(2026, 11, 19, 1, 30);
  const out = html({
    id: "m1", role: "notice", level: "info", ts: Date.UTC(2026, 11, 18, 21, 0), resetsAt,
    parts: [{ type: "text", text: `Moved to this Codex session · Claude hit a usage limit, resets ${new Date(resetsAt).toISOString()}.` }],
  });
  expect(out).toContain("Claude hit a usage limit. Plan resets");
  expect(out).not.toContain("2026-12-19T01:30");
});

test("a failed reply whose earlier parts were left out still says its error once", () => {
  const limit = "You've hit your 5-hour limit · resets 7:30am (UTC)";
  const out = html({ id: "e5", role: "assistant", ts: 2, partsBefore: 12, parts: [{ type: "text", text: "Looking." }, { type: "text", text: limit }], error: limit });
  expect(out.split("hit your 5-hour limit").length - 1).toBe(1);
  expect(out).toContain('class="t-msg-error"');
  expect(out).toContain("Looking.");
  expect(out).toContain("12 earlier steps left out to load faster.");
});

test("a long reply shows its newest parts, Show earlier over them; a text cut to its end has its note on top", () => {
  const out = html({
    id: "a1",
    role: "assistant",
    ts: 2,
    partsBefore: 43,
    parts: [
      { type: "text", text: "still reading files" },
      { type: "text", text: "the final answer", truncated: 100_000, cutStart: true },
    ],
  });
  expect(out).toContain("43 earlier steps left out to load faster.");
  expect(out).toContain("Show earlier");
  // The note on what's left out comes before what's shown, newest last.
  expect(out.indexOf("43 earlier steps")).toBeLessThan(out.indexOf("still reading files"));
  expect(out.indexOf("The start is left out to load faster.")).toBeLessThan(out.indexOf("the final answer"));
  expect(out).not.toContain("Cut short to load faster.");
});

test("an older runner's cut (start kept, end left out) keeps its note after, with Show all", () => {
  const out = html({ id: "a1", role: "assistant", ts: 2, partsOmitted: 2, parts: [{ type: "text", text: "the start", truncated: 100_000 }] });
  expect(out.indexOf("the start")).toBeLessThan(out.indexOf("Cut short to load faster."));
  expect(out).toContain("Show all");
  expect(out).not.toContain("Show earlier");
});

test("a long notice cut to its end says its start is left out, over the text", () => {
  const out = html({ id: "n1", role: "notice", level: "info", ts: 2, parts: [{ type: "text", text: "the last lines", truncated: 100_000, cutStart: true }] });
  expect(out.indexOf("The start is left out to load faster.")).toBeLessThan(out.indexOf("the last lines"));
  expect(out).toContain("Show earlier");
});
