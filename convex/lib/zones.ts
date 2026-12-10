// Time-zone arithmetic without a library. Shared by the client (display
// zone override), the meeting expander and the ICS feed, so it must run in
// the browser, Node (tests) and the Convex runtime — Intl only, no Date
// local-zone getters.
//
// Day keys are "YYYY-MM-DD"; minutes are minutes past midnight on that
// day's clock in the zone in question.

/** Where the campus clock ticks. Class meetings are entered in this zone. */
export const CAMPUS_TIME_ZONE = "America/Chicago";

export interface ZonedParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  weekday: number; // 0 = Sunday
  hour: number;
  minute: number;
  second: number;
}

const DAY_MS = 86_400_000;
const BLOCK_DAYS = 14;
const BLOCK_MS = BLOCK_DAYS * DAY_MS;
const MAX_SPANS_PER_ZONE = 256;
const MAX_DAYKEY_CACHE = 2048;

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const TWO_DIGITS: readonly string[] = Array.from({ length: 60 }, (_, i) =>
  i < 10 ? `0${i}` : `${i}`,
);

const partsFormatters = new Map<string, Intl.DateTimeFormat>();

interface OffsetSpan {
  start: number; // inclusive UTC ms
  end: number; // exclusive UTC ms
  offset: number | null; // constant UTC offset in ms, or null on a DST transition UTC day
}

const zoneSpans = new Map<string, OffsetSpan[]>();

// 2-slot MRU cache: handles oscillating across two DST seasons (e.g. CDT <-> CST)
// with zero Map lookups or binary searches.
let mruTz1 = "";
let mruStart1 = 0;
let mruEnd1 = -Infinity;
let mruOffset1: number | null = null;
let mruTz2 = "";
let mruStart2 = 0;
let mruEnd2 = -Infinity;
let mruOffset2: number | null = null;

// Last decoded civil date cache: avoids repeating Hinnant division math for timestamps on the same day.
let lastCivilDay = NaN;
let lastCivilYear = 0;
let lastCivilMonth = 0;
let lastCivilDate = 0;
let lastCivilWeekday = 0;

// Bounded epochDay -> "YYYY-MM-DD" cache + 1-slot MRU.
const epochDayKeyCache = new Map<number, string>();
let lastEpochDay = NaN;
let lastEpochKey = "";

// ── Howard Hinnant pure integer civil-date arithmetic (zero Date allocations) ──

/** Days since 1970-01-01 (UTC epoch day). */
export function daysFromCivil(year: number, month: number, day: number): number {
  const yr = month <= 2 ? year - 1 : year;
  const era = Math.floor(yr / 400);
  const yoe = yr - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/** Inverse of `daysFromCivil`: UTC epoch day -> { year, month (1..12), day (1..31) }. */
export function civilFromDays(z: number): { year: number; month: number; day: number } {
  const shifted = z + 719468;
  const era = Math.floor(shifted / 146097);
  const doe = shifted - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  const year = y + (month <= 2 ? 1 : 0);
  return { year, month, day };
}

/** 0 = Sunday. */
export function weekdayOfEpochDay(epochDay: number): number {
  const r = (epochDay + 4) % 7;
  return r < 0 ? r + 7 : r;
}

export function formatDayKey(year: number, month: number, day: number): string {
  return `${year}-${TWO_DIGITS[month] ?? (month < 10 ? `0${month}` : `${month}`)}-${TWO_DIGITS[day] ?? (day < 10 ? `0${day}` : `${day}`)}`;
}

export function parseDayKey(key: string): { year: number; month: number; day: number } {
  if (key.length === 10 && key.charCodeAt(4) === 45 && key.charCodeAt(7) === 45) {
    return {
      year:
        (key.charCodeAt(0) - 48) * 1000 +
        (key.charCodeAt(1) - 48) * 100 +
        (key.charCodeAt(2) - 48) * 10 +
        (key.charCodeAt(3) - 48),
      month: (key.charCodeAt(5) - 48) * 10 + (key.charCodeAt(6) - 48),
      day: (key.charCodeAt(8) - 48) * 10 + (key.charCodeAt(9) - 48),
    };
  }
  const dash1 = key.indexOf("-");
  const dash2 = key.indexOf("-", dash1 + 1);
  return {
    year: Number(key.slice(0, dash1)),
    month: Number(key.slice(dash1 + 1, dash2)),
    day: Number(key.slice(dash2 + 1)),
  };
}

export function dayKeyToEpochDay(key: string): number {
  if (key === lastEpochKey) return lastEpochDay;
  if (key.length === 10 && key.charCodeAt(4) === 45 && key.charCodeAt(7) === 45) {
    const year =
      (key.charCodeAt(0) - 48) * 1000 +
      (key.charCodeAt(1) - 48) * 100 +
      (key.charCodeAt(2) - 48) * 10 +
      (key.charCodeAt(3) - 48);
    const month = (key.charCodeAt(5) - 48) * 10 + (key.charCodeAt(6) - 48);
    const day = (key.charCodeAt(8) - 48) * 10 + (key.charCodeAt(9) - 48);
    return daysFromCivil(year, month, day);
  }
  const { year, month, day } = parseDayKey(key);
  return daysFromCivil(year, month, day);
}

export function epochDayToDayKey(epochDay: number): string {
  if (epochDay === lastEpochDay) return lastEpochKey;
  let key = epochDayKeyCache.get(epochDay);
  if (key === undefined) {
    if (epochDayKeyCache.size >= MAX_DAYKEY_CACHE) epochDayKeyCache.clear();
    const { year, month, day } = civilFromDays(epochDay);
    key = formatDayKey(year, month, day);
    epochDayKeyCache.set(epochDay, key);
  }
  lastEpochDay = epochDay;
  lastEpochKey = key;
  return key;
}

// ── Intl parts + merged span offset cache ──────────────────────────────────

function partsFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = partsFormatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    partsFormatters.set(timeZone, formatter);
  }
  return formatter;
}

/** True when the runtime knows the zone. */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    partsFormatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

function zonedPartsRaw(ms: number, timeZone: string): ZonedParts {
  const out: Partial<ZonedParts> = {};
  for (const part of partsFormatter(timeZone).formatToParts(new Date(ms))) {
    switch (part.type) {
      case "year":
        out.year = Number(part.value);
        break;
      case "month":
        out.month = Number(part.value);
        break;
      case "day":
        out.day = Number(part.value);
        break;
      case "weekday":
        out.weekday = WEEKDAYS.indexOf(part.value);
        break;
      case "hour":
        out.hour = Number(part.value) % 24;
        break;
      case "minute":
        out.minute = Number(part.value);
        break;
      case "second":
        out.second = Number(part.value);
        break;
    }
  }
  return out as ZonedParts;
}

function offsetAtRaw(ms: number, timeZone: string): number {
  const p = zonedPartsRaw(ms, timeZone);
  const asUtc = daysFromCivil(p.year, p.month, p.day) * DAY_MS + (p.hour * 3600 + p.minute * 60 + p.second) * 1000;
  return asUtc - Math.floor(ms / 1000) * 1000;
}

function insertSpan(spans: OffsetSpan[], span: OffsetSpan): OffsetSpan {
  if (spans.length >= MAX_SPANS_PER_ZONE) spans.length = 0;
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (spans[mid].start < span.start) lo = mid + 1;
    else hi = mid;
  }
  spans.splice(lo, 0, span);
  // Merge adjacent equal-offset spans so an entire DST half-year becomes 1 span.
  let idx = lo;
  if (
    idx > 0 &&
    spans[idx - 1].offset !== null &&
    spans[idx - 1].offset === spans[idx].offset &&
    spans[idx - 1].end === spans[idx].start
  ) {
    spans[idx - 1].end = spans[idx].end;
    spans.splice(idx, 1);
    idx -= 1;
  }
  if (
    idx + 1 < spans.length &&
    spans[idx].offset !== null &&
    spans[idx].offset === spans[idx + 1].offset &&
    spans[idx].end === spans[idx + 1].start
  ) {
    spans[idx].end = spans[idx + 1].end;
    spans.splice(idx + 1, 1);
  }
  return spans[idx];
}

function setMru(tz: string, start: number, end: number, offset: number | null): void {
  if (tz !== mruTz1 || start !== mruStart1 || end !== mruEnd1) {
    mruTz2 = mruTz1;
    mruStart2 = mruStart1;
    mruEnd2 = mruEnd1;
    mruOffset2 = mruOffset1;
    mruTz1 = tz;
    mruStart1 = start;
    mruEnd1 = end;
    mruOffset1 = offset;
  }
}

/**
 * Returns the constant UTC offset in ms at `ms` for `timeZone`, or `null` if
 * `ms` falls on a UTC day containing a DST transition (caller falls back to
 * exact `Intl.formatToParts`).
 */
export function fastOffset(ms: number, timeZone: string): number | null {
  if (timeZone === mruTz1 && ms >= mruStart1 && ms < mruEnd1) {
    return mruOffset1;
  }
  if (timeZone === mruTz2 && ms >= mruStart2 && ms < mruEnd2) {
    return mruOffset2;
  }
  if (!Number.isFinite(ms)) return null;

  let spans = zoneSpans.get(timeZone);
  if (spans === undefined) {
    spans = [];
    zoneSpans.set(timeZone, spans);
  }

  // Binary search sorted non-overlapping spans.
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const s = spans[mid];
    if (ms < s.start) hi = mid - 1;
    else if (ms >= s.end) lo = mid + 1;
    else {
      setMru(timeZone, s.start, s.end, s.offset);
      return s.offset;
    }
  }

  // Probe a 14-day aligned block first (reduces cold Intl probes by 14x).
  const blockIdx = Math.floor(ms / BLOCK_MS);
  const blockStart = blockIdx * BLOCK_MS;
  const blockEnd = blockStart + BLOCK_MS;
  const oStart = offsetAtRaw(blockStart, timeZone);
  const oMid = offsetAtRaw(blockStart + 7 * DAY_MS, timeZone);
  const oEnd = offsetAtRaw(blockEnd - 1000, timeZone);

  if (oStart === oMid && oMid === oEnd) {
    const merged = insertSpan(spans, { start: blockStart, end: blockEnd, offset: oStart });
    setMru(timeZone, merged.start, merged.end, merged.offset);
    return oStart;
  }

  // A transition occurs inside this 14-day block: cache the exact UTC day containing `ms`.
  const utcDay = Math.floor(ms / DAY_MS);
  const dayStart = utcDay * DAY_MS;
  const dayEnd = dayStart + DAY_MS;
  const dStart = offsetAtRaw(dayStart, timeZone);
  const dEnd = offsetAtRaw(dayEnd - 1000, timeZone);
  const val = dStart === dEnd ? dStart : null;
  const merged = insertSpan(spans, { start: dayStart, end: dayEnd, offset: val });
  setMru(timeZone, merged.start, merged.end, merged.offset);
  return val;
}

/** The wall clock in `timeZone` at instant `ms`. */
export function zonedParts(ms: number, timeZone: string): ZonedParts {
  const offset = fastOffset(ms, timeZone);
  if (offset === null) return zonedPartsRaw(ms, timeZone);
  const localMs = ms + offset;
  const epochDay = Math.floor(localMs / DAY_MS);
  const rem = localMs - epochDay * DAY_MS;
  const totalSeconds = Math.floor(rem / 1000);
  const hour = Math.floor(totalSeconds / 3600);
  const remSec = totalSeconds - hour * 3600;
  const minute = Math.floor(remSec / 60);
  const second = remSec - minute * 60;
  if (epochDay !== lastCivilDay) {
    const c = civilFromDays(epochDay);
    lastCivilDay = epochDay;
    lastCivilYear = c.year;
    lastCivilMonth = c.month;
    lastCivilDate = c.day;
    lastCivilWeekday = weekdayOfEpochDay(epochDay);
  }
  return {
    year: lastCivilYear,
    month: lastCivilMonth,
    day: lastCivilDate,
    weekday: lastCivilWeekday,
    hour,
    minute,
    second,
  };
}

/** The day key of instant `ms` on the clock in `timeZone`. */
export function dayKeyIn(ms: number, timeZone: string): string {
  const offset = fastOffset(ms, timeZone);
  if (offset === null) {
    const p = zonedPartsRaw(ms, timeZone);
    return formatDayKey(p.year, p.month, p.day);
  }
  return epochDayToDayKey(Math.floor((ms + offset) / DAY_MS));
}

/** Minutes past midnight of instant `ms` on the clock in `timeZone`. */
export function minuteOfDayIn(ms: number, timeZone: string): number {
  const offset = fastOffset(ms, timeZone);
  if (offset === null) {
    const p = zonedPartsRaw(ms, timeZone);
    return p.hour * 60 + p.minute;
  }
  const localMs = ms + offset;
  const epochDay = Math.floor(localMs / DAY_MS);
  return Math.floor((localMs - epochDay * DAY_MS) / 60_000);
}

/** Offset of `timeZone` from UTC at instant `ms`, in ms (Chicago: negative). */
function offsetAt(ms: number, timeZone: string): number {
  const cached = fastOffset(ms, timeZone);
  return cached !== null ? cached : offsetAtRaw(ms, timeZone);
}

/**
 * The instant at `minute` past midnight on epoch day `epochDay` in `timeZone`.
 */
export function zonedEpochToUtc(epochDay: number, minute: number, timeZone: string): number {
  const wall = epochDay * DAY_MS + minute * 60_000;
  const o1 = offsetAt(wall, timeZone);
  const first = wall - o1;
  if (
    (timeZone === mruTz1 && mruOffset1 === o1 && first >= mruStart1 && first < mruEnd1) ||
    (timeZone === mruTz2 && mruOffset2 === o1 && first >= mruStart2 && first < mruEnd2)
  ) {
    return first;
  }
  const o2 = offsetAt(first, timeZone);
  return o1 === o2 ? first : wall - o2;
}

/**
 * The instant at `minute` past midnight on day `key` in `timeZone`. Two
 * passes so a guess made with yesterday's offset is corrected across a
 * DST change; inside the spring-forward gap either side is acceptable.
 */
export function zonedToUtc(key: string, minute: number, timeZone: string): number {
  return zonedEpochToUtc(dayKeyToEpochDay(key), minute, timeZone);
}

// ── Pure day-key arithmetic (no zone involved) ────────────────────────────

export function addDaysKey(key: string, days: number): string {
  return epochDayToDayKey(dayKeyToEpochDay(key) + days);
}

/** 0 = Sunday. */
export function weekdayOfKey(key: string): number {
  return weekdayOfEpochDay(dayKeyToEpochDay(key));
}

/** Whole days from `a` to `b` (positive when `b` is later). */
export function daysBetween(a: string, b: string): number {
  return dayKeyToEpochDay(b) - dayKeyToEpochDay(a);
}
