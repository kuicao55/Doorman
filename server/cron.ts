/**
 * Cron parsing and "next match" search with the same semantics as Paseo's built-in schedules.
 *
 * Five fields: minute, hour, day of month, month, day of week. Each field accepts `*`, `a-b`,
 * `* /n`, `a-b/n`, comma lists, and single numbers. `n/step` without a base, seconds, names
 * (`jan`, `mon`), and `L` / `#` / `W` are rejected. The day field matches in an IANA time zone
 * through `Intl.DateTimeFormat`, so DST transitions work without offset arithmetic.
 */

import type { DailyWindow } from "../shared/contracts";

export class CronError extends Error {}

interface FieldRange {
  label: string;
  min: number;
  max: number;
}

/** Values are inclusive. Day of week is 0 (Sunday) through 6 (Saturday). */
const RANGES: Record<"minute" | "hour" | "dayOfMonth" | "month" | "dayOfWeek", FieldRange> = {
  minute: { label: "minute", min: 0, max: 59 },
  hour: { label: "hour", min: 0, max: 23 },
  dayOfMonth: { label: "day of month", min: 1, max: 31 },
  month: { label: "month", min: 1, max: 12 },
  dayOfWeek: { label: "day of week", min: 0, max: 6 },
};

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  /** The field does not cover its whole range. Used for the day OR rule. */
  domIsRestricted: boolean;
  dowIsRestricted: boolean;
}

interface ParsedField {
  values: Set<number>;
  isRestricted: boolean;
}

function parseField(text: string, range: FieldRange): ParsedField {
  if (text !== "*" && /[A-Za-z]/u.test(text)) {
    throw new CronError(`${range.label}: names are not supported, use numbers`);
  }
  const parts = text.split(",");
  if (parts.length === 0 || parts.some((part) => part.length === 0)) {
    throw new CronError(`${range.label}: empty list item`);
  }
  const values = new Set<number>();
  for (const part of parts) {
    const match = /^(\*|\d{1,2}-\d{1,2}|\d{1,2})(?:\/(\d{1,3}))?$/u.exec(part);
    if (!match) {
      throw new CronError(`${range.label}: "${part}" is not a supported value`);
    }
    const base = match[1] ?? "";
    const stepText = match[2];
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) {
      throw new CronError(`${range.label}: step must be a positive number`);
    }
    let start: number;
    let end: number;
    if (base === "*") {
      start = range.min;
      end = range.max;
    } else if (base.includes("-")) {
      const [left = "0", right = "0"] = base.split("-");
      start = Number(left);
      end = Number(right);
    } else {
      if (stepText !== undefined) {
        throw new CronError(`${range.label}: "${part}" needs a base before /step`);
      }
      start = Number(base);
      end = start;
    }
    if (start < range.min || end > range.max || start > end) {
      throw new CronError(`${range.label}: ${base} is outside ${range.min}-${range.max}`);
    }
    for (let value = start; value <= end; value += step) {
      values.add(value);
    }
  }
  return { values, isRestricted: values.size < range.max - range.min + 1 };
}

/** Parses a five-field expression. Throws `CronError` on anything outside the supported subset. */
export function parseCron(expression: string): ParsedCron {
  const fields = expression.trim().split(/\s+/u);
  if (fields.length !== 5) {
    throw new CronError(`expected 5 fields, got ${fields.length}`);
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  const parsedMinute = parseField(minute, RANGES.minute);
  const parsedHour = parseField(hour, RANGES.hour);
  const parsedDom = parseField(dayOfMonth, RANGES.dayOfMonth);
  const parsedMonth = parseField(month, RANGES.month);
  const parsedDow = parseField(dayOfWeek, RANGES.dayOfWeek);
  return {
    minutes: parsedMinute.values,
    hours: parsedHour.values,
    daysOfMonth: parsedDom.values,
    months: parsedMonth.values,
    daysOfWeek: parsedDow.values,
    domIsRestricted: parsedDom.isRestricted,
    dowIsRestricted: parsedDow.isRestricted,
  };
}

/** Returns null when the expression is valid, or a human-readable error. */
export function validateCron(expression: string): string | null {
  try {
    parseCron(expression);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0 = Sunday */
  weekday: number;
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const existing = formatters.get(timeZone);
  if (existing) return existing;
  let created: Intl.DateTimeFormat;
  try {
    created = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
      hourCycle: "h23",
    });
  } catch {
    throw new CronError(`unknown time zone "${timeZone}"`);
  }
  formatters.set(timeZone, created);
  return created;
}

function localParts(date: Date, timeZone: string): LocalParts {
  const parts = formatterFor(timeZone).formatToParts(date);
  const read = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const weekday = WEEKDAYS[read("weekday")];
  return {
    year: Number(read("year")),
    month: Number(read("month")),
    day: Number(read("day")),
    hour: Number(read("hour")),
    minute: Number(read("minute")),
    weekday: weekday === undefined ? 0 : weekday,
  };
}

function ceilToMinute(date: Date): number {
  const minute = 60_000;
  return Math.floor(date.getTime() / minute) * minute + minute;
}

/** The next local hour boundary at or after `time` (always at least one minute ahead). */
function nextHourStart(time: number, parts: LocalParts): number {
  const minutes = parts.minute === 0 ? 60 : 60 - parts.minute;
  return time + minutes * 60_000;
}

/**
 * The start of the next local day after `time`.
 *
 * Adding 24 hours crosses a DST change by an hour, so correct the landing time back to 00:00
 * of the local date it reached. Ordinary days need no correction.
 */
function nextDayStart(time: number, timeZone: string): number {
  let next = time + 24 * 60 * 60_000;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const parts = localParts(new Date(next), timeZone);
    if (parts.hour === 0 && parts.minute === 0) return next;
    const minutesBack = parts.hour * 60 + parts.minute;
    next -= minutesBack * 60_000;
  }
  return next;
}

function dayMatches(parts: LocalParts, cron: ParsedCron): boolean {
  const dom = cron.daysOfMonth.has(parts.day);
  const dow = cron.daysOfWeek.has(parts.weekday);
  // When both are restricted, cron treats them as "either"; if either is a wildcard, "both".
  return cron.domIsRestricted && cron.dowIsRestricted ? dom || dow : dom && dow;
}

/** The first matching minute strictly after `from`, or null when none is found within 5 years. */
export function nextCronTime(expression: string, from: Date, timeZone: string): Date | null {
  const cron = parseCron(expression);
  // Validate the zone before scanning even if the first candidate never needs it.
  formatterFor(timeZone);
  let time = ceilToMinute(from);
  let daysSeen = 0;
  const maxDays = 366 * 5;
  while (daysSeen <= maxDays) {
    const parts = localParts(new Date(time), timeZone);
    if (!cron.months.has(parts.month) || !dayMatches(parts, cron)) {
      daysSeen += 1;
      time = nextDayStart(time, timeZone);
      continue;
    }
    if (!cron.hours.has(parts.hour)) {
      time = nextHourStart(time, parts);
      continue;
    }
    if (!cron.minutes.has(parts.minute)) {
      time += 60_000;
      continue;
    }
    return new Date(time);
  }
  return null;
}

/** The next run for a fixed interval, kept aligned to the previous due time when possible. */
export function nextEveryTime(everyMs: number, previousDue: number, now: number): number {
  const interval = Math.max(1_000, Math.trunc(everyMs));
  let next = previousDue + interval;
  if (next > now) return next;
  const missed = Math.floor((now - next) / interval) + 1;
  next += missed * interval;
  return next;
}

/* --------------------------------------------------------------------------------------------
 * Daily run window
 * ------------------------------------------------------------------------------------------ */

/** Local wall-clock minute of the day, 0 = 00:00. */
export function minuteOfDay(date: Date, timeZone: string): number {
  const parts = localParts(date, timeZone);
  return parts.hour * 60 + parts.minute;
}

/** Whether `minute` is inside the window. Both ends are inclusive; start > end crosses midnight. */
export function inDailyWindow(minute: number, window: DailyWindow): boolean {
  return window.startMinute <= window.endMinute
    ? minute >= window.startMinute && minute <= window.endMinute
    : minute >= window.startMinute || minute <= window.endMinute;
}

/**
 * The first moment at or after `time` whose local wall clock equals the window's start.
 *
 * Scanning minute by minute is intentional: it follows Intl's local clock through DST instead
 * of computing an offset. A start that does not exist because of a spring-forward gap lands on
 * the next day's start; that is better than running at a guessed hour.
 */
export function nextWindowStart(time: number, window: DailyWindow, timeZone: string): number {
  let cursor = ceilToMinute(new Date(time));
  for (let step = 0; step <= 2 * 24 * 60; step += 1) {
    const parts = localParts(new Date(cursor), timeZone);
    if (parts.hour * 60 + parts.minute === window.startMinute) return cursor;
    cursor += 60_000;
  }
  return cursor;
}

/** Cron inside a daily window. A window that can never contain a match yields null. */
export function nextCronTimeInWindow(
  expression: string,
  from: Date,
  timeZone: string,
  window: DailyWindow | null,
): Date | null {
  if (!window) return nextCronTime(expression, from, timeZone);
  let cursor = from;
  for (let guard = 0; guard < 16; guard += 1) {
    const match = nextCronTime(expression, cursor, timeZone);
    if (!match) return null;
    if (inDailyWindow(minuteOfDay(match, timeZone), window)) return match;
    // The match is outside the window; restart the search at the next window opening.
    const start = nextWindowStart(match.getTime() + 60_000, window, timeZone);
    const searchFrom = start - 60_000;
    if (searchFrom <= cursor.getTime()) return null;
    cursor = new Date(searchFrom);
  }
  return null;
}

/** A fixed interval inside a daily window; each day restarts the cadence at the window start. */
export function nextEveryTimeInWindow(
  everyMs: number,
  previousDue: number,
  now: number,
  timeZone: string,
  window: DailyWindow | null,
): number {
  const next = nextEveryTime(everyMs, previousDue, now);
  if (!window) return next;
  if (inDailyWindow(minuteOfDay(new Date(next), timeZone), window)) return next;
  return nextWindowStart(next, window, timeZone);
}