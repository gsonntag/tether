import { expect, test } from "bun:test";
import { localizeUsageLimitRetry } from "./usageLimitTime";

// ICU versions differ: "Oct 31, 2026, 7:33 PM" (Chromium, Linux) or "Oct 31, 2026 at 7:33 PM"
// (macOS's own ICU, which Bun uses there). Compared in the first form.
const localize = (...a: Parameters<typeof localizeUsageLimitRetry>) => localizeUsageLimitRetry(...a).replace(/(\d{4}) at (\d)/g, "$1, $2");

const message = "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 1st, 2026 2:33 AM.";

test("localizes a retry instant across the UTC date boundary", () => {
  expect(localize(message, "America/Los_Angeles")).toBe(
    "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Oct 31, 2026, 7:33 PM PDT.",
  );
});

test("uses the timezone offset and label in effect at the retry instant across DST", () => {
  const afterFallback = message.replace("2:33 AM", "6:33 AM");
  expect(localize(afterFallback, "America/New_York")).toContain("Nov 1, 2026, 1:33 AM EST");
});

test("leaves normal text and usage errors without a retry date unchanged", () => {
  const ordinary = "Please retry at Nov 1st, 2026 2:33 AM.";
  const noDate = "You’ve hit your usage limit. Upgrade to Pro.";
  expect(localize(ordinary, "America/Los_Angeles")).toBe(ordinary);
  expect(localize(noDate, "America/Los_Angeles")).toBe(noDate);
});

test("a retry time without a date is the next such UTC time after the message", () => {
  const timeOnly = message.replace("Nov 1st, 2026 2:33 AM", "3:56 AM");
  const at = Date.UTC(2026, 10, 1, 1, 15);
  expect(localize(timeOnly, "America/Los_Angeles", at)).toContain("try again at Oct 31, 2026, 8:56 PM PDT.");
  // Past that time today: it means tomorrow.
  expect(localize(timeOnly, "UTC", Date.UTC(2026, 10, 1, 5, 0))).toContain("try again at Nov 2, 2026, 3:56 AM UTC.");
  // With no anchor it stays as written, and the timestamp isn't invented.
  expect(localize(timeOnly, "America/Los_Angeles")).toBe(timeOnly);
});

// Claude Code's form: a wall time in the zone in parentheses. Shown in the viewer's zone, "6:30 PM"
// today, else with the date ("Plan resets" style). ICU may put a narrow space before AM/PM.
const claude = (text: string, timeZone: string, at: number | undefined, now = at ?? 0) =>
  localizeUsageLimitRetry(text, timeZone, at, { now, locale: "en-US" }).replace(/[\u202f\u00a0]/g, " ").replace(/(\d{4}) at (\d)/g, "$1, $2");
const DEC18_21Z = Date.UTC(2026, 11, 18, 21, 0);

test("Claude's UTC reset in another zone: the time alone when it's today there", () => {
  const limit = "You've hit your 5-hour limit · resets 1:30am (UTC)";
  // 1:30am UTC after Dec 18 21:00Z is Dec 19 01:30Z: 5:30 PM on Dec 18 in Los Angeles.
  expect(claude(limit, "America/Los_Angeles", DEC18_21Z)).toBe("You've hit your 5-hour limit · resets 5:30 PM");
  // Viewed on another day: with the date.
  expect(claude(limit, "America/Los_Angeles", DEC18_21Z, Date.UTC(2026, 11, 25, 20, 0))).toBe("You've hit your 5-hour limit · resets Dec 18, 5:30 PM");
  // Today in UTC too, but tomorrow there.
  expect(claude(limit, "UTC", DEC18_21Z)).toBe("You've hit your 5-hour limit · resets Dec 19, 1:30 AM");
});

test("the next occurrence is after the message's time, not now", () => {
  const limit = "You've hit your session limit · resets 8:40am (UTC)";
  // Written at 05:00Z: today's 8:40. Written at 09:00Z: tomorrow's. Seen a week later, either way.
  const later = Date.UTC(2026, 11, 25, 12, 0);
  expect(claude(limit, "UTC", Date.UTC(2026, 11, 18, 5, 0), later)).toContain("resets Dec 18, 8:40 AM");
  expect(claude(limit, "UTC", Date.UTC(2026, 11, 18, 9, 0), later)).toContain("resets Dec 19, 8:40 AM");
  // The written minute is cut: a reset under a minute away still means today.
  expect(claude(limit, "UTC", Date.UTC(2026, 11, 18, 8, 40, 30))).toContain("resets 8:40 AM");
  // Rolls over the month and year.
  expect(claude(limit, "UTC", Date.UTC(2026, 11, 31, 10, 0))).toContain("resets Jan 1, 2027, 8:40 AM");
});

test("an IANA zone in parentheses is the zone the time is in", () => {
  const limit = "You've hit your limit · resets 11:30pm (America/Chicago)";
  const at = Date.UTC(2026, 11, 18, 18, 0); // noon in Chicago
  // 11:30pm CST Dec 18 = Dec 19 05:30Z.
  expect(claude(limit, "UTC", at)).toBe("You've hit your limit · resets Dec 19, 5:30 AM");
  expect(claude(limit, "America/Chicago", at)).toBe("You've hit your limit · resets 11:30 PM");
  expect(claude(limit, "Asia/Kolkata", at)).toBe("You've hit your limit · resets Dec 19, 11:00 AM");
});

test("hours without minutes, midnight and noon", () => {
  const at = Date.UTC(2026, 11, 18, 10, 0);
  expect(claude("You've hit your weekly limit · resets 6pm (UTC)", "America/New_York", at)).toBe("You've hit your weekly limit · resets 1:00 PM");
  expect(claude("You've hit your 5-hour limit · resets 12am (UTC)", "UTC", at)).toContain("resets Dec 19, 12:00 AM");
  expect(claude("You've hit your 5-hour limit · resets 12pm (UTC)", "UTC", at)).toContain("resets 12:00 PM");
  expect(claude("You've hit your 5-hour limit · resets 12:15am (UTC)", "UTC", at)).toContain("resets Dec 19, 12:15 AM");
  // Upper case, with ICU's narrow space.
  expect(claude("You've hit your 5-hour limit · resets 1:30\u202fPM (UTC)", "UTC", at)).toContain("resets 1:30 PM");
});

test("the zone's own DST offset on the reset's day", () => {
  // US DST ends Nov 1 2026: 3am in New York that day is EST (08:00Z), not EDT.
  expect(claude("You've hit your 5-hour limit · resets 3am (America/New_York)", "UTC", Date.UTC(2026, 10, 1, 4, 0))).toContain("resets 8:00 AM");
  // And starts Mar 8 2026: 4am in Los Angeles that day is PDT (11:00Z).
  expect(claude("You've hit your 5-hour limit · resets 4am (America/Los_Angeles)", "UTC", Date.UTC(2026, 2, 8, 8, 0))).toContain("resets 11:00 AM");
  // Viewer across DST: a UTC reset shown in London's summer time.
  expect(claude("You've hit your 5-hour limit · resets 1:30pm (UTC)", "Europe/London", Date.UTC(2026, 5, 1, 9, 0))).toContain("resets 2:30 PM");
});

test("a reset with its date, with or without the year", () => {
  const at = Date.UTC(2026, 11, 18, 10, 0);
  expect(claude("You've hit your weekly limit · resets Dec 24, 3:15pm (UTC)", "America/Los_Angeles", at)).toBe("You've hit your weekly limit · resets Dec 24, 7:15 AM");
  expect(claude("You've hit your weekly limit · resets Dec 24 at 3pm (UTC)", "UTC", at)).toContain("resets Dec 24, 3:00 PM");
  expect(claude("You've hit your weekly limit · resets Jan 2, 2027, 3pm (UTC)", "UTC", at)).toContain("resets Jan 2, 2027, 3:00 PM");
  // A date without the year is its next one after the message: next year's here.
  expect(claude("You've hit your weekly limit · resets Jan 2, 3pm (UTC)", "UTC", Date.UTC(2026, 11, 30, 10, 0))).toContain("resets Jan 2, 2027, 3:00 PM");
  // An old message's dated reset stays in its own year.
  expect(claude("You've hit your weekly limit · resets Jan 2, 3pm (UTC)", "UTC", Date.UTC(2026, 0, 1), Date.UTC(2026, 11, 18))).toContain("resets Jan 2, 3:00 PM");
});

test("older Claude Code's wording", () => {
  const old = "Claude usage limit reached. Your limit will reset at 5pm (America/Chicago).";
  expect(claude(old, "America/New_York", Date.UTC(2026, 11, 18, 15, 0))).toBe("Claude usage limit reached. Your limit will reset at 6:00 PM.");
});

test("anything that doesn't parse stays as written", () => {
  const at = Date.UTC(2026, 11, 18, 10, 0);
  for (const text of [
    "You've hit your 5-hour limit · resets 1:30am (Mars/Olympus)", // a zone Intl doesn't know
    "You've hit your 5-hour limit · resets 1:30am", // no zone: which one is unknown
    "You've hit your 5-hour limit · resets 13:30pm (UTC)",
    "You've hit your 5-hour limit · resets 1:75am (UTC)",
    "You've hit your weekly limit · resets Feb 30, 3pm (UTC)",
    "The cache resets 1:30am (UTC) every night.", // not a limit
    "The rate limit resets 3am (UTC) daily, see docs.", // prose about a limit, not Claude Code's words
    "Hit the limit. resets 10am (EST)",
    "You've hit your 5-hour limit",
  ])
    expect(claude(text, "America/Los_Angeles", at)).toBe(text);
  // A time without a date needs the message's time.
  const limit = "You've hit your 5-hour limit · resets 1:30am (UTC)";
  expect(localizeUsageLimitRetry(limit, "America/Los_Angeles")).toBe(limit);
  expect(localizeUsageLimitRetry("You've hit your weekly limit · resets Dec 24, 3pm (UTC)", "UTC")).toBe("You've hit your weekly limit · resets Dec 24, 3pm (UTC)");
});

test("the move notice's UTC ISO reset: dropped when resetsAt says it, else local", () => {
  const resetsAt = Date.UTC(2026, 11, 19, 1, 30);
  const text = `Moved to this Codex session · Claude hit a usage limit, resets ${new Date(resetsAt).toISOString()}.`;
  const opts = { now: DEC18_21Z, locale: "en-US" };
  expect(localizeUsageLimitRetry(text, "America/Los_Angeles", DEC18_21Z, { ...opts, resetsAt })).toBe("Moved to this Codex session · Claude hit a usage limit.");
  expect(localizeUsageLimitRetry(text, "America/Los_Angeles", DEC18_21Z, { ...opts, resetsAt: resetsAt + 3_600_000 }).replace(/[\u202f\u00a0]/g, " ")).toBe("Moved to this Codex session · Claude hit a usage limit, resets 5:30 PM.");
  // Only that notice, which always carries resetsAt: other text keeps an ISO time.
  expect(localizeUsageLimitRetry(text, "America/Los_Angeles", DEC18_21Z, opts)).toBe(text);
});
