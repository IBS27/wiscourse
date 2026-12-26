// Internal db reads/writes used by the sync actions. Mutations are
// exactly-once in Convex, so all persistence happens here while the
// at-most-once actions in sync.ts only talk to Canvas.
//
// Course-scoped metadata (assignment groups, grading periods, quizzes,
// discussions) lives in storeCourseMeta.ts; course content (modules,
// pages, files) in storeContent.ts.

import { v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
} from "./_generated/server";
import {
  submissionFields,
  courseDefaultView,
  instructorFields,
  scoreStatisticsFields,
  gradingSchemeEntry,
} from "./lib/fields";
import { upsertByCanvasId } from "./lib/upsert";
import { findCanvasTodo } from "./todos";
import { DAY_MS } from "./lib/time";
import { updateSearchEntry } from "./lib/searchEntries";
import { sameValue } from "./lib/equality";
import { compactListsEnabled, syncListSummary } from "./lib/listSummaries";
import {
  bumpIcsRevision,
  deleteCourseProjections,
  rebuildCourseGrades,
  rebuildCourseHubMeta,
  rebuildCourseInboxSnapshot,
  rebuildCourseTodoSnapshot,
} from "./lib/projections";
import { loadSyncManifest, patchManifestRow, submissionMatchesManifest } from "./lib/syncManifest";

const courseUpsert = v.object({
  canvasId: v.number(),
  name: v.string(),
  courseCode: v.string(),
  term: v.optional(v.string()),
  termId: v.optional(v.number()),
  termStartAt: v.optional(v.number()),
  termEndAt: v.optional(v.number()),
  startAt: v.optional(v.number()),
  endAt: v.optional(v.number()),
  isFavorite: v.optional(v.boolean()),
  defaultView: v.optional(courseDefaultView),
  tabs: v.optional(v.array(v.string())),
  syllabusBody: v.optional(v.string()),
  imageUrl: v.optional(v.string()),
  enrollmentState: v.optional(
    v.union(v.literal("active"), v.literal("completed")),
  ),
  instructors: v.optional(v.array(instructorFields)),
  currentScore: v.optional(v.number()),
  currentGrade: v.optional(v.string()),
  finalScore: v.optional(v.number()),
  finalGrade: v.optional(v.string()),
  hideFinalGrades: v.optional(v.boolean()),
  applyAssignmentGroupWeights: v.optional(v.boolean()),
  gradingScheme: v.optional(v.array(gradingSchemeEntry)),
});

// `courseCanvasId` is supplied once per call, not per row: assignments are
// always fetched one course at a time.
const assignmentUpsert = v.object({
  canvasId: v.number(),
  name: v.string(),
  description: v.optional(v.string()),
  dueAt: v.optional(v.number()),
  unlockAt: v.optional(v.number()),
  lockAt: v.optional(v.number()),
  pointsPossible: v.optional(v.number()),
  gradingType: v.optional(v.string()),
  assignmentGroupCanvasId: v.optional(v.number()),
  position: v.optional(v.number()),
  htmlUrl: v.string(),
  submissionTypes: v.array(v.string()),
  allowedExtensions: v.optional(v.array(v.string())),
  quizCanvasId: v.optional(v.number()),
  discussionCanvasId: v.optional(v.number()),
  lockedForUser: v.optional(v.boolean()),
  omitFromFinalGrade: v.optional(v.boolean()),
  submission: v.optional(submissionFields),
  scoreStatistics: v.optional(scoreStatisticsFields),
  canvasCreatedAt: v.optional(v.number()),
  canvasUpdatedAt: v.optional(v.number()),
});

const calendarEventUpsert = v.object({
  canvasId: v.number(),
  contextCode: v.optional(v.string()),
  title: v.string(),
  description: v.optional(v.string()),
  startAt: v.number(),
  endAt: v.optional(v.number()),
  allDay: v.optional(v.boolean()),
  location: v.optional(v.string()),
});

export type CourseUpsert = Infer<typeof courseUpsert>;
export type AssignmentUpsert = Infer<typeof assignmentUpsert>;
export type CalendarEventUpsert = Infer<typeof calendarEventUpsert>;

export const getSyncState = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("syncState")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .unique();
  },
});

export const getCourseCanvasIds = internalQuery({
  args: { userId: v.string() },
  returns: v.array(v.number()),
  handler: async (ctx, args) => {
    const compact = await compactListsEnabled(ctx);
    const courses = await ctx.db
      .query(compact ? "courseSummaries" : "courses")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .collect();
    return courses
      .filter((course) => (course.enrollmentState ?? "active") === "active")
      .map((course) => course.canvasId);
  },
});

/**
 * Courses stored before the last full sync finished, so that sync covered
 * their assignments. One added by a sync that then failed is not included.
 */
export const fullySyncedCourseIds = internalQuery({
  args: { userId: v.string() },
  returns: v.array(v.number()),
  handler: async (ctx, args) => {
    const state = await ctx.db
      .query("syncState")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .unique();
    const lastFullSyncAt = state?.lastFullSyncAt;
    if (lastFullSyncAt === undefined) return [];
    const compact = await compactListsEnabled(ctx);
    const courses = await ctx.db
      .query(compact ? "courseSummaries" : "courses")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .collect();
    return courses
      .filter((course) => course._creationTime < lastFullSyncAt)
      .map((course) => course.canvasId);
  },
});

export const listActiveUserIds = internalQuery({
  args: {},
  returns: v.array(v.string()),
  handler: async (ctx) => {
    const credentials = await ctx.db
      .query("canvasCredentials")
      .withIndex("by_status", (q) => q.eq("status", "active"))
      .collect();
    return credentials.map((credential) => credential.userId);
  },
});

export const setSyncStatus = internalMutation({
  args: {
    userId: v.string(),
    status: v.union(
      v.literal("idle"),
      v.literal("syncing"),
      v.literal("error"),
    ),
    lastError: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const state = await ctx.db
      .query("syncState")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .unique();
    if (state) {
      await ctx.db.patch(state._id, {
        status: args.status,
        lastError: args.lastError,
      });
    } else {
      await ctx.db.insert("syncState", {
        userId: args.userId,
        status: args.status,
        lastError: args.lastError,
      });
    }
    return null;
  },
});

/** Counts a failed delta, so a course that keeps failing is retried less often. */
export const recordDeltaFailure = internalMutation({
  args: { userId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const state = await ctx.db
      .query("syncState")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .unique();
    if (state === null) return null;
    await ctx.db.patch(state._id, {
      deltaFailures: (state.deltaFailures ?? 0) + 1,
      deltaFailedAt: Date.now(),
    });
    return null;
  },
});

export const recordSyncResult = internalMutation({
  args: {
    userId: v.string(),
    kind: v.union(v.literal("tripwire"), v.literal("delta"), v.literal("full")),
    tripwireSnapshot: v.optional(v.string()),
    rateLimitRemaining: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const state = await ctx.db
      .query("syncState")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .unique();
    const now = Date.now();
    const patch: Record<string, unknown> = {
      status: state?.syncLeaseStartedAt === undefined ? "idle" : "syncing",
      lastError: undefined,
      rateLimitRemaining: args.rateLimitRemaining,
    };
    if (args.kind === "tripwire") {
      patch.lastTripwireAt = now;
      // The cadence this probe was dispatched on, for the client's "sync
      // delayed" threshold. Written with the probe, so it costs no extra write.
      const schedule = await ctx.db
        .query("syncSchedule")
        .withIndex("by_user", (q) => q.eq("userId", args.userId))
        .unique();
      if (schedule) patch.scheduleActiveUntil = schedule.activeUntil ?? schedule._creationTime;
    }
    if (args.kind === "delta") patch.lastDeltaSyncAt = now;
    if (args.kind === "full") {
      patch.lastFullSyncAt = now;
      patch.lastDeltaSyncAt = now;
    }
    if (args.tripwireSnapshot !== undefined) {
      patch.tripwireSnapshot = args.tripwireSnapshot;
    }
    // A saved snapshot means its work is done; a full sync covers it too.
    if (args.tripwireSnapshot !== undefined || args.kind === "full") {
      patch.deltaFailures = undefined;
      patch.deltaFailedAt = undefined;
    }
    if (state) {
      await ctx.db.patch(state._id, patch);
    } else {
      await ctx.db.insert("syncState", {
        userId: args.userId,
        status: "idle",
        ...patch,
      });
    }
    return null;
  },
});

export const upsertCourses = internalMutation({
  args: {
    userId: v.string(),
    courses: v.array(courseUpsert),
    prune: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const [result, expiredChanges] = await Promise.all([
      upsertByCanvasId(ctx, "courses", args.userId, args.courses, undefined, {
        prune: args.prune,
      }),
      args.prune
        ? ctx.db
            .query("assignmentChanges")
            .withIndex("by_user_changedAt", (q) =>
              q.eq("userId", args.userId).lt("changedAt", Date.now() - 30 * DAY_MS),
            )
            .collect()
        : Promise.resolve([]),
    ]);

    const sideTasks: Array<Promise<unknown>> = [];
    for (const change of expiredChanges) {
      sideTasks.push(ctx.db.delete(change._id));
    }
    for (const courseCanvasId of result.changedCanvasIds) {
      sideTasks.push(...rebuildCourse(ctx, args.userId, courseCanvasId));
    }
    for (const courseCanvasId of result.deleted) {
      sideTasks.push(
        deleteCourseProjections(ctx, args.userId, courseCanvasId),
        ctx.scheduler.runAfter(0, internal.search.pruneCourse, {
          userId: args.userId,
          courseCanvasId,
        }),
      );
    }
    if (result.changedCount > 0 || result.deleted.length > 0) {
      sideTasks.push(bumpIcsRevision(ctx, args.userId));
    }
    if (sideTasks.length > 0) await Promise.all(sideTasks);
    return null;
  },
});

function rebuildCourse(ctx: MutationCtx, userId: string, courseCanvasId: number) {
  return [
    rebuildCourseGrades(ctx, userId, courseCanvasId),
    rebuildCourseHubMeta(ctx, userId, courseCanvasId),
    rebuildCourseInboxSnapshot(ctx, userId, courseCanvasId),
    rebuildCourseTodoSnapshot(ctx, userId, courseCanvasId),
  ];
}

/**
 * Stores courses the user does not have yet, straight from the course list,
 * so a first sync shows them before it fetches any details. Stored courses
 * are left alone: a bare list row would clear their syllabus, tabs and
 * instructors. Returns the courses whose assignments should be fetched
 * first: the new ones, or all of them until a full sync has succeeded, so a
 * retry picks up where the failed attempt stopped.
 */
export const insertNewCourses = internalMutation({
  args: { userId: v.string(), courses: v.array(courseUpsert) },
  returns: v.array(v.number()),
  handler: async (ctx, args) => {
    const [manifest, state] = await Promise.all([
      loadSyncManifest(ctx, args.userId, "courses", 0),
      ctx.db
        .query("syncState")
        .withIndex("by_user", (q) => q.eq("userId", args.userId))
        .unique(),
    ]);
    const known = new Set(
      manifest?.entries.keys() ??
        (
          await ctx.db
            .query("courses")
            .withIndex("by_user", (q) => q.eq("userId", args.userId))
            .collect()
        ).map((course) => course.canvasId),
    );
    const added = args.courses.filter((course) => !known.has(course.canvasId));
    if (added.length > 0) {
      await upsertByCanvasId(ctx, "courses", args.userId, added, undefined, {
        // Deletes nothing when nothing is stored, but makes the upsert write
        // the manifest even for fewer than four courses.
        prune: known.size === 0,
      });
      await Promise.all([
        ...added.flatMap((course) => rebuildCourse(ctx, args.userId, course.canvasId)),
        bumpIcsRevision(ctx, args.userId),
      ]);
    }
    const first = state?.lastFullSyncAt === undefined ? args.courses : added;
    return first.map((course) => course.canvasId);
  },
});

/**
 * Auto-done on submission. Must run before the assignment row is written so
 * `existing` still carries the previous `submittedAt`: only a *new*
 * submission marks the todo done, so a student who un-dones a submitted
 * item is not re-done by every later sync. Rows we have never seen are
 * skipped too — on a first sync that would seed a done row for every
 * assignment the student ever submitted.
 */
async function markDoneIfNewlySubmitted(
  ctx: MutationCtx,
  userId: string,
  existing: Doc<"assignments"> | null,
  submission: Infer<typeof submissionFields> | undefined,
): Promise<void> {
  const submittedAt = submission?.submittedAt;
  if (existing === null || submittedAt === undefined) return;
  if (existing.submission?.submittedAt === submittedAt) return;
  const todo = await findCanvasTodo(
    ctx,
    userId,
    "assignment",
    existing.canvasId,
  );
  if (todo === null) {
    await ctx.db.insert("todos", {
      userId,
      source: "canvas",
      canvasKind: "assignment",
      canvasId: existing.canvasId,
      courseCanvasId: existing.courseCanvasId,
      subtasks: [],
      doneAt: submittedAt,
      doneBySubmission: true,
    });
  } else if (todo.doneAt === undefined) {
    await ctx.db.patch(todo._id, {
      doneAt: submittedAt,
      doneBySubmission: true,
    });
  }
}

export const upsertAssignments = internalMutation({
  args: {
    userId: v.string(),
    courseCanvasId: v.number(),
    assignments: v.array(assignmentUpsert),
    logChanges: v.boolean(),
    // Full sync only: the caller has the complete set for this course, so
    // rows Canvas no longer returns (deleted or unpublished) can go.
    prune: v.optional(v.boolean()),
    // The second write of a first sync: a submission the assignment list left
    // out is old news, not something the student just handed in. One that
    // changed since the first write is.
    skipAutoDone: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const rows = args.assignments.map((assignment) => ({
      ...assignment,
      courseCanvasId: args.courseCanvasId,
    }));
    let changedAt = Date.now();
    const { deleted, changedCount } = await upsertByCanvasId(
      ctx,
      "assignments",
      args.userId,
      rows,
      async (existing, row) => {
        if (args.skipAutoDone !== true || existing?.submission !== undefined) {
          await markDoneIfNewlySubmitted(
            ctx,
            args.userId,
            existing,
            row.submission,
          );
        }
        if (args.logChanges && existing !== null) {
          for (const field of ["dueAt", "pointsPossible"] as const) {
            if (existing[field] === row[field]) continue;
            await ctx.db.insert("assignmentChanges", {
              userId: args.userId,
              courseCanvasId: args.courseCanvasId,
              assignmentCanvasId: row.canvasId,
              field,
              before: existing[field],
              after: row[field],
              changedAt,
            });
            changedAt += 1;
          }
        }
      },
      { courseCanvasId: args.courseCanvasId, prune: args.prune },
    );
    if (deleted.length > 0) {
      await Promise.all(
        deleted.map(async (canvasId) => {
          const changes = await ctx.db
            .query("assignmentChanges")
            .withIndex("by_user_assignment", (q) =>
              q.eq("userId", args.userId).eq("assignmentCanvasId", canvasId),
            )
            .collect();
          await Promise.all(changes.map((change) => ctx.db.delete(change._id)));
        }),
      );
    }
    if (changedCount > 0 || deleted.length > 0) {
      await Promise.all([
        rebuildCourseGrades(ctx, args.userId, args.courseCanvasId),
        rebuildCourseInboxSnapshot(ctx, args.userId, args.courseCanvasId),
        rebuildCourseTodoSnapshot(ctx, args.userId, args.courseCanvasId),
        bumpIcsRevision(ctx, args.userId),
      ]);
    }
    return null;
  },
});

export const applySubmissionUpdates = internalMutation({
  args: {
    userId: v.string(),
    updates: v.array(
      v.object({
        assignmentCanvasId: v.number(),
        submission: submissionFields,
      }),
    ),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    if (args.updates.length === 0) return null;
    const manifests = await ctx.db
      .query("syncManifests")
      .withIndex("by_user_table_course", (q) =>
        q.eq("userId", args.userId).eq("table", "assignments"),
      )
      .collect();
    const entryById = new Map<number, string>();
    for (const m of manifests) {
      for (const e of m.entries) entryById.set(e.id, e.hash);
    }
    const dirtyCourses = new Set<number>();
    for (const update of args.updates) {
      const stored = entryById.get(update.assignmentCanvasId);
      if (stored !== undefined && submissionMatchesManifest(stored, update.submission)) {
        continue;
      }
      const changedCourseId = await applySubmissionUpdateInner(
        ctx,
        args.userId,
        update.assignmentCanvasId,
        update.submission,
      );
      if (changedCourseId !== null) dirtyCourses.add(changedCourseId);
    }
    if (dirtyCourses.size > 0) {
      await Promise.all([
        ...[...dirtyCourses].flatMap((courseCanvasId) => [
          rebuildCourseGrades(ctx, args.userId, courseCanvasId),
          rebuildCourseInboxSnapshot(ctx, args.userId, courseCanvasId),
          rebuildCourseTodoSnapshot(ctx, args.userId, courseCanvasId),
        ]),
        bumpIcsRevision(ctx, args.userId),
      ]);
    }
    return null;
  },
});

async function applySubmissionUpdateInner(
  ctx: MutationCtx,
  userId: string,
  assignmentCanvasId: number,
  update: Infer<typeof submissionFields>,
): Promise<number | null> {
  const existing = await ctx.db
    .query("assignments")
    .withIndex("by_user_canvasId", (q) =>
      q.eq("userId", userId).eq("canvasId", assignmentCanvasId),
    )
    .unique();
  await markDoneIfNewlySubmitted(ctx, userId, existing, update);
  if (!existing) return null;
  const submission = {
    ...update,
    comments: update.comments ?? existing.submission?.comments,
  };
  if (!sameValue(existing.submission, submission)) {
    const updated = { ...existing, submission };
    await ctx.db.patch(existing._id, { submission, syncedAt: Date.now() });
    await Promise.all([
      syncListSummary(ctx, "assignments", updated),
      updateSearchEntry(ctx, "assignments", updated),
      patchManifestRow(ctx, userId, "assignments", existing.courseCanvasId, existing.canvasId, updated),
    ]);
    return existing.courseCanvasId;
  }
  return null;
}

/** Writes the student's submission onto the assignment mirror. */
export async function applySubmissionUpdate(
  ctx: MutationCtx,
  userId: string,
  assignmentCanvasId: number,
  update: Infer<typeof submissionFields>,
): Promise<void> {
  const changedCourseId = await applySubmissionUpdateInner(
    ctx,
    userId,
    assignmentCanvasId,
    update,
  );
  if (changedCourseId !== null) {
    await Promise.all([
      rebuildCourseGrades(ctx, userId, changedCourseId),
      rebuildCourseInboxSnapshot(ctx, userId, changedCourseId),
      rebuildCourseTodoSnapshot(ctx, userId, changedCourseId),
      bumpIcsRevision(ctx, userId),
    ]);
  }
}

export const upsertCalendarEvents = internalMutation({
  args: { userId: v.string(), events: v.array(calendarEventUpsert) },
  returns: v.null(),
  handler: async (ctx, args) => {
    // Locally created events have no canvasId, so they never collide with
    // the (userId, canvasId) key these rows upsert on.
    const rows = args.events.map((event) => ({
      ...event,
      source: "canvas" as const,
    }));
    const res = await upsertByCanvasId(ctx, "calendarEvents", args.userId, rows);
    if (res.changedCount > 0 || res.deleted.length > 0) {
      await bumpIcsRevision(ctx, args.userId);
    }
    return null;
  },
});

// One background Canvas job per user. The lease outlives Convex's ten-minute
// action limit, so an abandoned job can recover without overlapping its owner.
// One Canvas lease per user covers sync jobs and submission attempts, so a
// token never has two requests in flight (AGENTS.md: sequential per token).
// A holder that dies stops blocking after LEASE_STALE_MS, longer than any
// action can run.
export const LEASE_STALE_MS = 15 * 60_000;

function leaseHeld(state: Doc<"syncState"> | null, now: number): boolean {
  return state?.syncLeaseStartedAt !== undefined && now - state.syncLeaseStartedAt < LEASE_STALE_MS;
}

export const claimSync = internalMutation({
  args: { userId: v.string(), full: v.boolean() },
  returns: v.union(v.number(), v.null()),
  handler: async (ctx, args) => {
    const state = await ctx.db
      .query("syncState")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .unique();
    const now = Date.now();
    if (leaseHeld(state, now)) {
      if (args.full) await ctx.db.patch(state!._id, { syncFullRequested: true });
      return null;
    }
    const patch = {
      status: "syncing" as const,
      syncLeaseStartedAt: now,
      syncFullRequested: args.full ? false : state?.syncFullRequested,
    };
    if (state) await ctx.db.patch(state._id, patch);
    else await ctx.db.insert("syncState", { userId: args.userId, ...patch });
    return now;
  },
});

/**
 * Takes the user's Canvas lease for a submission attempt, or returns null
 * while a sync or another attempt holds it; the submission `waiter` then goes
 * again when the lease is released. Unlike `claimSync` it leaves the sync
 * status alone. Release with `releaseCanvasLease`.
 */
export async function claimCanvasLease(
  ctx: MutationCtx,
  userId: string,
  waiter: Id<"submissionOutbox">,
): Promise<number | null> {
  const state = await ctx.db
    .query("syncState")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
  const now = Date.now();
  if (leaseHeld(state, now)) {
    const waiters = state!.leaseWaiters ?? [];
    if (!waiters.includes(waiter)) await ctx.db.patch(state!._id, { leaseWaiters: [...waiters, waiter] });
    return null;
  }
  if (state) {
    // It no longer waits: its own release must not cut a retry delay short.
    const leaseWaiters = state.leaseWaiters?.filter((id) => id !== waiter);
    await ctx.db.patch(state._id, { syncLeaseStartedAt: now, leaseWaiters: leaseWaiters?.length ? leaseWaiters : undefined });
  }
  else await ctx.db.insert("syncState", { userId, status: "idle", syncLeaseStartedAt: now });
  return now;
}

export const releaseSync = internalMutation({
  args: { userId: v.string(), lease: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await releaseCanvasLease(ctx, args.userId, args.lease);
    return null;
  },
});

/** Ends a lease if `lease` still holds it; a stale holder changes nothing. */
export async function releaseCanvasLease(ctx: MutationCtx, userId: string, lease: number): Promise<void> {
  const state = await ctx.db
    .query("syncState")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
  if (!state || state.syncLeaseStartedAt !== lease) return;
  await ctx.db.patch(state._id, {
    syncLeaseStartedAt: undefined,
    syncFullRequested: undefined,
    leaseWaiters: undefined,
    status: state.status === "error" ? "error" : "idle",
  });
  if (state.leaseWaiters !== undefined) {
    await ctx.scheduler.runAfter(0, internal.submissions.leaseReleased, { ids: state.leaseWaiters });
  }
  // A full sync asked for while the lease was held runs now.
  if (state.syncFullRequested) {
    await ctx.scheduler.runAfter(0, internal.sync.enqueueFullSync, { userId });
  }
}
