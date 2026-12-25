import { useMemo } from "react";
import type { FunctionReturnType } from "convex/server";
import { useQuery } from "@/lib/convex-query";
import { api } from "../../convex/_generated/api";
import { isSyncOverdue } from "../../convex/lib/syncCadence";

export type SyncInfo = {
  connected: boolean;
  /** The Canvas host this account is connected to, e.g. "canvas.wisc.edu". */
  instance?: string;
  syncing: boolean;
  error?: string;
  lastSyncedAt?: number;
  /** The `activeUntil` the user's probes are scheduled by; see `isSyncOverdue`. */
  scheduleActiveUntil?: number;
  firstSync: boolean;
  expiresAt?: number;
  invalid: boolean;
};

type Status = FunctionReturnType<typeof api.credentials.status>;

export function toSyncInfo(status: Status | undefined): SyncInfo | undefined {
  if (status === undefined || status === null) return undefined;
  if (!status.connected) {
    return { connected: false, syncing: false, firstSync: false, invalid: false };
  }
  const s = status.sync;
  const last = Math.max(s?.lastDeltaSyncAt ?? 0, s?.lastFullSyncAt ?? 0, s?.lastTripwireAt ?? 0);
  return {
    connected: true,
    instance: status.instance,
    syncing: s?.status === "syncing",
    error: s?.status === "error" ? s.lastError : undefined,
    lastSyncedAt: last > 0 ? last : undefined,
    scheduleActiveUntil: s?.scheduleActiveUntil,
    firstSync: s?.lastFullSyncAt === undefined,
    expiresAt: status.expiresAt,
    invalid: status.credentialStatus === "invalid",
  };
}

// Memoised: consumers derive lists from this, and a fresh object every
// render would invalidate every one of their `useMemo`s.
export function useSyncInfo(): SyncInfo | undefined {
  const status = useQuery(api.credentials.status);
  return useMemo(() => toSyncInfo(status), [status]);
}

/** The first sync is still running, so missing content may just not be here yet. */
export function useFirstSyncing(): boolean {
  const info = useSyncInfo();
  return info?.firstSync === true && info.syncing;
}

/**
 * Background sync has stopped reporting without an error: the scheduler or
 * queue is stuck, or polling is switched off. The allowed gap follows the
 * user's probe period, which is hours for one who stopped opening the app.
 */
export function isSyncDelayed(info: SyncInfo, now: number): boolean {
  return info.connected && !info.invalid && !info.syncing && info.error === undefined
    && info.lastSyncedAt !== undefined && isSyncOverdue(now, info.lastSyncedAt, info.scheduleActiveUntil);
}
