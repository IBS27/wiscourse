import { describe, expect, it } from "vitest";
import {
  dayKeyIn,
  minuteOfDayIn,
  zonedToUtc,
} from "../convex/lib/zones";
import { expandMeetings } from "../convex/lib/meetings";
import { buildIcs, icsEscape } from "../convex/lib/ics";
import type { Id } from "../convex/_generated/dataModel";

const CHICAGO = "America/Chicago";

describe("zones", () => {
  it("round-trips wall-clock times across DST and uses the right UTC offset", () => {
    // 2026-03-08 is the spring-forward day in the US (CST UTC-6 → CDT UTC-5).
    for (const [key, minute] of [
      ["2026-03-07", 9 * 60 + 55],
      ["2026-03-09", 9 * 60 + 55],
      ["2026-11-02", 14 * 60 + 30],
      ["2026-09-10", 23 * 60 + 59],
    ] as const) {
      const ms = zonedToUtc(key, minute, CHICAGO);
      expect(dayKeyIn(ms, CHICAGO)).toBe(key);
      expect(minuteOfDayIn(ms, CHICAGO)).toBe(minute);
    }
    expect(zonedToUtc("2026-03-07", 12 * 60, CHICAGO)).toBe(Date.UTC(2026, 2, 7, 18));
    expect(zonedToUtc("2026-03-09", 12 * 60, CHICAGO)).toBe(Date.UTC(2026, 2, 9, 17));
    expect(dayKeyIn(Date.UTC(2026, 8, 11, 3, 30), "UTC")).toBe("2026-09-11");
    expect(dayKeyIn(Date.UTC(2026, 8, 11, 3, 30), CHICAGO)).toBe("2026-09-10");
  });

  it("matches Intl across DST transition hours and non-hour offset zones", () => {
    // Spring-forward (2026-03-08 08:00 UTC) and fall-back (2026-11-01 07:00 UTC) in Chicago,
    // plus half-hour (Asia/Kolkata) and 45-minute (Pacific/Chatham) offsets.
    const samples = [
      Date.UTC(2026, 2, 8, 6, 30),
      Date.UTC(2026, 2, 8, 7, 59),
      Date.UTC(2026, 2, 8, 8, 0),
      Date.UTC(2026, 2, 8, 9, 15),
      Date.UTC(2026, 10, 1, 5, 30),
      Date.UTC(2026, 10, 1, 6, 30),
      Date.UTC(2026, 10, 1, 7, 30),
      Date.UTC(2026, 6, 15, 18, 45),
    ];
    for (const tz of [CHICAGO, "Europe/London", "Asia/Kolkata", "Pacific/Chatham"]) {
      const fmt = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      });
      for (const ms of samples) {
        const parts = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
        expect(dayKeyIn(ms, tz)).toBe(`${parts.year}-${parts.month}-${parts.day}`);
        expect(minuteOfDayIn(ms, tz)).toBe((Number(parts.hour) % 24) * 60 + Number(parts.minute));
      }
    }
  });
});

describe("expandMeetings", () => {
  const id = "m1" as Id<"courseMeetings">;
  const lecture = {
    _id: id,
    courseCanvasId: 1,
    kind: "lecture" as const,
    days: [1, 3, 5],
    startMinute: 9 * 60 + 55,
    endMinute: 10 * 60 + 45,
    location: "CS 1240",
  };
  const week = {
    start: zonedToUtc("2026-09-07", 0, CHICAGO),
    end: zonedToUtc("2026-09-14", 0, CHICAGO),
  };

  it("expands meetings within term and explicit bounds and drops malformed entries", () => {
    const out = expandMeetings([lecture], week.start, week.end, () => undefined);
    expect(out.map((o) => o.day)).toEqual(["2026-09-07", "2026-09-09", "2026-09-11"]);
    expect(minuteOfDayIn(out[0].startAt, CHICAGO)).toBe(9 * 60 + 55);
    expect(out[0].endAt - out[0].startAt).toBe(50 * 60_000);

    const term = { startAt: zonedToUtc("2026-09-09", 0, CHICAGO), endAt: zonedToUtc("2026-12-18", 0, CHICAGO) };
    expect(expandMeetings([lecture], week.start, week.end, () => term).map((o) => o.day)).toEqual([
      "2026-09-09",
      "2026-09-11",
    ]);
    const bounded = { ...lecture, startsOn: "2026-09-11", endsOn: "2026-09-11" };
    expect(expandMeetings([bounded], week.start, week.end, () => term).map((o) => o.day)).toEqual(["2026-09-11"]);
    expect(expandMeetings([{ ...lecture, endMinute: lecture.startMinute }], week.start, week.end, () => undefined)).toEqual([]);
  });
});

describe("ics", () => {
  it("escapes, formats all-day spans, and folds by UTF-8 octets without splitting characters", () => {
    expect(icsEscape("a;b,c\nd\\e")).toBe("a\\;b\\,c\\nd\\\\e");
    const title = "x".repeat(65) + "🎓 end";
    const text = buildIcs(
      [
        { uid: "u@w", title, startAt: Date.UTC(2026, 8, 10, 17), endAt: Date.UTC(2026, 8, 10, 18) },
        { uid: "s@w", title: "Break", startAt: 0, allDayKey: "2026-03-14", allDayEndKey: "2026-03-22" },
      ],
      "wiscourse",
      Date.UTC(2026, 8, 1),
    );
    expect(text).toContain("DTSTART:20260910T170000Z");
    expect(text).toContain("DTSTART;VALUE=DATE:20260314");
    expect(text).toContain("DTEND;VALUE=DATE:20260323");
    const encoder = new TextEncoder();
    for (const line of text.split("\r\n")) expect(encoder.encode(line).length).toBeLessThanOrEqual(75);
    expect(text.replace(/\r\n /g, "")).toContain(`SUMMARY:${title}`);
    expect(text.endsWith("END:VCALENDAR\r\n")).toBe(true);
  });
});
