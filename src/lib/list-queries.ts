import { useSharedClock } from "./clock";
import { useStableQuery } from "./convex-query";
import { api } from "../../convex/_generated/api";

// The server uses the `now` arg only for trailing window cutoffs measured in
// days (todos: -30 d / +120 d; inbox: 7-35 d), and real data changes arrive
// immediately via Convex reactivity. Overdue/today logic runs on the client
// from `useNow`, not from this value. So a 6-hour floor-aligned bucket only
// delays tail items entering or leaving a window by up to 6 hours, and each
// open tab re-subscribes both app-wide lists 4 times a day instead of 96.
// `useStableQuery` keeps previous data visible across bucket transitions so
// skeletons never flash.
const LIST_BUCKET_MS = 6 * 60 * 60_000;

export function useListTime() {
  return useSharedClock(LIST_BUCKET_MS);
}

export function useInboxFeed() {
  const now = useListTime();
  return useStableQuery(api.inbox.feed, { now });
}

export function useTodoList(range: { from?: number; to?: number } = {}) {
  const hasExplicitWindow = range.from !== undefined && range.to !== undefined;
  const now = useSharedClock(LIST_BUCKET_MS, !hasExplicitWindow);
  return useStableQuery(
    api.todos.list,
    hasExplicitWindow ? { from: range.from, to: range.to } : { ...range, now },
  );
}
