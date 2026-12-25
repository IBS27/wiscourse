/* eslint-disable react-refresh/only-export-components -- provider and hooks share one cache context */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import {
  useConvex,
  useQuery as useConvexQuery,
  usePaginatedQuery as useConvexPaginatedQuery,
  type ConvexReactClient,
  type OptionalRestArgsOrSkip,
  type PaginatedQueryArgs,
  type PaginatedQueryReference,
  type UsePaginatedQueryReturnType,
} from "convex/react";
import {
  getFunctionName,
  type FunctionArgs,
  type FunctionReference,
  type FunctionReturnType,
} from "convex/server";
import { convexToJson, type Value } from "convex/values";
import { QuerySnapshotStore, snapshotKeyFor } from "./query-snapshots";

const DEFAULT_EXPIRATION_MS = 5 * 60_000;
const DEFAULT_MAX_IDLE = 200;

interface CachedEntry {
  refs: Set<string>;
  evictTimer: ReturnType<typeof setTimeout> | null;
  unsub: () => void;
}

class QueryCacheRegistry {
  private readonly queries = new Map<string, CachedEntry>();
  private readonly subs = new Map<string, string>();
  private readonly convex: ConvexReactClient;
  private readonly expirationMs: number;
  private readonly maxIdle: number;
  private readonly snapshots: QuerySnapshotStore | null;
  private idleCount = 0;
  private recording = true;

  constructor(
    convex: ConvexReactClient,
    expirationMs = DEFAULT_EXPIRATION_MS,
    maxIdle = DEFAULT_MAX_IDLE,
    owner?: string,
  ) {
    this.convex = convex;
    this.expirationMs = expirationMs;
    this.maxIdle = maxIdle;
    this.snapshots = owner ? new QuerySnapshotStore(owner) : null;
  }

  getSnapshot<T>(snapshotKey: string | null): T | undefined {
    if (snapshotKey === null || this.snapshots === null) return undefined;
    return this.snapshots.get<T>(snapshotKey);
  }

  /** Off while results may not come from the owner's authenticated connection. */
  setRecording(recording: boolean): void {
    this.recording = recording;
  }

  recordSnapshot(snapshotKey: string | null, data: unknown): void {
    if (!this.recording || snapshotKey === null || this.snapshots === null || data === undefined) return;
    this.snapshots.set(snapshotKey, data);
  }

  dropSnapshots(): boolean {
    return this.snapshots?.drop() ?? false;
  }

  start<Query extends FunctionReference<"query">>(
    id: string,
    queryKey: string,
    query: Query,
    args: FunctionArgs<Query>,
  ): void {
    let entry = this.queries.get(queryKey);
    this.subs.set(id, queryKey);
    if (entry === undefined) {
      entry = {
        refs: new Set(),
        evictTimer: null,
        unsub: this.convex.watchQuery(query, args).onUpdate(() => {}),
      };
      this.queries.set(queryKey, entry);
    } else if (entry.evictTimer !== null) {
      clearTimeout(entry.evictTimer);
      entry.evictTimer = null;
      this.idleCount -= 1;
      // Refresh LRU insertion order.
      this.queries.delete(queryKey);
      this.queries.set(queryKey, entry);
    }
    entry.refs.add(id);
  }

  end(id: string): void {
    const queryKey = this.subs.get(id);
    if (queryKey === undefined) return;
    this.subs.delete(id);
    const entry = this.queries.get(queryKey);
    if (entry === undefined) return;
    entry.refs.delete(id);
    if (entry.refs.size === 0) {
      this.scheduleEviction(queryKey, entry);
    }
  }

  /** Warm a query ahead of navigation (e.g. on link hover/intent). */
  warm<Query extends FunctionReference<"query">>(
    query: Query,
    args: FunctionArgs<Query>,
  ): void {
    const queryKey = makeQueryKey(query, args);
    const existing = this.queries.get(queryKey);
    if (existing !== undefined) {
      if (existing.evictTimer !== null) {
        clearTimeout(existing.evictTimer);
        existing.evictTimer = setTimeout(() => {
          this.idleCount -= 1;
          existing.unsub();
          this.queries.delete(queryKey);
        }, this.expirationMs);
      }
      return;
    }
    const entry: CachedEntry = {
      refs: new Set(),
      evictTimer: null,
      unsub: this.convex.watchQuery(query, args).onUpdate(() => {}),
    };
    this.queries.set(queryKey, entry);
    this.scheduleEviction(queryKey, entry);
  }

  attach(): void {
    this.snapshots?.attach();
  }

  dispose(): void {
    for (const entry of this.queries.values()) {
      if (entry.evictTimer !== null) clearTimeout(entry.evictTimer);
      entry.unsub();
    }
    this.queries.clear();
    this.subs.clear();
    this.idleCount = 0;
    this.snapshots?.dispose();
  }

  private scheduleEviction(queryKey: string, entry: CachedEntry): void {
    if (this.idleCount >= this.maxIdle) {
      // Evict the oldest idle entry first (Map preserves insertion order).
      for (const [oldKey, oldEntry] of this.queries) {
        if (oldEntry.refs.size === 0 && oldKey !== queryKey) {
          if (oldEntry.evictTimer !== null) clearTimeout(oldEntry.evictTimer);
          oldEntry.unsub();
          this.queries.delete(oldKey);
          this.idleCount -= 1;
          break;
        }
      }
    }
    if (this.idleCount >= this.maxIdle) {
      entry.unsub();
      this.queries.delete(queryKey);
      return;
    }
    this.idleCount += 1;
    entry.evictTimer = setTimeout(() => {
      this.idleCount -= 1;
      entry.unsub();
      this.queries.delete(queryKey);
    }, this.expirationMs);
  }
}

function makeQueryKey(query: FunctionReference<"query">, args: Record<string, unknown>): string {
  return JSON.stringify([getFunctionName(query), convexToJson(args as Record<string, Value>)]);
}

const QueryCacheContext = createContext<QueryCacheRegistry | null>(null);

export function ConvexQueryCacheProvider({
  children,
  owner,
  restoring = false,
  expirationMs = DEFAULT_EXPIRATION_MS,
  maxIdle = DEFAULT_MAX_IDLE,
}: {
  children: ReactNode;
  owner?: string;
  /** Showing snapshots before auth: nothing is recorded, not even optimistic results. */
  restoring?: boolean;
  expirationMs?: number;
  maxIdle?: number;
}) {
  const convex = useConvex();
  const registry = useMemo(
    () => new QueryCacheRegistry(convex, expirationMs, maxIdle, owner),
    [convex, expirationMs, maxIdle, owner],
  );
  // A layout effect, so it precedes the effects that record this commit's results.
  useLayoutEffect(() => { registry.setRecording(!restoring); }, [registry, restoring]);
  useEffect(() => {
    registry.attach();
    return () => registry.dispose();
  }, [registry]);
  return <QueryCacheContext value={registry}>{children}</QueryCacheContext>;
}

/**
 * Drop-in replacement for `convex/react`'s `useQuery` that keeps live
 * subscriptions warm across route/tab switches and hydrates immediately from
 * per-owner SWR snapshots on reload while live subscriptions connect.
 */
export function useQuery<Query extends FunctionReference<"query">>(
  query: Query,
  ...queryArgs: OptionalRestArgsOrSkip<Query>
): FunctionReturnType<Query> | undefined {
  const registry = useContext(QueryCacheContext);
  const id = useId();
  const rawArg = queryArgs[0];
  const skip = rawArg === "skip";
  const args = (skip ? undefined : (rawArg ?? {})) as FunctionArgs<Query> | undefined;
  const queryKey = args === undefined ? null : makeQueryKey(query, args as Record<string, unknown>);
  const snapKey =
    args === undefined || registry === null
      ? null
      : snapshotKeyFor(query, args as Record<string, unknown>);
  const latestRef = useRef({ query, args });
  latestRef.current = { query, args };

  useEffect(() => {
    if (registry === null || queryKey === null || latestRef.current.args === undefined) return;
    registry.start(id, queryKey, latestRef.current.query, latestRef.current.args);
    return () => registry.end(id);
  }, [registry, id, queryKey]);

  const live = useConvexQuery(query, ...queryArgs);

  useEffect(() => {
    if (live !== undefined && registry !== null && snapKey !== null) {
      registry.recordSnapshot(snapKey, live);
    }
  }, [live, registry, snapKey]);

  if (live !== undefined || skip) return live;
  return registry?.getSnapshot<FunctionReturnType<Query>>(snapKey);
}

/**
 * Like `useQuery`, but retains the previous defined value while new arguments
 * load (stale-while-revalidate), preventing skeleton flashes on window/clock rolls.
 */
export function useStableQuery<Query extends FunctionReference<"query">>(
  query: Query,
  ...queryArgs: OptionalRestArgsOrSkip<Query>
): FunctionReturnType<Query> | undefined {
  const result = useQuery(query, ...queryArgs);
  const lastDefined = useRef<FunctionReturnType<Query> | undefined>(undefined);
  if (result !== undefined) lastDefined.current = result;
  return result !== undefined ? result : lastDefined.current;
}

/** Re-export paginated query hook for consistent imports. */
export function usePaginatedQuery<Query extends PaginatedQueryReference>(
  query: Query,
  args: PaginatedQueryArgs<Query> | "skip",
  options: { initialNumItems: number },
): UsePaginatedQueryReturnType<Query> {
  return useConvexPaginatedQuery(query, args, options);
}

/**
 * Discards the saved data after a render failed over it, and says whether to
 * try again. An older version of the app may have saved a shape this one
 * cannot show, and would otherwise fail on every reload.
 */
export function useDropSnapshots(): () => boolean {
  const registry = useContext(QueryCacheContext);
  return useCallback(() => registry?.dropSnapshots() ?? false, [registry]);
}

/** Returns a stable helper to pre-warm Convex queries on hover/intent. */
export function useWarmQuery() {
  const registry = useContext(QueryCacheContext);
  return useMemo(
    () =>
      <Query extends FunctionReference<"query">>(
        query: Query,
        args: FunctionArgs<Query>,
      ) => {
        registry?.warm(query, args);
      },
    [registry],
  );
}
