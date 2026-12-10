import {
  createContext,
  createElement,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useQuery } from "./convex-query";
import { api } from "../../convex/_generated/api";
import { dayKeyOf, startOfDay, addDays } from "./dates";
import { classifyCourses, formatTerm } from "./terms";
import { useDisplayTimeZone } from "./time-zone";
import { courseLabel } from "./course-name";
import { useMediaQuery, useSharedClock } from "./clock";

export type Course = NonNullable<
  ReturnType<typeof useQuery<typeof api.courses.list>>
>[number];

export type CoursesValue = ReturnType<typeof computeCourses>;

function computeCourses(courses: Course[] | undefined, now: number) {
  const list = courses ?? [];
  const byId = new Map(list.map((c) => [c.canvasId, c]));
  const sets = classifyCourses(list, now);
  const visible = sets.current.filter((c) => !c.hidden);
  const other = sets.other.filter((c) => !c.hidden);
  return {
    loading: courses === undefined,
    courses: list,
    current: sets.current,
    active: [...sets.current, ...sets.other],
    past: sets.past,
    termName: formatTerm(sets.termName),
    visible,
    other,
    filterable: [...visible, ...other],
    byId,
    label: (canvasId: number | undefined) => {
      const c = canvasId === undefined ? undefined : byId.get(canvasId);
      return c === undefined ? undefined : courseLabel(c);
    },
    color: (canvasId: number | undefined) => courseColorVar(byId.get(canvasId ?? -1)?.color),
  };
}

const CoursesContext = createContext<CoursesValue | null>(null);

/** Computes `classifyCourses` and the `byId` map once for the whole app. */
export function CoursesProvider({ children }: { children: ReactNode }) {
  const courses = useQuery(api.courses.list);
  const [now] = useState(() => Date.now());
  const value = useMemo(() => computeCourses(courses, now), [courses, now]);
  return createElement(CoursesContext, { value }, children);
}

/**
 * Every consumer says which set it means: `visible` (this term, not hidden),
 * `other` (active but outside it: orientation, advising, student orgs),
 * `filterable` (visible + other — what a course picker offers), `past`,
 * `active` (hidden included) or `courses` for all of them.
 */
export function useCourses(): CoursesValue {
  const shared = useContext(CoursesContext);
  const courses = useQuery(api.courses.list, shared !== null ? "skip" : {});
  const [now] = useState(() => Date.now());
  const fallback = useMemo(
    () => (shared !== null ? null : computeCourses(courses, now)),
    [shared, courses, now],
  );
  return shared ?? fallback!;
}

export { courseLabel, courseTitle, shortCode } from "./course-name";

/** Sets the `--c` course colour for a subtree. */
export function courseStyle(color: string): CSSProperties {
  return { "--c": color } as CSSProperties;
}

export function courseColorVar(color: string | undefined): string {
  return color === undefined ? "var(--course-none)" : `var(--course-${color})`;
}

// Today's day key as an external store: `getSnapshot` reads the clock
// through the display zone (so a zone override moves "today"), and the
// subscription wakes every subscriber at the next midnight.
function todaySnapshot(): string {
  return dayKeyOf(Date.now());
}
function subscribeToday(onChange: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    const next = startOfDay(addDays(todaySnapshot(), 1)).getTime() - Date.now() + 1000;
    timer = setTimeout(() => {
      onChange();
      arm();
    }, Math.max(next, 1000));
  };
  arm();
  return () => clearTimeout(timer);
}

/** Today's day key; re-renders when the calendar day rolls over or the zone changes. */
export function useToday(): string {
  useDisplayTimeZone(); // a zone change re-renders, and the snapshot re-reads through it
  return useSyncExternalStore(subscribeToday, todaySnapshot, todaySnapshot);
}

export function useNow(intervalMs = 60_000, active = true): number {
  return useSharedClock(intervalMs, active);
}

/** True below Tailwind's `md` breakpoint. */
export function useIsMobile(): boolean {
  return useMediaQuery("(max-width: 767px)");
}
