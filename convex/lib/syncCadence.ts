// How often the tripwire probes Canvas. Shared with the client, which sends
// the heartbeat and judges whether sync has fallen behind.

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** The dispatcher cron's period. Every due user is probed on the next tick. */
export const DISPATCH_TICK_MS = 2 * MINUTE_MS;
/** Tripwire period while the user has the app open and in use. */
export const ACTIVE_TRIPWIRE_MS = 2 * MINUTE_MS;
/** Tripwire period otherwise. A return to the app probes at once. */
export const IDLE_TRIPWIRE_MS = 15 * MINUTE_MS;
/**
 * Slower periods for users who have stopped opening the app, longest absence
 * first, so probing follows the users who come back, not everyone who ever
 * connected. No tier stops probing, and the nightly full sync is separate.
 */
export const DORMANT_TIERS = [
  { idleFor: 7 * 24 * HOUR_MS, period: 6 * HOUR_MS },
  { idleFor: 24 * HOUR_MS, period: HOUR_MS },
] as const;
/** A client in use beats at most this often; ACTIVE_WINDOW_MS must exceed it. */
export const HEARTBEAT_MS = 5 * MINUTE_MS;
/** One missed beat, plus room for throttled background timers, ends activity. */
export const ACTIVE_WINDOW_MS = HEARTBEAT_MS + 2 * MINUTE_MS;
/** Beats this close together (several tabs) change nothing. */
export const HEARTBEAT_DEDUPE_MS = MINUTE_MS;
/** Two ticks for a probe to be dispatched and a minute for it to land. */
const SYNC_DELAYED_SLACK_MS = 2 * DISPATCH_TICK_MS + MINUTE_MS;
/**
 * With no sync for this long, and none running, the client reports sync as
 * delayed. This is the threshold for a user probed every IDLE_TRIPWIRE_MS or
 * faster; `isSyncOverdue` stretches it for the slower dormant tiers.
 */
export const SYNC_DELAYED_MS = IDLE_TRIPWIRE_MS + SYNC_DELAYED_SLACK_MS;

function tripwirePeriod(idleFor: number): number {
  if (idleFor < 0) return ACTIVE_TRIPWIRE_MS;
  return DORMANT_TIERS.find((tier) => idleFor > tier.idleFor)?.period ?? IDLE_TRIPWIRE_MS;
}

/**
 * The next probe for a user: the last tick within the period, so probes are
 * never further apart than it (idle probes run every 14 minutes on 2-minute
 * ticks). The due time falls midway between ticks, so cron jitter cannot
 * move a probe by a whole tick.
 *
 * `activeUntil` is the end of the user's last active window. A row that has
 * none (backfilled, or never opened) passes its creation time instead.
 */
export function nextTripwireAt(now: number, activeUntil: number): number {
  const period = tripwirePeriod(now - activeUntil);
  const ticks = Math.max(1, Math.floor(period / DISPATCH_TICK_MS));
  return now + ticks * DISPATCH_TICK_MS - DISPATCH_TICK_MS / 2;
}

/** Whether a user last active until `activeUntil` is on a slower dormant tier. */
export function isDormant(now: number, activeUntil: number): boolean {
  return tripwirePeriod(now - activeUntil) > IDLE_TRIPWIRE_MS;
}

/**
 * Whether the last sync is older than the user's probe period allows.
 *
 * `activeUntil` is `syncState.scheduleActiveUntil`: the `activeUntil` the
 * dispatcher last used for this user, so the period here is the one their
 * probes are really spaced by. It is refreshed when a probe lands and when a
 * heartbeat brings a dormant user back. In the second case the last sync can
 * be hours old with a probe only just sent, so staleness is counted from that
 * heartbeat (`activeUntil` less the window it added), not from the last sync.
 * Without `activeUntil` (no probe since this field was added) the threshold
 * is SYNC_DELAYED_MS.
 *
 * The period is taken at `now`, not at the last dispatch. Periods only grow
 * with idleness, so this can flag late across a tier boundary, never early.
 */
export function isSyncOverdue(now: number, lastSyncedAt: number, activeUntil?: number): boolean {
  if (activeUntil === undefined) return now - lastSyncedAt > SYNC_DELAYED_MS;
  const period = Math.max(IDLE_TRIPWIRE_MS, tripwirePeriod(now - activeUntil));
  const since = Math.max(lastSyncedAt, activeUntil - ACTIVE_WINDOW_MS);
  return now - since > period + SYNC_DELAYED_SLACK_MS;
}
