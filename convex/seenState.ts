// "Have I looked at this yet." One row per (user, kind, canvasId).
//
// For grades, seenVersion is the postedAt last seen. For assignment changes,
// it is the newest changedAt acknowledged.

import { v, type Infer } from "convex/values";
import {
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { entityKind } from "./lib/fields";
import { requireUserId } from "./lib/auth";
import { syncInboxSeenEntries } from "./lib/projections";

type EntityKind = Infer<typeof entityKind>;

const seenSummary = v.object({
  canvasId: v.number(),
  seenAt: v.number(),
  seenVersion: v.optional(v.string()),
});

export const list = query({
  args: { kind: entityKind },
  returns: v.array(seenSummary),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) return [];
    const rows = await ctx.db
      .query("seenState")
      .withIndex("by_user_kind", (q) =>
        q.eq("userId", identity.subject).eq("kind", args.kind),
      )
      .collect();
    return rows.map((row) => ({
      canvasId: row.canvasId,
      seenAt: row.seenAt,
      seenVersion: row.seenVersion,
    }));
  },
});

/** The most recently seen rows, newest first. */
export const recent = query({
  args: { limit: v.number() },
  returns: v.array(
    v.object({
      kind: entityKind,
      canvasId: v.number(),
      seenAt: v.number(),
      seenVersion: v.optional(v.string()),
    }),
  ),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    const limit = Math.floor(args.limit);
    if (identity === null || limit <= 0) return [];
    const rows = await ctx.db
      .query("seenState")
      .withIndex("by_user_seenAt", (q) => q.eq("userId", identity.subject))
      .order("desc")
      .take(limit);
    return rows.map((row) => ({
      kind: row.kind,
      canvasId: row.canvasId,
      seenAt: row.seenAt,
      seenVersion: row.seenVersion,
    }));
  },
});

/** The grade "version" a student has seen: the posted-at timestamp. */
export function gradeVersion(postedAt: number): string {
  return String(postedAt);
}

export async function upsertSeen(
  ctx: MutationCtx,
  userId: string,
  kind: EntityKind,
  canvasId: number,
  seenVersion: string | undefined,
  syncInbox = true,
): Promise<void> {
  const existing = await ctx.db
    .query("seenState")
    .withIndex("by_user_kind_canvasId", (q) =>
      q.eq("userId", userId).eq("kind", kind).eq("canvasId", canvasId),
    )
    .unique();
  const seenAt = Date.now();
  const row = { userId, kind, canvasId, seenAt };
  let resolvedVersion = seenVersion;
  if (existing === null) {
    await ctx.db.insert("seenState", { ...row, seenVersion });
  } else {
    resolvedVersion =
      kind === "assignmentChange"
        ? String(
            Math.max(
              Number(existing.seenVersion ?? 0),
              Number(seenVersion ?? 0),
            ),
          )
        : seenVersion;
    await ctx.db.patch(
      existing._id,
      resolvedVersion === undefined ? row : { ...row, seenVersion: resolvedVersion },
    );
  }
  if (syncInbox) {
    await syncInboxSeenEntries(ctx, userId, [
      { kind, canvasId, seenAt, seenVersion: resolvedVersion },
    ]);
  }
}

export const markSeen = mutation({
  args: {
    kind: entityKind,
    canvasId: v.number(),
    seenVersion: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    await upsertSeen(ctx, userId, args.kind, args.canvasId, args.seenVersion);
    return null;
  },
});

export const markUnseen = mutation({
  args: { kind: entityKind, canvasId: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    const existing = await ctx.db
      .query("seenState")
      .withIndex("by_user_kind_canvasId", (q) =>
        q.eq("userId", userId).eq("kind", args.kind).eq("canvasId", args.canvasId),
      )
      .unique();
    const inboxUpdates: Array<{
      kind: string;
      canvasId: number;
      seenAt: number;
      seenVersion?: string;
      remove?: boolean;
      clearVersion?: boolean;
    }> = [{ kind: args.kind, canvasId: args.canvasId, seenAt: Date.now(), remove: true }];
    if (args.kind === "grade") {
      // Clear the legacy grade version without changing the assignment's recency.
      const assignment = await ctx.db
        .query("seenState")
        .withIndex("by_user_kind_canvasId", (q) =>
          q.eq("userId", userId).eq("kind", "assignment").eq("canvasId", args.canvasId),
        )
        .unique();
      if (assignment?.seenVersion !== undefined) {
        await ctx.db.patch(assignment._id, { seenVersion: undefined });
        inboxUpdates.push({
          kind: "assignment",
          canvasId: args.canvasId,
          seenAt: assignment.seenAt,
          clearVersion: true,
        });
      }
    } else if (args.kind === "assignment" && existing?.seenVersion !== undefined) {
      const grade = await ctx.db
        .query("seenState")
        .withIndex("by_user_kind_canvasId", (q) =>
          q.eq("userId", userId).eq("kind", "grade").eq("canvasId", args.canvasId),
        )
        .unique();
      if (!grade) {
        await ctx.db.insert("seenState", {
          userId,
          kind: "grade",
          canvasId: args.canvasId,
          seenAt: existing.seenAt,
          seenVersion: existing.seenVersion,
        });
        inboxUpdates.push({
          kind: "grade",
          canvasId: args.canvasId,
          seenAt: existing.seenAt,
          seenVersion: existing.seenVersion,
        });
      }
    }
    if (existing) await ctx.db.delete(existing._id);
    await syncInboxSeenEntries(ctx, userId, inboxUpdates);
    return null;
  },
});

export const markManySeen = mutation({
  args: {
    items: v.array(
      v.object({
        kind: entityKind,
        canvasId: v.number(),
        seenVersion: v.optional(v.string()),
      }),
    ),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    // Deduplicate by (kind, canvasId) so parallel writes never collide on the same row.
    const byKey = new Map<string, (typeof args.items)[number]>();
    for (const item of args.items) {
      byKey.set(`${item.kind}:${item.canvasId}`, item);
    }
    const uniqueItems = [...byKey.values()];
    const seenAt = Date.now();
    await Promise.all([
      ...uniqueItems.map((item) =>
        upsertSeen(ctx, userId, item.kind, item.canvasId, item.seenVersion, false),
      ),
      syncInboxSeenEntries(
        ctx,
        userId,
        uniqueItems.map((item) => ({
          kind: item.kind,
          canvasId: item.canvasId,
          seenAt,
          seenVersion: item.seenVersion,
        })),
      ),
    ]);
    return null;
  },
});

/** Every seen row of one kind, keyed by canvasId. */
export async function getSeenSet(
  ctx: QueryCtx | MutationCtx,
  userId: string,
  kind: EntityKind,
): Promise<Map<number, Doc<"seenState">>> {
  const rows = await ctx.db
    .query("seenState")
    .withIndex("by_user_kind", (q) => q.eq("userId", userId).eq("kind", kind))
    .collect();
  return new Map(rows.map((row) => [row.canvasId, row]));
}

/** Point-lookup seen rows for a bounded set of candidate canvasIds. */
export async function getSeenByIds(
  ctx: QueryCtx | MutationCtx,
  userId: string,
  kind: EntityKind,
  canvasIds: Iterable<number>,
): Promise<Map<number, Doc<"seenState">>> {
  const unique = [...new Set(canvasIds)];
  if (unique.length === 0) return new Map();
  const rows = await Promise.all(
    unique.map((canvasId) =>
      ctx.db
        .query("seenState")
        .withIndex("by_user_kind_canvasId", (q) =>
          q.eq("userId", userId).eq("kind", kind).eq("canvasId", canvasId),
        )
        .unique(),
    ),
  );
  const out = new Map<number, Doc<"seenState">>();
  for (const row of rows) {
    if (row !== null) out.set(row.canvasId, row);
  }
  return out;
}
