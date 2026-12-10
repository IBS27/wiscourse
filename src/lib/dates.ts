// Day keys are "YYYY-MM-DD" on the display clock (src/lib/time-zone.ts:
// the browser's zone unless the user overrode it). Everything that is a
// calendar day (planned day, agenda buckets) goes through these; instants
// (due dates) stay as epoch ms.
//
// No `Date` local-zone getters here: every conversion goes through the
// display zone so an override in Settings moves every date on screen.

import {
  addDaysKey,
  dayKeyIn,
  daysBetween,
  formatDayKey,
  parseDayKey,
  weekdayOfKey,
  zonedParts,
  zonedToUtc,
} from "../../convex/lib/zones";
import { displayTimeZone } from "./time-zone";

export const DAY_MS = 24 * 60 * 60 * 1000;

export function dayKey(date: Date): string {
  return dayKeyIn(date.getTime(), displayTimeZone());
}

export function dayKeyOf(ms: number): string {
  return dayKeyIn(ms, displayTimeZone());
}

/** Midnight at the start of the given day key, on the display clock. */
export function startOfDay(key: string): Date {
  return new Date(zonedToUtc(key, 0, displayTimeZone()));
}

/** The instant at `minute` past midnight on `key`, on the display clock. */
export function atMinute(key: string, minute: number): number {
  return zonedToUtc(key, minute, displayTimeZone());
}

export function addDays(key: string, days: number): string {
  return addDaysKey(key, days);
}

/** Whole days from `a` to `b`. */
export function dayDiff(a: string, b: string): number {
  return daysBetween(a, b);
}

/** 0 = Sunday. */
export function weekday(key: string): number {
  return weekdayOfKey(key);
}

/** The Sunday on or before the given day. */
export function startOfWeek(key: string): string {
  return addDays(key, -weekday(key));
}

/** The Monday on or before the given day — the teaching week. */
export function startOfMondayWeek(key: string): string {
  return addDays(key, -((weekday(key) + 6) % 7));
}

// ── Formatters ──────────────────────────────────────────────────────────────
// Direct lookup tables + cached zonedParts avoid Intl.DateTimeFormat overhead
// while matching en-US output identically across every display time zone.

const WEEKDAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const WEEKDAYS_LONG = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;
const MONTHS_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;
const MONTHS_LONG = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

function formatClockParts(hour: number, minute: number): string {
  const h12 = hour % 12 || 12;
  const mm = minute < 10 ? `0${minute}` : `${minute}`;
  return `${h12}:${mm} ${hour < 12 ? "AM" : "PM"}`;
}

/** "Fri, Aug 21" */
export function formatDay(key: string): string {
  const { year, month, day } = parseDayKey(key);
  const wd = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return `${WEEKDAYS_SHORT[wd]}, ${MONTHS_SHORT[month - 1]} ${day}`;
}

/** "Friday, August 21" */
export function formatDayLong(key: string): string {
  const { year, month, day } = parseDayKey(key);
  const wd = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return `${WEEKDAYS_LONG[wd]}, ${MONTHS_LONG[month - 1]} ${day}`;
}

/** "Friday, Aug 21" */
export function formatDayMedium(key: string): string {
  const { year, month, day } = parseDayKey(key);
  const wd = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return `${WEEKDAYS_LONG[wd]}, ${MONTHS_SHORT[month - 1]} ${day}`;
}

/** "Sun", "Mon", ... */
export function formatWeekday(key: string): string {
  return WEEKDAYS_SHORT[weekdayOfKey(key)];
}

/** "September 2026" for the month containing `key`. */
export function formatMonthYear(key: string): string {
  const { year, month } = parseDayKey(key);
  return `${MONTHS_LONG[month - 1]} ${year}`;
}

/** "Aug 21" — an instant, not a day key; the one month-day label. */
export function formatMonthDay(ms: number): string {
  const p = zonedParts(ms, displayTimeZone());
  return `${MONTHS_SHORT[p.month - 1]} ${p.day}`;
}

/** "Aug 21", carrying the year once the date is from another one. */
export function formatMonthDayYear(ms: number, now: number = Date.now()): string {
  const zone = displayTimeZone();
  const p = zonedParts(ms, zone);
  const nowP = zonedParts(now, zone);
  return p.year === nowP.year
    ? `${MONTHS_SHORT[p.month - 1]} ${p.day}`
    : `${MONTHS_SHORT[p.month - 1]} ${p.day}, ${p.year}`;
}

/** "Aug 10 – 14", or "Aug 31 – Sep 4" across a month boundary. */
export function formatWeekRange(mondayKey: string, length = 5): string {
  const start = parseDayKey(mondayKey);
  const endKey = addDays(mondayKey, length - 1);
  const end = parseDayKey(endKey);
  const tail =
    start.year === end.year && start.month === end.month
      ? `${end.day}`
      : `${MONTHS_SHORT[end.month - 1]} ${end.day}`;
  return `${MONTHS_SHORT[start.month - 1]} ${start.day} – ${tail}`;
}

/** "Fri Aug 21" */
export function formatDayShort(key: string): string {
  const { year, month, day } = parseDayKey(key);
  const wd = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return `${WEEKDAYS_SHORT[wd]} ${MONTHS_SHORT[month - 1]} ${day}`;
}

/** "11:59 PM" */
export function formatTime(ms: number): string {
  const p = zonedParts(ms, displayTimeZone());
  return formatClockParts(p.hour, p.minute);
}

/**
 * Due-time label relative to `todayKey`: "11:59 PM" if on the reference
 * day, "Wed, 11:59 PM" within the week, "Mon Aug 24, 11:59 PM" beyond.
 */
export function formatDueRelative(ms: number, todayKey: string): string {
  const p = zonedParts(ms, displayTimeZone());
  const time = formatClockParts(p.hour, p.minute);
  const key = formatDayKey(p.year, p.month, p.day);
  if (key === todayKey) return time;
  const diff = dayDiff(todayKey, key);
  if (diff > 0 && diff < 7) return `${WEEKDAYS_SHORT[p.weekday]}, ${time}`;
  return `${WEEKDAYS_SHORT[p.weekday]} ${MONTHS_SHORT[p.month - 1]} ${p.day}, ${time}`;
}

/** Compact `formatDueRelative` for phones: "9:00 PM", "Wed 9:00 PM", "Oct 21, 9:00 PM". */
export function formatDueCompact(ms: number, todayKey: string): string {
  const p = zonedParts(ms, displayTimeZone());
  const time = formatClockParts(p.hour, p.minute);
  const key = formatDayKey(p.year, p.month, p.day);
  if (key === todayKey) return time;
  const diff = dayDiff(todayKey, key);
  if (diff > 0 && diff < 7) return `${WEEKDAYS_SHORT[p.weekday]} ${time}`;
  return `${MONTHS_SHORT[p.month - 1]} ${p.day}, ${time}`;
}

/** Planned-day label: "today", "tomorrow", "Sun", "Sun Aug 23". */
export function formatPlannedRelative(key: string, todayKey: string): string {
  if (key === todayKey) return "today";
  const diff = dayDiff(todayKey, key);
  if (diff === 1) return "tomorrow";
  if (diff > 0 && diff < 7) return formatWeekday(key);
  return formatDayShort(key);
}

/** "2h", "Thu", "Aug 3" — for feed timestamps. */
export function formatAgo(ms: number, now: number = Date.now()): string {
  const diff = now - ms;
  if (diff < 60_000) return "now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < DAY_MS) return `${Math.floor(diff / 3_600_000)}h`;
  const p = zonedParts(ms, displayTimeZone());
  if (diff < 7 * DAY_MS) return WEEKDAYS_SHORT[p.weekday];
  return `${MONTHS_SHORT[p.month - 1]} ${p.day}`;
}

/** "2 days late" / "1 day late" / "3 hours late". */
export function formatLate(dueAt: number, now: number = Date.now()): string {
  const diff = now - dueAt;
  const days = Math.floor(diff / DAY_MS);
  if (days >= 1) return `${days} day${days === 1 ? "" : "s"} late`;
  const hours = Math.floor(diff / 3_600_000);
  if (hours >= 1) return `${hours} hour${hours === 1 ? "" : "s"} late`;
  return "just past due";
}

/** Compact `formatLate` for tight rows: "15d late", "4h late". */
export function formatLateShort(dueAt: number, now: number = Date.now()): string {
  const diff = now - dueAt;
  const days = Math.floor(diff / DAY_MS);
  if (days >= 1) return `${days}d late`;
  const hours = Math.floor(diff / 3_600_000);
  if (hours >= 1) return `${hours}h late`;
  return "Past due";
}

/** "2 minutes ago", "just now", "3 hours ago". */
export function formatSince(ms: number, now: number = Date.now()): string {
  const diff = now - ms;
  if (diff < 60_000) return "just now";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}
