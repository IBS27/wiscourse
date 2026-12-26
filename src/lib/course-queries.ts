import { useQuery } from "./convex-query";
import { useCourses, type Course } from "./hooks";
import { api } from "../../convex/_generated/api";

// A course page and the sidebar's hover warm-up share these checks, so hovering
// never warms a query the page skips. An undefined course is still loading: ask
// anyway, or a cold deep link would wait for `courses.list` first.

/** `{}` means the syllabus was parsed and held no facts; only undefined needs the query. */
export function needsFactsQuery(course: Course | undefined): boolean {
  return course?.syllabusFacts === undefined;
}

/** The overview shows the front page only when it is the course's home. */
export function needsFrontQuery(course: Course | undefined): boolean {
  return course === undefined || course.defaultView === "wiki";
}

/** Parsed syllabus facts from the course list, or `courses.facts` for rows not re-synced yet. */
export function useCourseFacts(canvasId: number | undefined) {
  const { byId, loading } = useCourses();
  const course = canvasId === undefined ? undefined : byId.get(canvasId);
  const known = loading || course !== undefined;
  const queried = useQuery(
    api.courses.facts,
    canvasId !== undefined && known && needsFactsQuery(course) ? { canvasId } : "skip",
  );
  return course?.syllabusFacts ?? queried ?? undefined;
}
