// Expands recurring class meetings into concrete occurrences. Meetings are
// wall-clock in the campus zone (a 9:55 lecture is 9:55 in Madison every
// week, DST or not), so each occurrence is converted independently.

import type { Doc } from "../_generated/dataModel";
import type { Infer } from "convex/values";
import type { meetingKind } from "../schema";
import {
  CAMPUS_TIME_ZONE,
  dayKeyIn,
  dayKeyToEpochDay,
  epochDayToDayKey,
  fastOffset,
  weekdayOfEpochDay,
  zonedEpochToUtc,
} from "./zones";

export type MeetingKind = Infer<typeof meetingKind>;

export const MEETING_KIND_LABELS: Record<MeetingKind, string> = {
  lecture: "Lecture",
  discussion: "Discussion",
  lab: "Lab",
  seminar: "Seminar",
  office_hours: "Office hours",
  other: "Class",
};

export type Meeting = Pick<
  Doc<"courseMeetings">,
  "courseCanvasId" | "kind" | "label" | "days" | "startMinute" | "endMinute" | "location" | "startsOn" | "endsOn"
> & { _id: Doc<"courseMeetings">["_id"] };

export interface MeetingOccurrence {
  meetingId: Meeting["_id"];
  courseCanvasId: number;
  kind: MeetingKind;
  label?: string;
  location?: string;
  /** The campus-clock day the meeting falls on. */
  day: string;
  startAt: number;
  endAt: number;
}

/** Term window a meeting defaults to when it has no explicit bounds. */
export interface TermBounds {
  startAt?: number;
  endAt?: number;
}

const DAY_MS = 86_400_000;

interface PreparedMeeting {
  meeting: Meeting;
  fromEpoch: number;
  toEpoch: number;
}

/**
 * Occurrences of `meetings` that start inside [rangeStart, rangeEnd).
 * `termOf` supplies each course's dates: a meeting runs from its own
 * `startsOn` (else the term start, else forever) to `endsOn` (else the
 * term end, else forever).
 */
export function expandMeetings(
  meetings: Meeting[],
  rangeStart: number,
  rangeEnd: number,
  termOf: (courseCanvasId: number) => TermBounds | undefined,
  timeZone: string = CAMPUS_TIME_ZONE,
): MeetingOccurrence[] {
  if (meetings.length === 0 || rangeEnd <= rangeStart) return [];

  const firstEpoch = dayKeyToEpochDay(dayKeyIn(rangeStart, timeZone)) - 1;
  const lastEpoch = dayKeyToEpochDay(dayKeyIn(rangeEnd, timeZone)) + 1;

  // Cache term epoch bounds per courseCanvasId and bucket meetings by weekday.
  const termCache = new Map<number, { from?: number; to?: number }>();
  const byWeekday: PreparedMeeting[][] = [[], [], [], [], [], [], []];
  let minEpoch = Infinity;
  let maxEpoch = -Infinity;

  for (let i = 0; i < meetings.length; i++) {
    const meeting = meetings[i];
    if (meeting.days.length === 0 || meeting.endMinute <= meeting.startMinute) continue;

    let fromEpoch = firstEpoch;
    let toEpoch = lastEpoch;
    if (meeting.startsOn !== undefined) {
      const f = dayKeyToEpochDay(meeting.startsOn);
      if (f > fromEpoch) fromEpoch = f;
    } else {
      let cached = termCache.get(meeting.courseCanvasId);
      if (cached === undefined) {
        const term = termOf(meeting.courseCanvasId);
        cached = {
          from: term?.startAt === undefined ? undefined : dayKeyToEpochDay(dayKeyIn(term.startAt, timeZone)),
          to: term?.endAt === undefined ? undefined : dayKeyToEpochDay(dayKeyIn(term.endAt, timeZone)),
        };
        termCache.set(meeting.courseCanvasId, cached);
      }
      if (cached.from !== undefined && cached.from > fromEpoch) fromEpoch = cached.from;
    }
    if (meeting.endsOn !== undefined) {
      const t = dayKeyToEpochDay(meeting.endsOn);
      if (t < toEpoch) toEpoch = t;
    } else {
      let cached = termCache.get(meeting.courseCanvasId);
      if (cached === undefined) {
        const term = termOf(meeting.courseCanvasId);
        cached = {
          from: term?.startAt === undefined ? undefined : dayKeyToEpochDay(dayKeyIn(term.startAt, timeZone)),
          to: term?.endAt === undefined ? undefined : dayKeyToEpochDay(dayKeyIn(term.endAt, timeZone)),
        };
        termCache.set(meeting.courseCanvasId, cached);
      }
      if (cached.to !== undefined && cached.to < toEpoch) toEpoch = cached.to;
    }

    if (fromEpoch > toEpoch) continue;
    if (fromEpoch < minEpoch) minEpoch = fromEpoch;
    if (toEpoch > maxEpoch) maxEpoch = toEpoch;

    const prepared: PreparedMeeting = { meeting, fromEpoch, toEpoch };
    let mask = 0;
    for (let d = 0; d < meeting.days.length; d++) {
      const wd = meeting.days[d];
      if (wd >= 0 && wd <= 6 && (mask & (1 << wd)) === 0) {
        mask |= 1 << wd;
        byWeekday[wd].push(prepared);
      }
    }
  }

  if (minEpoch > maxEpoch) return [];

  // Pre-sort each weekday's small bucket by startMinute so daily emission is already sorted.
  for (let wd = 0; wd < 7; wd++) {
    if (byWeekday[wd].length > 1) {
      byWeekday[wd].sort((a, b) => a.meeting.startMinute - b.meeting.startMinute);
    }
  }

  const out: MeetingOccurrence[] = [];
  let sorted = true;
  let prevStart = -Infinity;

  for (let ed = minEpoch; ed <= maxEpoch; ed++) {
    const bucket = byWeekday[weekdayOfEpochDay(ed)];
    const blen = bucket.length;
    if (blen === 0) continue;

    // Check if the entire local day shares a single constant UTC offset (99.5% of days).
    const wallMidnight = ed * DAY_MS;
    const o0 = fastOffset(wallMidnight, timeZone);
    let baseUtc = NaN;
    if (o0 !== null) {
      const candidate = wallMidnight - o0;
      const o1 = fastOffset(candidate, timeZone);
      const o2 = fastOffset(candidate + DAY_MS - 60_000, timeZone);
      if (o1 === o0 && o2 === o0) baseUtc = candidate;
    }

    let dayStr: string | undefined;
    for (let i = 0; i < blen; i++) {
      const item = bucket[i];
      if (ed < item.fromEpoch || ed > item.toEpoch) continue;
      const m = item.meeting;
      const startAt = Number.isNaN(baseUtc)
        ? zonedEpochToUtc(ed, m.startMinute, timeZone)
        : baseUtc + m.startMinute * 60_000;
      if (startAt < rangeStart || startAt >= rangeEnd) continue;
      const endAt = Number.isNaN(baseUtc)
        ? zonedEpochToUtc(ed, m.endMinute, timeZone)
        : baseUtc + m.endMinute * 60_000;
      if (dayStr === undefined) dayStr = epochDayToDayKey(ed);
      if (startAt < prevStart) sorted = false;
      prevStart = startAt;
      out.push({
        meetingId: m._id,
        courseCanvasId: m.courseCanvasId,
        kind: m.kind,
        label: m.label,
        location: m.location,
        day: dayStr,
        startAt,
        endAt,
      });
    }
  }

  return sorted ? out : out.sort((a, b) => a.startAt - b.startAt);
}
