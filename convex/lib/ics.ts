// A minimal iCalendar writer (RFC 5545). Every event is emitted as a
// concrete VEVENT in UTC — no RRULE or VTIMEZONE — so a subscribing
// calendar never has to agree with us about DST.

import { civilFromDays, TWO_DIGITS } from "./zones";

export interface IcsEvent {
  uid: string;
  title: string;
  startAt: number;
  /** Omitted for instant items (a due time). */
  endAt?: number;
  /** All-day events take a date, not an instant; `startAt` is ignored then. */
  allDayKey?: string;
  /** Last day of a multi-day all-day event (inclusive). */
  allDayEndKey?: string;
  description?: string;
  location?: string;
  url?: string;
  /** Sequence bumps make subscribers refresh a changed event. */
  updatedAt?: number;
}

const DAY_MS = 86_400_000;
const MONTH_DAYS = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

let lastUtcDay = NaN;
let lastYmdPrefix = "";

function compactDayKey(key: string): string {
  if (key.length === 10 && key.charCodeAt(4) === 45 && key.charCodeAt(7) === 45) {
    return key.slice(0, 4) + key.slice(5, 7) + key.slice(8, 10);
  }
  return key.replace(/-/g, "");
}

function nextCompactDayKey(key: string): string {
  let y: number;
  let m: number;
  let d: number;
  if (key.length === 10 && key.charCodeAt(4) === 45 && key.charCodeAt(7) === 45) {
    y =
      (key.charCodeAt(0) - 48) * 1000 +
      (key.charCodeAt(1) - 48) * 100 +
      (key.charCodeAt(2) - 48) * 10 +
      (key.charCodeAt(3) - 48);
    m = (key.charCodeAt(5) - 48) * 10 + (key.charCodeAt(6) - 48);
    d = (key.charCodeAt(8) - 48) * 10 + (key.charCodeAt(9) - 48) + 1;
  } else {
    const parts = key.split("-");
    y = Number(parts[0]);
    m = Number(parts[1]);
    d = Number(parts[2]) + 1;
  }
  const dim = m === 2 && ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 29 : MONTH_DAYS[m];
  if (d > dim) {
    d = 1;
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return `${y}${TWO_DIGITS[m]}${TWO_DIGITS[d]}`;
}

export function icsUtc(ms: number): string {
  const utcDay = Math.floor(ms / DAY_MS);
  if (utcDay !== lastUtcDay) {
    const { year, month, day } = civilFromDays(utcDay);
    lastUtcDay = utcDay;
    lastYmdPrefix = `${year}${TWO_DIGITS[month]}${TWO_DIGITS[day]}T`;
  }
  const rem = ms - utcDay * DAY_MS;
  const totalSec = Math.floor(rem / 1000);
  const h = Math.floor(totalSec / 3600);
  const remSec = totalSec - h * 3600;
  const m = Math.floor(remSec / 60);
  const s = remSec - m * 60;
  return `${lastYmdPrefix}${TWO_DIGITS[h]}${TWO_DIGITS[m]}${TWO_DIGITS[s]}Z`;
}

export function icsEscape(text: string): string {
  const len = text.length;
  let out = "";
  let start = 0;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c === 92) {
      out += text.slice(start, i) + "\\\\";
      start = i + 1;
    } else if (c === 59) {
      out += text.slice(start, i) + "\\;";
      start = i + 1;
    } else if (c === 44) {
      out += text.slice(start, i) + "\\,";
      start = i + 1;
    } else if (c === 10) {
      out += text.slice(start, i) + "\\n";
      start = i + 1;
    } else if (c === 13) {
      out += text.slice(start, i);
      if (i + 1 < len && text.charCodeAt(i + 1) === 10) {
        out += "\\n";
        i += 1;
      }
      start = i + 1;
    }
  }
  if (start === 0) return text;
  return start < len ? out + text.slice(start) : out;
}

const MAX_LINE_OCTETS = 75;

/**
 * RFC 5545 §3.1: a content line is at most 75 octets; longer ones continue
 * on a line starting with a space. Folds fall between characters (never
 * inside a surrogate pair) and are measured in UTF-8 bytes.
 */
function fold(line: string): string {
  const len = line.length;
  let ascii = true;
  for (let i = 0; i < len; i++) {
    if (line.charCodeAt(i) >= 0x80) {
      ascii = false;
      break;
    }
  }
  if (ascii) {
    if (len <= MAX_LINE_OCTETS) return line;
    let out = line.slice(0, MAX_LINE_OCTETS);
    for (let pos = MAX_LINE_OCTETS; pos < len; pos += MAX_LINE_OCTETS - 1) {
      out += "\r\n " + line.slice(pos, pos + MAX_LINE_OCTETS - 1);
    }
    return out;
  }

  let out = "";
  let start = 0;
  let octets = 0;
  let prefix = "";
  for (let i = 0; i < len; ) {
    const code = line.charCodeAt(i);
    let step = 1;
    let size: number;
    if (code < 0x80) {
      size = 1;
    } else if (code < 0x800) {
      size = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      step = 2;
      size = 4;
    } else {
      size = 3;
    }
    if (octets + size > MAX_LINE_OCTETS) {
      out += (out.length === 0 ? "" : "\r\n") + prefix + line.slice(start, i);
      prefix = " ";
      start = i;
      octets = 1;
    }
    octets += size;
    i += step;
  }
  return out + (out.length === 0 ? "" : "\r\n") + prefix + line.slice(start);
}

function pushProperty(lines: string[], prefix: string, value: string | undefined, escape: boolean): void {
  if (value === undefined || value.length === 0) return;
  const text = escape ? icsEscape(value) : value;
  const combined = prefix + text;
  if (combined.length <= MAX_LINE_OCTETS) {
    let ascii = true;
    for (let i = prefix.length; i < combined.length; i++) {
      if (combined.charCodeAt(i) >= 0x80) {
        ascii = false;
        break;
      }
    }
    if (ascii) {
      lines.push(combined);
      return;
    }
  }
  lines.push(fold(combined));
}

export function buildIcs(events: IcsEvent[], calendarName: string, now: number = Date.now()): string {
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//wiscourse//calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
  ];
  pushProperty(lines, "X-WR-CALNAME:", calendarName, true);
  lines.push("X-PUBLISHED-TTL:PT1H");

  const dtstampLine = `DTSTAMP:${icsUtc(now)}`;
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    lines.push("BEGIN:VEVENT");
    pushProperty(lines, "UID:", event.uid, false);
    lines.push(dtstampLine);
    if (event.allDayKey !== undefined) {
      lines.push(`DTSTART;VALUE=DATE:${compactDayKey(event.allDayKey)}`);
      const last =
        event.allDayEndKey !== undefined && event.allDayEndKey > event.allDayKey
          ? event.allDayEndKey
          : event.allDayKey;
      lines.push(`DTEND;VALUE=DATE:${nextCompactDayKey(last)}`);
    } else {
      lines.push(`DTSTART:${icsUtc(event.startAt)}`);
      if (event.endAt !== undefined && event.endAt > event.startAt) {
        lines.push(`DTEND:${icsUtc(event.endAt)}`);
      }
    }
    pushProperty(lines, "SUMMARY:", event.title, true);
    pushProperty(lines, "DESCRIPTION:", event.description, true);
    pushProperty(lines, "LOCATION:", event.location, true);
    pushProperty(lines, "URL:", event.url, false);
    if (event.updatedAt !== undefined) {
      lines.push(`LAST-MODIFIED:${icsUtc(event.updatedAt)}`);
      lines.push(`SEQUENCE:${Math.floor(event.updatedAt / 60_000)}`);
    }
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.join("\r\n") + "\r\n";
}
