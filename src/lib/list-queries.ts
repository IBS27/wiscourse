import { useMemo } from "react";
import { useSharedClock } from "./clock";
import { useStableQuery } from "./convex-query";
import { useOwnerLifetime } from "./owner-session";
import { api } from "../../convex/_generated/api";
import type { FeedItem } from "../../convex/inbox";
import type { TodoItem } from "../../convex/todos";
import {
  FEED_WINDOW_MS,
  inTodoWindow,
  LIST_BUCKET_MS,
  NEW_ASSIGNMENT_WINDOW_MS,
  TODO_FUTURE_MS,
  TODO_PAST_MS,
} from "../../convex/lib/listWindows";

// Data changes arrive through Convex reactivity; the clock only slides the
// list windows. Each new `now` argument is a new subscription that downloads
// the whole list, so the server gets a one-day bucket and items crossing a
// window edge are trimmed here every 15 minutes.
const TRIM_MS = 15 * 60_000;

/**
 * The `now` sent to the server: `at` rounded down to a day that starts at a
 * time of its own per user, so accounts do not all refetch at midnight UTC.
 * Derived from the user id so tabs and reloads share Convex's query cache.
 */
export function listBucket(at: number, owner: string): number {
  let hash = 0;
  for (let i = 0; i < owner.length; i++) hash = (hash * 31 + owner.charCodeAt(i)) >>> 0;
  const offset = hash % LIST_BUCKET_MS;
  return Math.floor((at - offset) / LIST_BUCKET_MS) * LIST_BUCKET_MS + offset;
}

/** `filter` that returns the same array when every item stays. */
function keep<T>(items: T[], test: (item: T) => boolean): T[] {
  return items.every(test) ? items : items.filter(test);
}

export function trimFeed(items: FeedItem[], now: number): FeedItem[] {
  return keep(
    items,
    (i) => i.at >= now - (i.type === "assignment" ? NEW_ASSIGNMENT_WINDOW_MS : FEED_WINDOW_MS),
  );
}

export function trimTodos(items: TodoItem[], now: number): TodoItem[] {
  const from = now - TODO_PAST_MS;
  const to = now + TODO_FUTURE_MS;
  return keep(items, (i) => {
    // `todoId` is set exactly when the item has a plan row.
    const plan = i.todoId === undefined ? undefined : i;
    return i.kind === "local" || inTodoWindow(i.dueAt, plan, from, to);
  });
}

export function useInboxFeed() {
  const now = useSharedClock(TRIM_MS);
  const owner = useOwnerLifetime()?.owner ?? "";
  const items = useStableQuery(api.inbox.feed, { now: listBucket(now, owner) });
  return useMemo(() => items && trimFeed(items, now), [items, now]);
}

/** The sliding window, or exactly `range` when one is given. */
export function useTodoList(range?: { from: number; to: number }) {
  const now = useSharedClock(TRIM_MS, range === undefined);
  const owner = useOwnerLifetime()?.owner ?? "";
  const items = useStableQuery(api.todos.list, range ?? { now: listBucket(now, owner) });
  const trimAt = range === undefined ? now : null;
  return useMemo(
    () => (items && trimAt !== null ? trimTodos(items, trimAt) : items),
    [items, trimAt],
  );
}
