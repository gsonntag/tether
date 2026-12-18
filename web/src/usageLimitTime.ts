/** Localize the reset or retry instant in a harness's usage-limit text, for display only (SPEC §10). */
const usageLimitPrefix = /^You[’']ve hit your usage limit\./;
const retryDate = /\btry again at ([A-Z][a-z]{2}) (\d{1,2})(?:st|nd|rd|th), (\d{4}) (\d{1,2}):(\d{2}) (AM|PM)\b/;
const retryTime = /\btry again at (\d{1,2}):(\d{2}) (AM|PM)\b/;
const months: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};

/**
 * Converts only the known usage-limit retry timestamp from its UTC display form. Returns all
 * other text byte-for-byte unchanged. `timeZone` is exposed to make timezone behavior testable;
 * callers should omit it so the browser's local timezone is used. The provider drops the date when
 * the retry is within a day: `at` (when the message was made) anchors that form to the next such
 * UTC time; without it the text is left alone rather than guessing a date.
 */
export function localizeUsageLimitRetry(
  text: string,
  timeZone?: string,
  at?: number,
  more: { now?: number; locale?: string; resetsAt?: number } = {},
): string {
  return localizeIsoReset(localizeClaudeReset(localizeCodexRetry(text, timeZone, at), timeZone, at, more), timeZone, more);
}

function localizeCodexRetry(text: string, timeZone?: string, at?: number): string {
  if (!usageLimitPrefix.test(text)) return text;
  const show = (instant: Date, whole: string) => {
    try {
      const options: Intl.DateTimeFormatOptions = {
        month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
      };
      if (timeZone) options.timeZone = timeZone;
      return `try again at ${new Intl.DateTimeFormat("en-US", options).format(instant)}`;
    } catch {
      return whole;
    }
  };
  const timeOnly = at === undefined ? text : text.replace(retryTime, (whole, hourText: string, minute: string, meridiem: string) => {
    const hour12 = Number(hourText);
    const minuteNumber = Number(minute);
    if (hour12 < 1 || hour12 > 12 || minuteNumber > 59) return whole;
    const instant = new Date(at);
    instant.setUTCHours((hour12 % 12) + (meridiem === "PM" ? 12 : 0), minuteNumber, 0, 0);
    if (instant.getTime() < at) instant.setUTCDate(instant.getUTCDate() + 1);
    return show(instant, whole);
  });
  return timeOnly.replace(retryDate, (whole, month: string, dayText: string, yearText: string, hourText: string, minute: string, meridiem: string) => {
    const monthIndex = months[month];
    if (monthIndex === undefined) return whole;
    const year = Number(yearText);
    const day = Number(dayText);
    const hour12 = Number(hourText);
    const minuteNumber = Number(minute);
    if (hour12 < 1 || hour12 > 12 || minuteNumber > 59) return whole;
    const hour = (hour12 % 12) + (meridiem === "PM" ? 12 : 0);
    // The provider emits UTC. Validate components so malformed dates stay untouched.
    const instant = new Date(Date.UTC(year, monthIndex, day, hour, minuteNumber));
    if (instant.getUTCFullYear() !== year || instant.getUTCMonth() !== monthIndex || instant.getUTCDate() !== day) return whole;
    return show(instant, whole);
  });
}

/**
 * Claude Code's limit texts give the reset as a wall time in the zone in parentheses (the time zone
 * of the computer it ran on): "You've hit your 5-hour limit · resets 1:30am (UTC)", "· resets 6pm
 * (America/Chicago)", with the date when it's more than a day off ("resets Dec 19, 3:15pm (UTC)",
 * with the year when it isn't this one), and older versions' "Your limit will reset at 5pm (…)".
 */
const claudeReset =
  /(You[’']ve hit your [^\n·∙•]{0,40}?limit ?[·∙•] ?resets |\blimit reached\. Your limit will reset at )(?:(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2})(?:, (\d{4}))?(?:,| at) )?(\d{1,2})(?::(\d{2}))?[ \u00a0\u202f]?([AaPp][Mm]) \(([A-Za-z][\w+\-/]*)\)/g;
/** The written minute is cut, not rounded: a reset under a minute off can read just before the message, and is still that day's. */
const SLACK_MS = 2 * 60_000;

/** A time zone's wall clock at an instant. Throws on a zone Intl doesn't know. */
const wallFormats = new Map<string, Intl.DateTimeFormat>();
function wallAt(ms: number, timeZone: string) {
  const p: Record<string, number> = {};
  let f = wallFormats.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
    });
    wallFormats.set(timeZone, f);
  }
  for (const x of f.formatToParts(ms)) if (x.type !== "literal") p[x.type] = Number(x.value);
  return { year: p.year!, month: p.month! - 1, day: p.day!, hour: p.hour! % 24, minute: p.minute!, second: p.second! };
}

/** The instant a wall time in `timeZone` names (Intl's offsets, so DST is the zone's own; day overflow rolls on). */
function fromWall(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
  const guess = Date.UTC(year, month, day, hour, minute);
  const offset = (ms: number) => {
    const w = wallAt(ms, timeZone);
    return Date.UTC(w.year, w.month, w.day, w.hour, w.minute, w.second) - Math.floor(ms / 1000) * 1000;
  };
  const first = guess - offset(guess);
  return guess - offset(first);
}

/** "6:30 PM" today (the viewer's day), else "Dec 19, 6:30 PM", with the year when it isn't this one: as "Plan resets". */
function shownReset(ms: number, now: number, timeZone?: string, locale?: string): string {
  const day = (x: number) => new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric" }).format(x);
  const year = (x: number) => new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric" }).format(x);
  const options: Intl.DateTimeFormatOptions = day(ms) === day(now)
    ? { hour: "numeric", minute: "2-digit" }
    : { month: "short", day: "numeric", ...(year(ms) !== year(now) ? { year: "numeric" } : {}), hour: "numeric", minute: "2-digit" };
  return new Intl.DateTimeFormat(locale, { ...options, timeZone }).format(ms);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Claude's reset in the viewer's time zone. A time without a date is its next occurrence after the
 * message was made (`at`), and a date without a year that date's next occurrence, so an old message
 * keeps its own reset. Without `at` (where one is needed), or on anything that doesn't parse, the
 * text stays as written.
 */
function localizeClaudeReset(text: string, timeZone: string | undefined, at: number | undefined, more: { now?: number; locale?: string }): string {
  if (!text.includes("reset")) return text;
  return text.replace(claudeReset, (whole, lead: string, month: string | undefined, dayText: string | undefined, yearText: string | undefined, hourText: string, minuteText: string | undefined, meridiem: string, zone: string) => {
    const hour12 = Number(hourText);
    const minute = Number(minuteText ?? 0);
    if (hour12 < 1 || hour12 > 12 || minute > 59) return whole;
    const hour = (hour12 % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0);
    try {
      let instant: number | undefined;
      if (month === undefined) {
        if (at === undefined) return whole;
        const w = wallAt(at, zone);
        instant = fromWall(w.year, w.month, w.day, hour, minute, zone);
        if (instant < at - SLACK_MS) instant = fromWall(w.year, w.month, w.day + 1, hour, minute, zone);
      } else {
        const monthIndex = MONTHS.indexOf(month);
        const day = Number(dayText);
        if (yearText === undefined && at === undefined) return whole;
        const thisYear = yearText === undefined ? wallAt(at!, zone).year : Number(yearText);
        for (const year of yearText === undefined ? [thisYear, thisYear + 1] : [thisYear]) {
          if (new Date(Date.UTC(year, monthIndex, day)).getUTCDate() !== day) continue;
          const t = fromWall(year, monthIndex, day, hour, minute, zone);
          if (yearText !== undefined || t >= at! - SLACK_MS) {
            instant = t;
            break;
          }
        }
      }
      if (instant === undefined || !Number.isFinite(instant)) return whole;
      return `${lead}${shownReset(instant, more.now ?? Date.now(), timeZone, more.locale)}`;
    } catch {
      return whole;
    }
  });
}

/**
 * Tether's own move notice writes the reset as UTC ISO ("… hit a usage limit, resets
 * 2026-12-18T01:30:00.000Z.") and carries it as `resetsAt`, shown as "Plan resets …": the same
 * instant is dropped from the words; another one is shown as local time. Text without `resetsAt`
 * is left alone.
 */
const isoReset = /, resets (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)/g;
function localizeIsoReset(text: string, timeZone: string | undefined, more: { now?: number; locale?: string; resetsAt?: number }): string {
  // Only that notice wrote it, and always with resetsAt.
  if (more.resetsAt === undefined || !text.includes(", resets ")) return text;
  return text.replace(isoReset, (whole, iso: string) => {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return whole;
    if (more.resetsAt !== undefined && Math.abs(more.resetsAt - ms) < 1000) return "";
    try {
      return `, resets ${shownReset(ms, more.now ?? Date.now(), timeZone, more.locale)}`;
    } catch {
      return whole;
    }
  });
}
