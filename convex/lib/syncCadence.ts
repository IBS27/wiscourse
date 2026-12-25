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
/**
 * With no sync for this long, and none running, the client reports sync as
 * delayed. An idle probe can be this old when the app opens, and a dormant
 * one hours old, until the probe sent on return lands.
 */
export const SYNC_DELAYED_MS = IDLE_TRIPWIRE_MS + 2 * DISPATCH_TICK_MS + MINUTE_MS;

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
