// Adaptive tripwire cadence. Each user with an active Canvas credential has
// one syncSchedule row. The dispatcher reads only rows that are due, so its
// cost follows the users it probes, not the users who exist. Client
// heartbeats mark a user active: probes then run every two minutes instead of
// fifteen, and a return from idle moves the next probe up to the next tick.
//
// Nothing polls this table while nobody is due. Instead, any mutation that
// sets or lowers a `dueAt` must also schedule the dispatcher for it, in the
// same transaction (scheduleTripwire). Extra wakes are harmless: one that
// finds nothing due schedules nothing. A row that lost its wake waits for the
// safety cron in crons.ts.

import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation, mutation, type MutationCtx } from "./_generated/server";
import { requireUserId } from "./lib/auth";
import {
  ACTIVE_WINDOW_MS,
  HEARTBEAT_DEDUPE_MS,
  nextTripwireAt,
  wakeTickFor,
} from "./lib/syncCadence";

async function findSchedule(ctx: MutationCtx, userId: string) {
  return await ctx.db
    .query("syncSchedule")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
}

/** Wakes the dispatcher for rows due at these times, once per distinct tick. */
export async function scheduleTripwire(ctx: MutationCtx, dueAts: number[]): Promise<void> {
  for (const tick of new Set(dueAts.map(wakeTickFor))) {
    await ctx.scheduler.runAt(tick, internal.sync.dispatchTripwire, {});
  }
}

/**
 * Puts users in the tripwire queue if they are not already, with one wake for
 * all of them. `dueAt` applies only to new rows; an existing row keeps its
 * cadence. Returns how many it added.
 */
export async function ensureSyncSchedules(
  ctx: MutationCtx,
  userIds: string[],
  dueAt: number,
): Promise<number> {
  const added = await Promise.all(
    userIds.map(async (userId) => {
      if ((await findSchedule(ctx, userId)) !== null) return false;
      await ctx.db.insert("syncSchedule", { userId, dueAt });
      return true;
    }),
  );
  const count = added.filter(Boolean).length;
  if (count > 0) await scheduleTripwire(ctx, [dueAt]);
  return count;
}

/** Takes a user out of the tripwire queue: disconnected or token rejected. */
export async function removeSyncSchedule(ctx: MutationCtx, userId: string): Promise<void> {
  const row = await findSchedule(ctx, userId);
  if (row !== null) await ctx.db.delete(row._id);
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
        await scheduleTripwire(ctx, [now]);
      }
      return null;
    }
    const current = row.activeUntil ?? 0;
    if (current - now > ACTIVE_WINDOW_MS - HEARTBEAT_DEDUPE_MS) return null;
    if (current > now) {
      await ctx.db.patch(row._id, { activeUntil });
      return null;
    }
    // Back from idle: probe on the next tick, unless one ran moments ago.
    const promoted = Math.max(now, nextTripwireAt(row.lastDispatchedAt ?? 0, true));
    const dueAt = Math.min(row.dueAt, promoted);
    await ctx.db.patch(row._id, { activeUntil, dueAt });
    // A row that stays on its tick already has a wake there.
    if (wakeTickFor(dueAt) < wakeTickFor(row.dueAt)) await scheduleTripwire(ctx, [dueAt]);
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
    const credentials = await ctx.db
      .query("canvasCredentials")
      .withIndex("by_status", (q) => q.eq("status", "active"))
      .collect();
    return await ensureSyncSchedules(ctx, credentials.map((row) => row.userId), Date.now());
  },
});
