import { DAY_MS } from "./time";

// Windows of the two home lists, shared by the queries and the client. The
// client passes a `now` that is up to one bucket old, so a list stays one
// subscription for a day, and trims the result to the exact window itself.
export const LIST_BUCKET_MS = DAY_MS;

export const FEED_WINDOW_MS = 30 * DAY_MS;
export const NEW_ASSIGNMENT_WINDOW_MS = 7 * DAY_MS;

export const TODO_PAST_MS = 30 * DAY_MS;
export const TODO_FUTURE_MS = 120 * DAY_MS;

/** Canvas items: due inside the window, or planned and not done before it. */
export function inTodoWindow(
  dueAt: number | undefined,
  plan: { doneAt?: number } | undefined,
  from: number,
  to: number,
): boolean {
  return (
    (dueAt !== undefined && dueAt >= from && dueAt <= to) ||
    (plan !== undefined && (plan.doneAt === undefined || plan.doneAt >= from))
  );
}
