// One place where the calendar's three sources live: todos (due times and
// plans), calendar events, and class meetings. Every view asks for a set of
// day keys and gets back the per-day model. Paging must not wait for the
// network: todos come out of the sliding list, and the events of the periods
// one step away are requested as soon as this one's are here.

import { useEffect, useMemo } from "react";
import { useTodoRange } from "@/lib/list-queries";
import { useQuery, useWarmQuery } from "@/lib/convex-query";
import { api } from "../../../convex/_generated/api";
import { expandMeetings, type Meeting } from "../../../convex/lib/meetings";
import { zonedToUtc } from "../../../convex/lib/zones";
import { addDays } from "@/lib/dates";
import { buildDayModels, eventCourseId, type CalendarEvent, type DayModel } from "@/lib/calendar";
import { useCourses } from "@/lib/hooks";
import { useDisplayTimeZone } from "@/lib/time-zone";

export interface CalendarData {
  models: Map<string, DayModel>;
  /** True until the first result of every query has landed. */
  loading: boolean;
  /** The raw meeting rows, for "you have not entered any class times yet". */
  meetings: Meeting[];
}

// Past this many events (some 75 KB) the neighbours are left to load on
// demand: prefetching them would hold up a slow connection for seconds.
const MAX_PREFETCH_EVENTS = 100;

/** Midnight to midnight on the display clock, first day to last. */
function rangeOf(first: string, last: string, zone: string) {
  return { start: zonedToUtc(first, 0, zone), end: zonedToUtc(addDays(last, 1), 0, zone) };
}

/** `near` holds the days of the previous and next page. */
export function useCalendarData({ days, near }: { days: string[]; near: string[][] }): CalendarData {
  const zone = useDisplayTimeZone();
  const { byId, filterable, label } = useCourses();
  const first = days[0];
  const last = days[days.length - 1];

  // Changing the zone moves the window, so the zone is part of its identity.
  const range = useMemo(() => rangeOf(first, last, zone), [first, last, zone]);

  const todoRange = useMemo(() => ({ from: range.start, to: range.end }), [range]);
  const todos = useTodoRange(todoRange);
  const eventRows = useQuery(api.calendar.range, range);
  const warm = useWarmQuery();
  const prefetch = eventRows !== undefined && eventRows.length <= MAX_PREFETCH_EVENTS;
  useEffect(() => {
    if (!prefetch) return;
    for (const page of near) {
      warm(api.calendar.range, rangeOf(page[0], page[page.length - 1], zone));
    }
  }, [prefetch, near, zone, warm]);
  const meetings = useQuery(api.meetings.list);

  // Hidden courses and courses from another term never reach the grid.
  const shown = useMemo(() => new Set(filterable.map((c) => c.canvasId)), [filterable]);

  const occurrences = useMemo(() => {
    if (meetings === undefined) return [];
    return expandMeetings(
      meetings.filter((m) => shown.has(m.courseCanvasId)),
      range.start,
      range.end,
      (id) => {
        const course = byId.get(id);
        if (course === undefined) return undefined;
        return {
          startAt: course.termStartAt ?? course.startAt,
          endAt: course.termEndAt ?? course.endAt,
        };
      },
    );
  }, [meetings, shown, range, byId]);

  const events = useMemo<CalendarEvent[]>(() => {
    if (eventRows === undefined) return [];
    return eventRows.filter((row) => {
      const course = eventCourseId(row);
      return course === undefined || shown.has(course);
    });
  }, [eventRows, shown]);

  const models = useMemo(
    () =>
      buildDayModels({
        days,
        todos: todos ?? [],
        events,
        meetings: occurrences,
        zone,
        courseLabel: label,
      }),
    // `label` is rebuilt whenever the course list changes, which is exactly
    // when the labels on the grid should change.
    [days, todos, events, occurrences, zone, label],
  );

  return {
    models,
    loading: todos === undefined || eventRows === undefined || meetings === undefined,
    meetings: meetings ?? [],
  };
}
