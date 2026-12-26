import { useMemo, useState } from "react";
import { useSharedClock } from "./clock";
import { useQuery, useStableQuery } from "./convex-query";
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

export interface TodoRange {
  from: number;
  to: number;
}

/** What `todos.list(range)` returns, given a list whose window contains `range`. */
export function todosInRange(items: TodoItem[], { from, to }: TodoRange): TodoItem[] {
  return keep(items, (i) => {
    // `todoId` is set exactly when the item has a plan row.
    const plan = i.todoId === undefined ? undefined : i;
    return i.kind === "local" || inTodoWindow(i.dueAt, plan, from, to);
  });
}

export function trimTodos(items: TodoItem[], now: number): TodoItem[] {
  return todosInRange(items, { from: now - TODO_PAST_MS, to: now + TODO_FUTURE_MS });
}

/**
 * Whether the sliding list holds everything in `range`. The server reaches one
 * bucket further ahead than this, so the previous bucket's list, still shown
 * while a new one loads, passes too.
 */
export function listCovers(range: TodoRange, bucket: number): boolean {
  return range.from >= bucket - TODO_PAST_MS && range.to <= bucket + TODO_FUTURE_MS;
}

export function useInboxFeed() {
  const now = useSharedClock(TRIM_MS);
  const owner = useOwnerLifetime()?.owner ?? "";
  const items = useStableQuery(api.inbox.feed, { now: listBucket(now, owner) });
  return useMemo(() => items && trimFeed(items, now), [items, now]);
}

/** The list as the server sent it for the current bucket, untrimmed. */
function useSlidingTodos() {
  const now = useSharedClock(TRIM_MS);
  const owner = useOwnerLifetime()?.owner ?? "";
  const bucket = listBucket(now, owner);
  return { now, bucket, items: useStableQuery(api.todos.list, { now: bucket }) };
}

export function useTodoList() {
  const { now, items } = useSlidingTodos();
  return useMemo(() => items && trimTodos(items, now), [items, now]);
}

/**
 * The todos of one range. The sidebar keeps the sliding list loaded on every
 * page, so a range inside it needs no request; one outside it gets its own
 * query, and shows the planned and local tasks the list has until that lands.
 */
export function useTodoRange(range: TodoRange) {
  const { bucket, items } = useSlidingTodos();
  // A page opened before the list is there also asks for its first range: a
  // list too big for the reload snapshot must not hold up a range that fits.
  const [first] = useState(items === undefined ? range : undefined);
  const covered = listCovers(range, bucket);
  const ask = !covered || (range.from === first?.from && range.to === first.to);
  const own = useQuery(api.todos.list, ask ? range : "skip");
  const ready = covered && items !== undefined ? undefined : own;
  return useMemo(() => ready ?? (items && todosInRange(items, range)), [ready, items, range]);
}
