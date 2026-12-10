import { useSharedClock } from "./clock";
import { useStableQuery } from "./convex-query";
import { api } from "../../convex/_generated/api";

// Sliding list windows span 7–150 days; real data updates arrive immediately
// via Convex reactivity, so a 15-minute clock bucket avoids tearing down and
// re-executing list subscriptions every 60 seconds while still expiring old
// tail items promptly. `useStableQuery` keeps previous data visible across
// bucket transitions so skeletons never flash.
const LIST_BUCKET_MS = 15 * 60_000;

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
