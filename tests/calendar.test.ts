import { expect, it } from "vitest";
import {
  buildDayModels,
  calendarWeekDays,
  layoutBlocks,
  parseMeetsHint,
  type CalendarEvent,
  type TimeBlock,
} from "../src/lib/calendar";
import { zonedToUtc } from "../convex/lib/zones";
import type { Id } from "../convex/_generated/dataModel";

const ZONE = "America/Chicago";
const at = (day: string, minute: number) => zonedToUtc(day, minute, ZONE);

function block(start: number, end: number, id = `${start}`): TimeBlock {
  return {
    id, kind: "meeting", day: "2026-09-10", title: id,
    startMinute: start, endMinute: end,
    startAt: at("2026-09-10", start), endAt: at("2026-09-10", end), local: false,
  };
}

it("splits overlapping blocks into lanes and reuses freed lanes inside a cluster", () => {
  const laid = layoutBlocks([block(540, 660, "a"), block(570, 630, "b"), block(630, 660, "c")]);
  expect(laid.every((b) => b.lanes === 2)).toBe(true);
  expect(laid.find((b) => b.id === "a")?.lane).toBe(0);
  expect(laid.find((b) => b.id === "b")?.lane).toBe(1);
  expect(laid.find((b) => b.id === "c")?.lane).toBe(1);
});

it("pins all-day events to campus time and clips blocks running past midnight in another zone", () => {
  const days = calendarWeekDays("2026-09-10");
  const abroad = buildDayModels({
    days,
    todos: [],
    events: [{ _id: "e1", source: "canvas", title: "Labor Day", startAt: at("2026-09-07", 0), allDay: true }],
    meetings: [],
    zone: "Pacific/Honolulu",
    courseLabel: () => undefined,
  });
  expect(abroad.get("2026-09-07")!.allDay.map((e) => e._id)).toEqual(["e1"]);

  // 16:00-20:00 in Chicago is 23:00-03:00 in Berlin: the block stays on its
  // starting day and is clipped at midnight instead of wrapping to 03:00.
  const late = buildDayModels({
    days: ["2026-09-10"],
    todos: [],
    events: [],
    meetings: [{
      meetingId: "m9" as Id<"courseMeetings">, courseCanvasId: 1, kind: "seminar", day: "2026-09-10",
      startAt: at("2026-09-10", 16 * 60), endAt: at("2026-09-10", 20 * 60),
    }],
    zone: "Europe/Berlin",
    courseLabel: () => undefined,
  });
  expect(late.get("2026-09-10")!.blocks.map((b) => [b.startMinute, b.endMinute])).toEqual([[23 * 60, 24 * 60]]);
});

it("spans multi-day events across days without spilling events ending at midnight", () => {
  const days = calendarWeekDays("2026-09-10");
  const events: CalendarEvent[] = [
    { _id: "break", source: "canvas", title: "Spring Break", startAt: at("2026-09-08", 0), endAt: at("2026-09-11", 0), allDay: true },
    { _id: "conf", source: "local", title: "Conference", startAt: at("2026-09-09", 13 * 60), endAt: at("2026-09-11", 15 * 60) },
    { _id: "late", source: "local", title: "Lab session", startAt: at("2026-09-09", 22 * 60), endAt: at("2026-09-10", 0) },
  ];
  const models = buildDayModels({ days, todos: [], events, meetings: [], zone: ZONE, courseLabel: () => undefined });
  expect(days.filter((d) => models.get(d)!.allDay.some((e) => e._id === "break"))).toEqual(["2026-09-08", "2026-09-09", "2026-09-10"]);
  expect(models.get("2026-09-09")!.blocks.find((b) => b.id === "event:conf")).toMatchObject({ startMinute: 13 * 60, endMinute: 24 * 60 });
  expect(models.get("2026-09-10")!.allDay.some((e) => e._id === "conf")).toBe(true);
  expect(models.get("2026-09-11")!.allDay.some((e) => e._id === "conf")).toBe(true);
  expect(models.get("2026-09-12")!.allDay.some((e) => e._id === "conf")).toBe(false);
  expect(models.get("2026-09-09")!.blocks.some((b) => b.id === "event:late")).toBe(true);
  expect(models.get("2026-09-10")!.allDay.some((e) => e._id === "late")).toBe(false);
  expect(models.get("2026-09-10")!.blocks.some((b) => b.id === "event:late")).toBe(false);
});

it("parses UW class schedules and rejects ambiguous text or date ranges", () => {
  expect(parseMeetsHint("MWF 9:55-10:45")).toEqual({ days: [1, 3, 5], startMinute: 9 * 60 + 55, endMinute: 10 * 60 + 45 });
  expect(parseMeetsHint("TR 1:20–2:10 PM")).toEqual({ days: [2, 4], startMinute: 13 * 60 + 20, endMinute: 14 * 60 + 10 });
  expect(parseMeetsHint("MW 11:00 – 12:15 PM")).toEqual({ days: [1, 3], startMinute: 11 * 60, endMinute: 12 * 60 + 15 });
  expect(parseMeetsHint("Tuesdays and Thursdays, 11:00 AM – 12:15 PM")).toEqual({ days: [2, 4], startMinute: 11 * 60, endMinute: 12 * 60 + 15 });
  expect(parseMeetsHint("MWF, Sep 2-Dec 15")).toBeUndefined();
  expect(parseMeetsHint("Monitor the forum, Satellite room, 9:55-10:45")).toBeUndefined();
});
