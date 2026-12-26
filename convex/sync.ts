// Three-tier Canvas sync.
//
// Tier 1 (tripwire, every 2 min while the user has the app open, else every
// 15 min, slowing to hourly and then six-hourly for users who have stopped
// opening it; see syncSchedule.ts): GET /users/self/activity_stream/summary — a
// tiny payload. Only when it changes do we run a delta sync, and only the
// slice its changed activity types call for (see lib/tripwireScope.ts).
// Tier 2 (delta): the cheap, frequently-changing slice. Per course, two
// filtered submission calls (submitted_since / graded_since) plus recently
// active discussion topics and the content refresh; globally, one
// /announcements call per 10 courses.
// Tier 3 (nightly full): everything, and the only tier allowed to prune —
// courses (with tabs, syllabus and enrollment totals), assignments,
// per-course metadata (assignment groups, grading periods, quizzes,
// discussions) and course content (modules, pages, files), plus the
// calendar window.
//
// Request budget, unpaginated: per active course ~14 on a full sync (1
// assignments, 1 submission-comments pass, up to 1 tabs, 1 instructors,
// 1 syllabus (UW's list endpoint never inlines it), 5 metadata, and content
// sync adds a front-page request, missing page bodies, and linked resources
// omitted from listings, plus 1 per oversized module). A completed course costs 1 assignment
// call, weekly instead of nightly once it has been over for a month. A delta costs 4 per active course. Per user, add 2 course lists and
// one calendar call on full sync or one announcements call per 10 active
// courses on delta.
//
// Dispatch rules (Convex-specific, deliberate):
// - Crons must not loop over users: overlapping cron runs are skipped, so
//   a slow loop silently drops cycles. Crons call a dispatcher mutation
//   that fans out one Workpool job per user.
// - Fan-out happens in MUTATIONS (exactly-once, atomic); actions only talk
//   to Canvas. Actions are at-most-once, so the Workpool retries them.
// - One CanvasClient per user per job, strictly sequential requests —
//   Canvas throttles on concurrency (~12 in-flight per token), not rate.

import { v } from "convex/values";
import { Workpool } from "@convex-dev/workpool";
import {
  internalAction,
  internalMutation,
  mutation,
  type ActionCtx,
} from "./_generated/server";
import { components, internal } from "./_generated/api";
import { requireUserId } from "./lib/auth";
import {
  CanvasReconnectRequired,
  getCanvasClient,
  type CanvasSession,
  type CredentialIdentity,
} from "./credentials";
import { ensureSyncSchedule } from "./syncSchedule";
import { DISPATCH_TICK_MS, nextTripwireAt } from "./lib/syncCadence";
import { planTripwire } from "./lib/tripwireScope";
import {
  CanvasAuthError,
  tolerateDisabledTab,
  type CanvasClient,
} from "./canvas/client";
import {
  toMillis,
  type CanvasActivityStreamSummaryItem,
  type CanvasAssignment,
  type CanvasCalendarEvent,
  type CanvasCourse,
  type CanvasGradingStandard,
  type CanvasDiscussionTopic,
  type CanvasSubmission,
  type CanvasTab,
  type CanvasUser,
} from "./canvas/types";
import { mapDiscussion, syncCourseMeta } from "./canvas/syncCourseMeta";
import { syncCourseContent } from "./canvas/syncContent";
import type {
  AssignmentUpsert,
  CalendarEventUpsert,
  CourseUpsert,
} from "./syncStore";
import type { DiscussionUpsert } from "./storeCourseMeta";
import { DAY_MS } from "./lib/time";

// The calendar_events endpoint silently ignores context codes past the
// first 10 — chunking is mandatory, not an optimization.
const CONTEXT_CODE_CHUNK = 10;

// Assignment text a first sync may hold in memory between its early pass and
// the main loop. Convex actions have a 64 MB heap; courses past this limit
// just wait for the main loop.
const EARLY_ASSIGNMENT_CHARS = 8_000_000;

export const syncPool = new Workpool(components.syncWorkpool, {
  maxParallelism: 5,
  retryActionsByDefault: true,
  defaultRetryBehavior: { maxAttempts: 3, initialBackoffMs: 2000, base: 2 },
});

/**
 * Retries for the nightly sync, which nobody is waiting on. With the pool's
 * 2 s backoff, all three attempts of the 2026-09-14 run repeated the full
 * sync inside one ten-minute slow spell and failed. Waiting about 5 and then
 * 15 minutes lets a slow deployment recover before the work is repeated.
 */
export const NIGHTLY_RETRY = { maxAttempts: 3, initialBackoffMs: 5 * 60_000, base: 3 };

// ---------------------------------------------------------------------------
// Dispatch

// Bounds one dispatcher transaction; a full batch continues immediately.
const TRIPWIRE_BATCH = 100;

export const dispatchTripwire = internalMutation({
  // `userId` limits the run to that user's row: a heartbeat's off-cycle kick
  // must not probe everyone else who happens to be due between cron ticks.
  args: { userId: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { userId }) => {
    if (process.env.WISCOURSE_BACKGROUND_SYNC === "false") return null;
    const now = Date.now();
    const due =
      userId === undefined
        ? await ctx.db
            .query("syncSchedule")
            .withIndex("by_dueAt", (q) => q.lte("dueAt", now))
            .take(TRIPWIRE_BATCH)
        : (
            await ctx.db
              .query("syncSchedule")
              .withIndex("by_user", (q) => q.eq("userId", userId))
              .collect()
          ).filter((row) => row.dueAt <= now);
    const credentials = await Promise.all(
      due.map((row) =>
        ctx.db
          .query("canvasCredentials")
          .withIndex("by_user", (q) => q.eq("userId", row.userId))
          .unique(),
      ),
    );
    await Promise.all(
      due.map(async (row, i) => {
        if (credentials[i]?.status !== "active") {
          await ctx.db.delete(row._id);
          return;
        }
        await Promise.all([
          ctx.db.patch(row._id, {
            dueAt: nextTripwireAt(now, row.activeUntil ?? row._creationTime),
            lastDispatchedAt: now,
          }),
          syncPool.enqueueAction(ctx, internal.sync.tripwireUser, {
            userId: row.userId,
          }),
        ]);
      }),
    );
    if (due.length === TRIPWIRE_BATCH) {
      await ctx.scheduler.runAfter(0, internal.sync.dispatchTripwire, {});
    }
    return null;
  },
});

export const dispatchFullSync = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  returns: v.null(),
  handler: async (ctx, args) => {
    if (process.env.WISCOURSE_BACKGROUND_SYNC === "false") return null;
    const batch = await ctx.db
      .query("canvasCredentials")
      .withIndex("by_status", (q) => q.eq("status", "active"))
      .paginate({ cursor: args.cursor ?? null, numItems: TRIPWIRE_BATCH });
    const dueAt = Date.now() + DISPATCH_TICK_MS;
    await Promise.all(
      batch.page.map(async (credential) => {
        // Self-healing: an account missing from the tripwire queue rejoins it.
        await ensureSyncSchedule(ctx, credential.userId, { dueAt });
        await syncPool.enqueueAction(ctx, internal.sync.fullSyncUser, {
          nightly: true,
          userId: credential.userId,
        }, { retry: NIGHTLY_RETRY });
      }),
    );
    if (!batch.isDone) {
      await ctx.scheduler.runAfter(0, internal.sync.dispatchFullSync, {
        cursor: batch.continueCursor,
      });
    }
    return null;
  },
});

/**
 * One-time rollout backfill: fans out one Workpool job per user to populate
 * `pageSummaries` and all materialized `course*` read projections without
 * looping over users in a single transaction.
 */
export const dispatchProjectionBackfill = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const batch = await ctx.db
      .query("canvasCredentials")
      .paginate({ cursor: args.cursor ?? null, numItems: TRIPWIRE_BATCH });
    await Promise.all(
      batch.page.map((credential) =>
        syncPool.enqueueAction(ctx, internal.sync.backfillUserProjections, {
          userId: credential.userId,
        }),
      ),
    );
    if (!batch.isDone) {
      await ctx.scheduler.runAfter(0, internal.sync.dispatchProjectionBackfill, {
        cursor: batch.continueCursor,
      });
    }
    return null;
  },
});

export const backfillUserProjections = internalAction({
  args: { userId: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId }) => {
    const courseIds: number[] = await ctx.runQuery(
      internal.listMigration.userCourseIds,
      { userId },
    );
    for (const courseCanvasId of courseIds) {
      let cursor: string | null = null;
      do {
        const res: { cursor: string; done: boolean } = await ctx.runMutation(
          internal.listMigration.backfillCoursePages,
          { userId, courseCanvasId, cursor },
        );
        cursor = res.done ? null : res.cursor;
      } while (cursor !== null);
      await ctx.runMutation(internal.listMigration.backfillCourseProjections, {
        userId,
        courseCanvasId,
      });
    }
    return null;
  },
});

export const enqueueFullSync = internalMutation({
  args: { userId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await syncPool.enqueueAction(ctx, internal.sync.fullSyncUser, {
      userId: args.userId,
    });
    return null;
  },
});

/** "Sync now" button in settings. */
export const requestSync = mutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    await syncPool.enqueueAction(ctx, internal.sync.fullSyncUser, { userId });
    return null;
  },
});

// ---------------------------------------------------------------------------
// Actions

export const tripwireUser = internalAction({
  args: { userId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const lease = await ctx.runMutation(internal.syncStore.claimSync, { userId: args.userId, full: false });
    if (lease === null) return null;
    // The token this job uses, so a late 401 invalidates only that token.
    let credential: CredentialIdentity | undefined;
    try {
      const session = await getCanvasClient(ctx, args.userId);
      credential = session.identity;
      const summary = await session.client.get<CanvasActivityStreamSummaryItem[]>(
        "/users/self/activity_stream/summary",
      );
      const snapshot = JSON.stringify(summary);
      const state = await ctx.runQuery(internal.syncStore.getSyncState, {
        userId: args.userId,
      });
      const scope = planTripwire(state, snapshot, Date.now());
      await ctx.runMutation(internal.syncStore.recordSyncResult, {
        userId: args.userId,
        kind: "tripwire",
        // A snapshot that calls for work is saved only once that work is
        // done, so a failed delta is retried by the next probe.
        tripwireSnapshot: scope === "none" ? snapshot : undefined,
        rateLimitRemaining: session.rateLimitRemaining(),
      });
      try {
        if (scope === "full") {
          await runDeltaSync(ctx, args.userId, session, snapshot);
        } else if (scope === "announcements") {
          await runAnnouncementSync(ctx, args.userId, session, deltaSinceMs(state), snapshot);
        }
      } catch (error) {
        await ctx.runMutation(internal.syncStore.recordDeltaFailure, { userId: args.userId });
        throw error;
      }
    } catch (error) {
      await handleSyncError(ctx, args.userId, error, credential);
    } finally {
      await ctx.runMutation(internal.syncStore.releaseSync, { userId: args.userId, lease });
    }
    return null;
  },
});

export const fullSyncUser = internalAction({
  // `nightly` lets the run skip long-finished courses (`skipsNightly`).
  // Connecting an account and "Sync now" always fetch everything.
  args: { userId: v.string(), nightly: v.optional(v.boolean()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const lease = await ctx.runMutation(internal.syncStore.claimSync, { userId: args.userId, full: true });
    if (lease === null) return null;
    let credential: CredentialIdentity | undefined;
    try {
      const session = await getCanvasClient(ctx, args.userId);
      credential = session.identity;
      await runFullSync(ctx, args.userId, session, { nightly: args.nightly === true });
      await ctx.runMutation(internal.courseInterpretations.refreshEnabled, { userId: args.userId });
    } catch (error) {
      await handleSyncError(ctx, args.userId, error, credential);
    } finally {
      await ctx.runMutation(internal.syncStore.releaseSync, { userId: args.userId, lease });
    }
    return null;
  },
});

// ---------------------------------------------------------------------------
// Sync implementations

const FINISHED_AFTER_MS = 30 * DAY_MS;
const FINISHED_REFRESH_DAYS = 7;

/**
 * Whether tonight's sync can leave a completed course's assignments as they
 * are. Once a course has been over for a month its grades have settled, so
 * its assignments are refetched one night a week, spread across courses by
 * id. A course we may not have stored yet, or with no known end, never skips.
 */
export function skipsNightly(
  course: { id: number; endAt: number | undefined; synced: boolean },
  now: number,
): boolean {
  if (!course.synced || course.endAt === undefined) return false;
  if (now - course.endAt < FINISHED_AFTER_MS) return false;
  const day = Math.floor(now / DAY_MS);
  return (course.id + day) % FINISHED_REFRESH_DAYS !== 0;
}

async function runFullSync(
  ctx: ActionCtx,
  userId: string,
  session: CanvasSession,
  opts: { nightly: boolean },
): Promise<void> {
  const { client } = session;

  const courseIncludes = [
    "term",
    "favorites",
    "syllabus_body",
    "course_image",
    "tabs",
    "total_scores",
  ];
  const rawActiveCourses = await client.getPaginated<CanvasCourse>("/courses", {
    enrollment_state: "active",
    "include[]": courseIncludes,
  });
  const rawCompletedCourses = await client.getPaginated<CanvasCourse>("/courses", {
    enrollment_state: "completed",
    "include[]": ["term", "total_scores"],
  });
  const usable = (course: CanvasCourse) =>
    course.name !== undefined && !course.access_restricted_by_date;
  const activeCourses = rawActiveCourses.filter(usable);
  const activeIds = new Set(activeCourses.map((course) => course.id));
  const completedCourses = rawCompletedCourses.filter(
    (course) => usable(course) && !activeIds.has(course.id),
  );

  // First sync, or a newly added course: show the courses, then their
  // assignments, before the slow per-course details. The main loop below
  // reuses these responses, so this adds no Canvas requests.
  const firstIds: number[] = await ctx.runMutation(internal.syncStore.insertNewCourses, {
    userId,
    courses: [
      ...activeCourses.map((course) =>
        mapCourse(course, inlineCourseTabIds(course), "active", undefined, undefined),
      ),
      ...completedCourses.map((course) =>
        mapCourse(course, inlineCourseTabIds(course), "completed", undefined, undefined),
      ),
    ],
  });
  const early = new Map<number, CanvasAssignment[] | undefined>();
  let heldChars = 0;
  for (const courseId of firstIds.filter((id) => activeIds.has(id))) {
    if (heldChars >= EARLY_ASSIGNMENT_CHARS) break;
    const assignments = await courseAssignments(client, courseId);
    early.set(courseId, assignments);
    if (assignments === undefined) continue;
    for (const assignment of assignments) heldChars += assignment.description?.length ?? 0;
    await ctx.runMutation(internal.syncStore.upsertAssignments, {
      userId,
      courseCanvasId: courseId,
      assignments: assignments.map((assignment) => mapAssignment(assignment)),
      logChanges: true,
      prune: true,
    });
  }

  const courseUpserts: CourseUpsert[] = [];
  for (const course of activeCourses) {
    const tabs = await courseTabIds(client, course);
    const instructors = await courseInstructors(client, course.id);
    const syllabusBody = await courseSyllabus(client, course);
    const gradingScheme = await courseGradingScheme(client, course);
    const row = mapCourse({ ...course, syllabus_body: syllabusBody }, tabs, "active", instructors, gradingScheme);
    courseUpserts.push(row);
    // Each changed course rebuilds from its stored assignments. All of a
    // first sync's courses at once can pass Convex's 16 MiB read limit.
    if (firstIds.includes(course.id)) {
      await ctx.runMutation(internal.syncStore.upsertCourses, { userId, courses: [row] });
    }
  }
  for (const course of completedCourses) {
    courseUpserts.push(
      mapCourse(course, inlineCourseTabIds(course), "completed", undefined, undefined),
    );
  }
  await ctx.runMutation(internal.syncStore.upsertCourses, {
    userId,
    courses: courseUpserts,
    prune: true,
  });

  const synced = new Set<number>(
    opts.nightly
      ? await ctx.runQuery(internal.syncStore.fullySyncedCourseIds, { userId })
      : [],
  );
  const now = Date.now();
  const dueCompleted = completedCourses.filter((course) => {
    const endAt = toMillis(course.end_at) ?? toMillis(course.term?.end_at);
    return !skipsNightly({ id: course.id, endAt, synced: synced.has(course.id) }, now);
  });

  for (const course of [...activeCourses, ...dueCompleted]) {
    const active = activeIds.has(course.id);
    const wasEarly = early.has(course.id);
    const assignments = wasEarly
      ? early.get(course.id)
      : await courseAssignments(client, course.id);
    early.delete(course.id);
    const submissions =
      active && assignments !== undefined && assignments.length > 0
        ? await tolerateDisabledTab(
            () =>
              client.getPaginated<CanvasSubmission>(
                `/courses/${course.id}/students/submissions`,
                {
                  "student_ids[]": ["self"],
                  "include[]": ["submission_comments"],
                },
              ),
            [],
          )
        : [];
    const submissionByAssignment = new Map(
      submissions.map((submission) => [submission.assignment_id, submission]),
    );
    if (assignments !== undefined) {
      await ctx.runMutation(internal.syncStore.upsertAssignments, {
        userId,
        courseCanvasId: course.id,
        assignments: assignments.map((assignment) => {
          const fresh = submissionByAssignment.get(assignment.id);
          // An early response is minutes old by now; take the whole newer
          // submission so a score never pairs with another one's posted_at.
          const current = wasEarly && fresh ? { ...assignment, submission: fresh } : assignment;
          return mapAssignment(current, fresh);
        }),
        logChanges: active,
        prune: true,
        skipAutoDone: wasEarly,
      });
    }

    if (active) {
      await syncCourseMeta(ctx, userId, client, course.id, { full: true });
      await syncCourseContent(ctx, userId, client, course.id, {
        full: true,
        syllabusBody: courseUpserts.find((row) => row.canvasId === course.id)?.syllabusBody,
        courseUrl: `https://${session.credential.instance}/courses/${course.id}`,
      });
      await ctx.runAction(internal.courseStaff.refresh, {userId,courseCanvasId:course.id});
      // Off the sync's request budget: PDF text extraction runs in its own job.
      await ctx.scheduler.runAfter(0, internal.courseDocuments.extractSyllabi, {
        userId,
        courseCanvasId: course.id,
      });
    }
  }

  // Announcements come from the per-course pass above on a full sync; only
  // the genuinely cross-course endpoints are left here.
  const courseIds = activeCourses.map((course) => course.id);
  await syncCalendarEvents(ctx, userId, client, session, courseIds);

  await ctx.runMutation(internal.syncStore.recordSyncResult, {
    userId,
    kind: "full",
    rateLimitRemaining: session.rateLimitRemaining(),
  });
}

/** Where the next delta picks up: the last delta or full sync. */
function deltaSinceMs(
  state: { lastDeltaSyncAt?: number; lastFullSyncAt?: number } | null,
): number {
  return state?.lastDeltaSyncAt ?? state?.lastFullSyncAt ?? Date.now() - 7 * DAY_MS;
}

/**
 * The slice for a probe where only announcements moved (see
 * lib/tripwireScope.ts). Deliberately leaves `lastDeltaSyncAt` alone: the
 * per-course slices did not run, so the next full delta must still cover
 * this window.
 */
async function runAnnouncementSync(
  ctx: ActionCtx,
  userId: string,
  session: CanvasSession,
  sinceMs: number,
  tripwireSnapshot: string,
): Promise<void> {
  const courseIds: number[] = await ctx.runQuery(
    internal.syncStore.getCourseCanvasIds,
    { userId },
  );
  await syncAnnouncements(ctx, userId, session.client, courseIds, sinceMs);
  await ctx.runMutation(internal.syncStore.recordSyncResult, {
    userId,
    kind: "tripwire",
    tripwireSnapshot,
    rateLimitRemaining: session.rateLimitRemaining(),
  });
}

async function runDeltaSync(
  ctx: ActionCtx,
  userId: string,
  session: CanvasSession,
  tripwireSnapshot: string,
): Promise<void> {
  const { client } = session;
  await ctx.runMutation(internal.syncStore.setSyncStatus, {
    userId,
    status: "syncing",
  });

  const state = await ctx.runQuery(internal.syncStore.getSyncState, { userId });
  const sinceMs = deltaSinceMs(state);
  const sinceIso = new Date(sinceMs).toISOString();

  const courseIds: number[] = await ctx.runQuery(
    internal.syncStore.getCourseCanvasIds,
    { userId },
  );

  for (const courseId of courseIds) {
    // Grade and submission deltas. Two filtered calls (submitted vs graded)
    // are far cheaper than refetching every assignment.
    const submitted = await tolerateDisabledTab(
      () =>
        client.getPaginated<CanvasSubmission>(
          `/courses/${courseId}/students/submissions`,
          {
            "student_ids[]": ["self"],
            "include[]": ["submission_comments"],
            submitted_since: sinceIso,
          },
        ),
      [],
    );
    const graded = await tolerateDisabledTab(
      () =>
        client.getPaginated<CanvasSubmission>(
          `/courses/${courseId}/students/submissions`,
          {
            "student_ids[]": ["self"],
            "include[]": ["submission_comments"],
            graded_since: sinceIso,
          },
        ),
      [],
    );
    const byAssignment = new Map<number, CanvasSubmission>();
    for (const submission of [...submitted, ...graded]) {
      byAssignment.set(submission.assignment_id, submission);
    }
    if (byAssignment.size > 0) {
      await ctx.runMutation(internal.syncStore.applySubmissionUpdates, {
        userId,
        updates: [...byAssignment.entries()].map(([assignmentCanvasId, s]) => ({
          assignmentCanvasId,
          submission: mapSubmission(s),
        })),
      });
    }

    await syncCourseMeta(ctx, userId, client, courseId, {
      full: false,
      sinceMs,
    });
    await syncCourseContent(ctx, userId, client, courseId, { full: false });
  }

  await syncAnnouncements(ctx, userId, client, courseIds, sinceMs);

  await ctx.runMutation(internal.syncStore.recordSyncResult, {
    userId,
    kind: "delta",
    tripwireSnapshot,
    rateLimitRemaining: session.rateLimitRemaining(),
  });
}

/**
 * Recent announcements across every course in one call per 10 courses.
 * Cheap enough for the delta tier, unlike the per-course topic listings.
 */
async function syncAnnouncements(
  ctx: ActionCtx,
  userId: string,
  client: CanvasClient,
  courseIds: number[],
  sinceMs: number,
): Promise<void> {
  for (const chunk of chunked(courseIds, CONTEXT_CODE_CHUNK)) {
    const announcements = await client.getPaginated<CanvasDiscussionTopic>(
      "/announcements",
      {
        "context_codes[]": chunk.map((id) => `course_${id}`),
        start_date: new Date(sinceMs).toISOString(),
        end_date: new Date(Date.now() + DAY_MS).toISOString(),
      },
    );
    const upserts: DiscussionUpsert[] = announcements.flatMap((announcement) => {
      const courseCanvasId = parseContextCourseId(announcement.context_code);
      // A non-course context (a group announcement) has no home in the
      // course-scoped table; drop it rather than orphan it under course 0.
      if (courseCanvasId === undefined) return [];
      return [mapDiscussion(courseCanvasId, announcement, true)];
    });
    if (upserts.length > 0) {
      await ctx.runMutation(internal.storeCourseMeta.upsertDiscussions, {
        userId,
        discussions: upserts,
      });
    }
  }
}

async function syncCalendarEvents(
  ctx: ActionCtx,
  userId: string,
  client: CanvasClient,
  session: CanvasSession,
  courseIds: number[],
): Promise<void> {
  const contextCodes = courseIds.map((id) => `course_${id}`);
  if (session.credential.canvasUserId !== undefined) {
    contextCodes.push(`user_${session.credential.canvasUserId}`);
  }
  const startDate = new Date(Date.now() - 7 * DAY_MS).toISOString();
  const endDate = new Date(Date.now() + 120 * DAY_MS).toISOString();

  for (const chunk of chunked(contextCodes, CONTEXT_CODE_CHUNK)) {
    const events = await client.getPaginated<CanvasCalendarEvent>(
      "/calendar_events",
      {
        type: "event",
        "context_codes[]": chunk,
        start_date: startDate,
        end_date: endDate,
      },
    );
    const upserts: CalendarEventUpsert[] = events.flatMap((event) => {
      const startAt = toMillis(event.start_at);
      if (startAt === undefined) return [];
      return [
        {
          canvasId: event.id,
          contextCode: event.context_code,
          title: event.title,
          description: event.description ?? undefined,
          startAt,
          endAt: toMillis(event.end_at),
          allDay: event.all_day,
          location: event.location_name ?? undefined,
        },
      ];
    });
    if (upserts.length > 0) {
      await ctx.runMutation(internal.syncStore.upsertCalendarEvents, {
        userId,
        events: upserts,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers

const RECONNECT_MESSAGE = "Canvas rejected the token. Reconnect in Settings.";

async function handleSyncError(
  ctx: ActionCtx,
  userId: string,
  error: unknown,
  credential: CredentialIdentity | undefined,
): Promise<void> {
  if (error instanceof CanvasReconnectRequired) {
    // Disconnected or invalidated while the job was queued. Retrying cannot
    // help, and the dispatcher has already dropped or will drop the user.
    await ctx.runMutation(internal.syncStore.setSyncStatus, {
      userId,
      status: "error",
      lastError: RECONNECT_MESSAGE,
    });
    return;
  }
  if (error instanceof CanvasAuthError) {
    // Token revoked or expired (UW-issued manual tokens live max 90 days).
    // Mark invalid so dispatchers skip this user until reconnect; do not
    // rethrow, retrying an invalid token is pointless. A CanvasAuthError
    // only comes from a request, so `credential` is set.
    const marked = credential !== undefined &&
      (await ctx.runMutation(internal.credentials.markInvalid, { userId, credential }));
    if (!marked) {
      // The user reconnected while this job held the old token. The new
      // credential stands; let the Workpool retry with it.
      throw new Error("Canvas credential changed during sync; retrying with the current one.");
    }
    await ctx.runMutation(internal.syncStore.setSyncStatus, {
      userId,
      status: "error",
      lastError: RECONNECT_MESSAGE,
    });
    return;
  }
  await ctx.runMutation(internal.syncStore.setSyncStatus, {
    userId,
    status: "error",
    lastError: error instanceof Error ? error.message : String(error),
  });
  // Rethrow so the Workpool retries with backoff (covers transient Canvas
  // 5xx and rate-limit errors).
  throw error;
}

/** A course's assignments, or undefined when Canvas hides them. */
async function courseAssignments(
  client: CanvasClient,
  courseCanvasId: number,
): Promise<CanvasAssignment[] | undefined> {
  return await tolerateDisabledTab<CanvasAssignment[] | undefined>(
    () =>
      client.getPaginated<CanvasAssignment>(`/courses/${courseCanvasId}/assignments`, {
        "include[]": ["submission", "score_statistics"],
        order_by: "due_at",
      }),
    undefined,
  );
}

/**
 * The ordered ids of the nav tabs the instructor left visible. Canvas does
 * not honour `include[]=tabs` on the course *list* endpoint on every
 * instance, so fall back to the per-course endpoint — it is a small,
 * uncached-but-cheap request and only runs on a full sync.
 */
async function courseTabIds(
  client: CanvasClient,
  course: CanvasCourse,
): Promise<string[] | undefined> {
  const inline = inlineCourseTabIds(course);
  if (inline !== undefined) return inline;
  const tabs = await tolerateDisabledTab<CanvasTab[] | undefined>(
    () => client.getPaginated<CanvasTab>(`/courses/${course.id}/tabs`),
    undefined,
  );
  if (tabs === undefined) return undefined;
  return visibleTabIds(tabs);
}

function inlineCourseTabIds(course: CanvasCourse): string[] | undefined {
  return Array.isArray(course.tabs) ? visibleTabIds(course.tabs) : undefined;
}

function visibleTabIds(tabs: CanvasTab[]): string[] {
  return tabs
    .filter((tab) => tab.hidden !== true)
    .sort((a, b) => a.position - b.position)
    .map((tab) => tab.id);
}

/**
 * The course list endpoint does not reliably honour `include[]=syllabus_body`
 * (UW's instance returns none), so fall back to the single-course endpoint
 * when the list left it out. One small request per active course, full
 * sync only.
 */
async function courseSyllabus(
  client: CanvasClient,
  course: CanvasCourse,
): Promise<string | undefined> {
  if (course.syllabus_body) return course.syllabus_body;
  const full = await tolerateDisabledTab<CanvasCourse | undefined>(
    () =>
      client.get<CanvasCourse>(`/courses/${course.id}`, {
        "include[]": ["syllabus_body"],
      }),
    undefined,
  );
  return full?.syllabus_body ?? undefined;
}

export async function courseInstructors(
  client: CanvasClient,
  courseCanvasId: number,
): Promise<NonNullable<CourseUpsert["instructors"]>> {
  const users = await tolerateDisabledTab(
    () =>
      client.getPaginated<CanvasUser>(`/courses/${courseCanvasId}/users`, {
        "enrollment_type[]": ["teacher", "ta"],
        "include[]": ["email", "enrollments"],
      }),
    [],
  );
  // Canvas enrollment types are "TeacherEnrollment" / "TaEnrollment"; a
  // user with both counts as a teacher.
  return users
    .map((user) => {
      const types = new Set(
        user.enrollments?.map((enrollment) => enrollment.type),
      );
      return {
        name: user.name,
        email: user.email ?? undefined,
        role:
          !types.has("TeacherEnrollment") && types.has("TaEnrollment")
            ? ("ta" as const)
            : ("teacher" as const),
      };
    })
    .sort((a, b) => Number(a.role === "ta") - Number(b.role === "ta"))
    ;
}

/**
 * The course's letter scheme, when it has one and Canvas lets a student
 * read it. Account-level standards often 401 from the course context; the
 * UI then falls back to the UW scale.
 */
async function courseGradingScheme(
  client: CanvasClient,
  course: CanvasCourse,
): Promise<CourseUpsert["gradingScheme"]> {
  const standardId = course.grading_standard_id;
  if (standardId === undefined || standardId === null) return undefined;
  const standard = await tolerateDisabledTab<CanvasGradingStandard | undefined>(
    () => client.get<CanvasGradingStandard>(`/courses/${course.id}/grading_standards/${standardId}`),
    undefined,
  );
  const scheme = standard?.grading_scheme
    ?.filter((entry) => typeof entry.value === "number" && entry.name.trim() !== "")
    .map((entry) => ({ name: entry.name, value: entry.value }))
    .sort((a, b) => b.value - a.value);
  return scheme !== undefined && scheme.length > 0 ? scheme : undefined;
}

function mapCourse(
  course: CanvasCourse,
  tabs: string[] | undefined,
  enrollmentState: "active" | "completed",
  instructors: CourseUpsert["instructors"],
  gradingScheme: CourseUpsert["gradingScheme"],
): CourseUpsert {
  // Only the student enrollment's totals are ours to show; a TA or designer
  // enrollment on the same course reports someone else's (or no) scores.
  const enrollment = course.enrollments?.find(
    (candidate) => candidate.type === "student",
  );
  const hideFinalGrades = course.hide_final_grades === true;
  return {
    canvasId: course.id,
    name: course.name ?? "Untitled course",
    courseCode: course.course_code ?? "",
    term: course.term?.name,
    termId: course.term?.id,
    termStartAt: toMillis(course.term?.start_at),
    termEndAt: toMillis(course.term?.end_at),
    startAt: toMillis(course.start_at),
    endAt: toMillis(course.end_at),
    isFavorite: course.is_favorite,
    defaultView: course.default_view,
    tabs,
    syllabusBody: course.syllabus_body ?? undefined,
    imageUrl: course.image_download_url ?? undefined,
    enrollmentState,
    instructors,
    currentScore: hideFinalGrades
      ? undefined
      : (enrollment?.computed_current_score ?? undefined),
    currentGrade: hideFinalGrades
      ? undefined
      : (enrollment?.computed_current_grade ?? undefined),
    finalScore: hideFinalGrades
      ? undefined
      : (enrollment?.computed_final_score ?? undefined),
    finalGrade: hideFinalGrades
      ? undefined
      : (enrollment?.computed_final_grade ?? undefined),
    hideFinalGrades: course.hide_final_grades,
    applyAssignmentGroupWeights: course.apply_assignment_group_weights,
    gradingScheme,
  };
}

function mapAssignment(
  assignment: CanvasAssignment,
  supplementalSubmission?: CanvasSubmission,
): AssignmentUpsert {
  const submission = assignment.submission
    ? {
        ...assignment.submission,
        submission_comments:
          supplementalSubmission?.submission_comments ??
          assignment.submission.submission_comments,
      }
    : supplementalSubmission;
  return {
    canvasId: assignment.id,
    name: assignment.name,
    description: assignment.description ?? undefined,
    dueAt: toMillis(assignment.due_at),
    unlockAt: toMillis(assignment.unlock_at),
    lockAt: toMillis(assignment.lock_at),
    pointsPossible: assignment.points_possible ?? undefined,
    gradingType: assignment.grading_type,
    assignmentGroupCanvasId: assignment.assignment_group_id,
    position: assignment.position,
    htmlUrl: assignment.html_url,
    submissionTypes: assignment.submission_types ?? [],
    allowedExtensions: assignment.allowed_extensions?.length ? assignment.allowed_extensions : undefined,
    quizCanvasId: assignment.quiz_id,
    discussionCanvasId: assignment.discussion_topic?.id,
    lockedForUser: assignment.locked_for_user,
    omitFromFinalGrade: assignment.omit_from_final_grade,
    submission: submission ? mapSubmission(submission) : undefined,
    scoreStatistics: assignment.score_statistics
      ? {
          min: assignment.score_statistics.min,
          max: assignment.score_statistics.max,
          mean: assignment.score_statistics.mean,
          median: assignment.score_statistics.median ?? undefined,
          lowerQuartile: assignment.score_statistics.lower_q ?? undefined,
          upperQuartile: assignment.score_statistics.upper_q ?? undefined,
        }
      : undefined,
    canvasCreatedAt: toMillis(assignment.created_at),
    canvasUpdatedAt: toMillis(assignment.updated_at),
  };
}

export function mapSubmission(submission: CanvasSubmission) {
  return {
    submittedAt: toMillis(submission.submitted_at),
    workflowState: submission.workflow_state,
    score: submission.score ?? undefined,
    grade: submission.grade ?? undefined,
    late: submission.late,
    missing: submission.missing,
    excused: submission.excused === true ? true : undefined,
    postedAt: toMillis(submission.posted_at),
    comments: submission.submission_comments?.flatMap((comment) => {
      const createdAt = toMillis(comment.created_at);
      if (createdAt === undefined) return [];
      return [
        {
          authorName: comment.author_name,
          comment: comment.comment,
          createdAt,
        },
      ];
    }),
  };
}

function parseContextCourseId(
  contextCode: string | undefined,
): number | undefined {
  if (contextCode === undefined || !contextCode.startsWith("course_")) {
    return undefined;
  }
  const id = Number.parseInt(contextCode.slice("course_".length), 10);
  return Number.isNaN(id) ? undefined : id;
}

function chunked<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}
