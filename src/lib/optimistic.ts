// Optimistic updates: a mutation's result shown at the click, before the server
// answers. Convex drops it when the reply lands, or when the mutation fails.

import { useMemo } from "react";
import { useMutation, type ReactMutation } from "convex/react";
import type { OptimisticLocalStore, OptimisticUpdate } from "convex/browser";
import type { FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server";

const calledTimes = new WeakMap<object, number>();

/**
 * When the mutation was called. The client re-runs an update, with the same
 * `args` object, on every server message until the reply; the time must not move.
 */
export function calledAt(args: object): number {
  let at = calledTimes.get(args);
  if (at === undefined) calledTimes.set(args, (at = Date.now()));
  return at;
}

const unconfirmed = new WeakSet<object>();

/** True for a query result that holds a change the server has not confirmed. */
export function isUnconfirmed(value: unknown): boolean {
  return typeof value === "object" && value !== null && unconfirmed.has(value);
}

/** Applies `change` to every loaded result of `query`; returning the same value skips it. */
export function updateLoaded<Query extends FunctionReference<"query">>(
  store: OptimisticLocalStore,
  query: Query,
  change: (value: NonNullable<FunctionReturnType<Query>>, args: FunctionArgs<Query>) => FunctionReturnType<Query>,
): void {
  for (const { args, value } of store.getAllQueries(query)) {
    if (value === undefined || value === null) continue;
    const next = change(value, args);
    if (next === value) continue;
    unconfirmed.add(next as object);
    store.setQuery(query, args, next);
  }
}

/** `useMutation` with an update. Stable across renders, which `withOptimisticUpdate` alone is not. */
export function useOptimisticMutation<Mutation extends FunctionReference<"mutation">>(
  mutation: Mutation,
  update: OptimisticUpdate<FunctionArgs<Mutation>>,
): ReactMutation<Mutation> {
  const mutate = useMutation(mutation);
  return useMemo(() => mutate.withOptimisticUpdate(update), [mutate, update]);
}
