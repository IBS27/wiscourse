// Decides how much of the delta sync a changed tripwire probe needs.
//
// The probe (Canvas's activity-stream summary) is a list of rows keyed by
// activity `type`, each with counts. Comparing the stored snapshot with the
// new one per type tells which kinds of activity moved:
//
// - Nothing moved, or only "Conversation" rows (the Canvas mail inbox, which
//   wiscourse does not mirror): no delta.
// - Only "Announcement" rows moved: the cross-course announcements call.
// - Anything else — any other type, a type appearing or disappearing, no
//   previous snapshot, or a snapshot that does not parse: the full delta.
//
// Rows are compared whole (every field, as serialized), so an unknown field
// such as Canvas's `notification_category` still counts as a change.

export type TripwireScope = "none" | "announcements" | "full";

/**
 * A change of any type runs the full delta once the last one is this old, so
 * what the narrow scopes skip (module progress, edits Canvas does not count)
 * is not left waiting for the nightly sync.
 */
export const FULL_DELTA_MAX_AGE_MS = 6 * 60 * 60_000;

// After this many failed deltas in a row, wait between tries.
const FAILURES_BEFORE_PAUSE = 3;
const FAILURE_PAUSE_MS = 15 * 60_000;

/** Activity types whose changes cannot affect anything wiscourse stores. */
const UNMIRRORED_TYPES = new Set(["Conversation"]);

function rowsByType(snapshot: string): Map<string, string> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(snapshot);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const rows = new Map<string, string[]>();
  for (const row of parsed as unknown[]) {
    const type = (row as { type?: unknown } | null)?.type;
    if (typeof type !== "string") return undefined;
    const serialized = JSON.stringify(row);
    const bucket = rows.get(type);
    if (bucket) bucket.push(serialized);
    else rows.set(type, [serialized]);
  }
  // Several rows can share a type; their order carries no meaning.
  return new Map([...rows].map(([type, list]) => [type, list.sort().join("\n")]));
}

export interface TripwireState {
  tripwireSnapshot?: string;
  lastDeltaSyncAt?: number;
  lastFullSyncAt?: number;
  deltaFailures?: number;
  deltaFailedAt?: number;
}

/** The work for this probe. "paused": there is work, but deltas keep failing. */
export function planTripwire(
  state: TripwireState | null,
  snapshot: string,
  now: number,
): TripwireScope | "paused" {
  if (snapshot === state?.tripwireSnapshot) return "none";
  const last = state?.lastDeltaSyncAt ?? state?.lastFullSyncAt ?? 0;
  const scope = now - last > FULL_DELTA_MAX_AGE_MS ? "full" : tripwireScope(state?.tripwireSnapshot, snapshot);
  const paused =
    (state?.deltaFailures ?? 0) >= FAILURES_BEFORE_PAUSE &&
    now - (state?.deltaFailedAt ?? 0) < FAILURE_PAUSE_MS;
  return scope !== "none" && paused ? "paused" : scope;
}

export function tripwireScope(
  previous: string | undefined,
  snapshot: string,
): TripwireScope {
  if (previous === snapshot) return "none";
  if (previous === undefined) return "full";
  const before = rowsByType(previous);
  const after = rowsByType(snapshot);
  if (before === undefined || after === undefined) return "full";

  let scope: TripwireScope = "none";
  for (const type of new Set([...before.keys(), ...after.keys()])) {
    if (UNMIRRORED_TYPES.has(type)) continue;
    const was = before.get(type);
    const now = after.get(type);
    if (was === now) continue;
    if (type !== "Announcement" || was === undefined || now === undefined) {
      return "full";
    }
    scope = "announcements";
  }
  return scope;
}
