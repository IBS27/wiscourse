// Adaptive tripwire cadence. Each user with an active Canvas credential has
// one syncSchedule row. The dispatcher cron reads only rows that are due, so
// its cost follows the users it probes, not the users who exist. Client
// heartbeats mark a user active: probes then run every two minutes instead of
// fifteen, and a return from idle probes at once instead of on the next tick.
// A user away for more than a day is probed hourly, more than a week every
// six hours (see lib/syncCadence.ts).

import { v } from "convex/values";
import { internalMutation, mutation, type MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { requireUserId } from "./lib/auth";
import {
  ACTIVE_WINDOW_MS,
  HEARTBEAT_DEDUPE_MS,
  isDormant,
  nextTripwireAt,
} from "./lib/syncCadence";

async function findSchedule(ctx: MutationCtx, userId: string) {
  return await ctx.db
    .query("syncSchedule")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
}

/**
 * Puts a user in the tripwire queue if they are not already. `dueAt` applies
 * only to a new row; an existing row keeps its cadence.
 */
export async function ensureSyncSchedule(
  ctx: MutationCtx,
  userId: string,
  fields: { dueAt: number; activeUntil?: number },
): Promise<void> {
  if ((await findSchedule(ctx, userId)) === null) {
    await ctx.db.insert("syncSchedule", { userId, ...fields });
  }
}

/** Takes a user out of the tripwire queue: disconnected or token rejected. */
export async function removeSyncSchedule(ctx: MutationCtx, userId: string): Promise<void> {
  const row = await findSchedule(ctx, userId);
  if (row !== null) await ctx.db.delete(row._id);
}

/**
 * Dispatches this user's probe now instead of on the next cron tick, up to
 * DISPATCH_TICK_MS away. Only their row: running the whole dispatcher
 * off-cycle would also probe every other user due since the last tick, and
 * active rows come due a minute after each probe. The dispatcher probes the
 * row only if it is still due and moves `dueAt` on in the same transaction,
 * so a cron tick landing with the kick cannot probe twice. An off-cycle
 * dispatch shifts the phase of this row's `dueAt` against the cron ticks,
 * which is harmless: the next probe waits for the tick after its due time as
 * usual, and that dispatch re-centres the phase.
 */
async function dispatchNow(ctx: MutationCtx, userId: string): Promise<void> {
  await ctx.scheduler.runAfter(0, internal.sync.dispatchTripwire, { userId });
}

/**
 * Tells status queries that probes are due on the active cadence again, from
 * now. A dormant user's last sync is up to six hours old when they return;
 * without this the client would call sync delayed until the probe lands.
 * Only dormant returns write here, so heartbeats still never re-run status
 * queries otherwise, and a stuck sync cannot be hidden by frequent returns.
 */
async function markReturned(ctx: MutationCtx, userId: string, activeUntil: number): Promise<void> {
  const state = await ctx.db
    .query("syncState")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
  if (state !== null) await ctx.db.patch(state._id, { scheduleActiveUntil: activeUntil });
}

/** Sent by an open, in-use client at most every HEARTBEAT_MS. */
export const heartbeat = mutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const now = Date.now();
    const activeUntil = now + ACTIVE_WINDOW_MS;
    const row = await findSchedule(ctx, userId);
    if (row === null) {
      // Accounts connected before this queue existed join on their first beat.
      const credential = await ctx.db
        .query("canvasCredentials")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .unique();
      if (credential?.status === "active") {
        await ctx.db.insert("syncSchedule", { userId, dueAt: now, activeUntil });
        await markReturned(ctx, userId, activeUntil);
        await dispatchNow(ctx, userId);
      }
      return null;
    }
    const current = row.activeUntil ?? 0;
    if (current - now > ACTIVE_WINDOW_MS - HEARTBEAT_DEDUPE_MS) return null;
    if (current > now) {
      await ctx.db.patch(row._id, { activeUntil });
      return null;
    }
    // Back from idle: probe now, unless one ran moments ago. Reached at most
    // once per lapse of the active window, so a client cannot spam Canvas.
    const promoted = Math.max(now, nextTripwireAt(row.lastDispatchedAt ?? 0, activeUntil));
    const dueAt = Math.min(row.dueAt, promoted);
    await ctx.db.patch(row._id, { activeUntil, dueAt });
    if (isDormant(now, row.activeUntil ?? row._creationTime)) await markReturned(ctx, userId, activeUntil);
    if (dueAt <= now) await dispatchNow(ctx, userId);
    return null;
  },
});

/**
 * Run once after deploying the queue (`convex run syncSchedule:backfill`):
 * accounts connected earlier would otherwise wait for a heartbeat or the
 * nightly sync to rejoin. Idempotent; returns how many accounts it added.
 */
export const backfill = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    let added = 0;
    for await (const credential of ctx.db.query("canvasCredentials")) {
      if (credential.status !== "active") continue;
      if ((await findSchedule(ctx, credential.userId)) !== null) continue;
      await ctx.db.insert("syncSchedule", { userId: credential.userId, dueAt: Date.now() });
      added += 1;
    }
    return added;
  },
});
