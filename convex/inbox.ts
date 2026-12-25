import { compactListsEnabled, sourceOrder, announcementExcerpt } from "./lib/listSummaries";
import { v, type Infer } from "convex/values";
import { mutation, query, type QueryCtx, type MutationCtx } from "./_generated/server";
import { requireUserId } from "./lib/auth";
import { gradeVersion, upsertSeen } from "./seenState";
import { DAY_MS } from "./lib/time";
import { scoreStatisticsFields } from "./lib/fields";
import { activeCourseIds } from "./lib/courses";
import { syncInboxSeenEntries } from "./lib/projections";

const ANNOUNCEMENT_WINDOW_MS = 30 * DAY_MS;
const GRADE_WINDOW_MS = 30 * DAY_MS;
const NEW_ASSIGNMENT_WINDOW_MS = 7 * DAY_MS;

export const feedItem = v.object({
  key: v.string(),
  type: v.union(
    v.literal("announcement"),
    v.literal("grade"),
    v.literal("assignment"),
    v.literal("change"),
  ),
  canvasId: v.number(),
  courseCanvasId: v.number(),
  title: v.string(),
  subtitle: v.optional(v.string()),
  at: v.number(),
  seen: v.boolean(),
  // Passed back to markSeen so a regrade shows as new again.
  seenVersion: v.optional(v.string()),
  htmlUrl: v.string(),
  // Grades only; present only when posted.
  score: v.optional(v.number()),
  grade: v.optional(v.string()),
  pointsPossible: v.optional(v.number()),
  change: v.optional(
    v.object({
      field: v.union(v.literal("dueAt"), v.literal("pointsPossible")),
      before: v.optional(v.number()),
      after: v.optional(v.number()),
    }),
  ),
});
export type FeedItem = Infer<typeof feedItem>;

async function loadInboxSeen(
  ctx: QueryCtx | MutationCtx,
  userId: string,
  now: number,
): Promise<{
  discussion: Map<number, boolean>;
  assignment: Map<number, { seenVersion?: string }>;
  grade: Map<number, { seenVersion?: string }>;
  assignmentChange: Map<number, { seenVersion?: string }>;
}> {
  // 1-doc fast path: read compact inboxSeenState (never invalidated by file/module clicks).
  const cached = await ctx.db
    .query("inboxSeenState")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
  if (cached !== null) {
    const discussion = new Map<number, boolean>();
    for (const e of cached.discussion) discussion.set(e.id, true);
    const assignment = new Map<number, { seenVersion?: string }>();
    for (const e of cached.assignment) assignment.set(e.id, { seenVersion: e.seenVersion });
    const grade = new Map<number, { seenVersion?: string }>();
    for (const e of cached.grade) grade.set(e.id, { seenVersion: e.seenVersion });
    const assignmentChange = new Map<number, { seenVersion?: string }>();
    for (const e of cached.assignmentChange) {
      assignmentChange.set(e.id, { seenVersion: e.seenVersion });
    }
    return { discussion, assignment, grade, assignmentChange };
  }

  // Fallback: 4 indexed kind-scoped queries (never reads file/moduleItem seen rows).
  const cutoff = now - 35 * DAY_MS;
  const [discRows, assignRows, gradeRows, changeRows] = await Promise.all([
    ctx.db
      .query("seenState")
      .withIndex("by_user_kind_seenAt", (q) =>
        q.eq("userId", userId).eq("kind", "discussion").gte("seenAt", cutoff),
      )
      .collect(),
    ctx.db
      .query("seenState")
      .withIndex("by_user_kind_seenAt", (q) =>
        q.eq("userId", userId).eq("kind", "assignment").gte("seenAt", cutoff),
      )
      .collect(),
    ctx.db
      .query("seenState")
      .withIndex("by_user_kind_seenAt", (q) =>
        q.eq("userId", userId).eq("kind", "grade").gte("seenAt", cutoff),
      )
      .collect(),
    ctx.db
      .query("seenState")
      .withIndex("by_user_kind_seenAt", (q) =>
        q.eq("userId", userId).eq("kind", "assignmentChange").gte("seenAt", cutoff),
      )
      .collect(),
  ]);
  return {
    discussion: new Map(discRows.map((r) => [r.canvasId, true])),
    assignment: new Map(assignRows.map((r) => [r.canvasId, { seenVersion: r.seenVersion }])),
    grade: new Map(gradeRows.map((r) => [r.canvasId, { seenVersion: r.seenVersion }])),
    assignmentChange: new Map(changeRows.map((r) => [r.canvasId, { seenVersion: r.seenVersion }])),
  };
}

async function buildFeed(ctx: QueryCtx | MutationCtx, userId: string, now: number): Promise<FeedItem[]> {
  // Per-course fast path: use materialized courseInboxSnapshots for every active
  // course that has one, and fall back to source tables only for missing courses.
  const compact = await compactListsEnabled(ctx);
  const [snapshots, seenState, activeIds] = await Promise.all([
    ctx.db
      .query("courseInboxSnapshots")
      .withIndex("by_user_active", (q) => q.eq("userId", userId).eq("active", true))
      .collect(),
    loadInboxSeen(ctx, userId, now),
    activeCourseIds(ctx, userId, compact),
  ]);

  const snapshotByCourse = new Map(snapshots.map((s) => [s.courseCanvasId, s]));
  const items: FeedItem[] = [];
  const missingIds = new Set<number>();

  const annCutoff = now - ANNOUNCEMENT_WINDOW_MS;
  const gradeCutoff = now - GRADE_WINDOW_MS;
  const newCutoff = now - NEW_ASSIGNMENT_WINDOW_MS;
  const changeCutoff = now - 30 * DAY_MS;

  for (const courseCanvasId of activeIds) {
    const snap = snapshotByCourse.get(courseCanvasId);
    if (snap === undefined) {
      missingIds.add(courseCanvasId);
      continue;
    }
    for (const entry of snap.items) {
      if (entry.kind === "announcement") {
        if (entry.at < annCutoff) continue;
        items.push({
          key: `announcement:${entry.canvasId}`,
          type: "announcement",
          canvasId: entry.canvasId,
          courseCanvasId,
          title: entry.title,
          subtitle: entry.subtitle,
          at: entry.at,
          seen: seenState.discussion.has(entry.canvasId),
          htmlUrl: entry.htmlUrl,
        });
      } else if (entry.kind === "grade") {
        if (entry.at < gradeCutoff) continue;
        const seenAssign = seenState.assignment.get(entry.canvasId);
        const version = gradeVersion(entry.at);
        items.push({
          key: `grade:${entry.canvasId}`,
          type: "grade",
          canvasId: entry.canvasId,
          courseCanvasId,
          title: entry.title,
          subtitle: entry.grade,
          at: entry.at,
          seen: (seenState.grade.get(entry.canvasId) ?? seenAssign)?.seenVersion === version,
          seenVersion: version,
          htmlUrl: entry.htmlUrl,
          score: entry.score,
          grade: entry.grade,
          pointsPossible: entry.pointsPossible,
        });
      } else if (entry.kind === "newAssignment") {
        if (entry.at < newCutoff) continue;
        items.push({
          key: `assignment:${entry.canvasId}`,
          type: "assignment",
          canvasId: entry.canvasId,
          courseCanvasId,
          title: entry.title,
          at: entry.at,
          seen: seenState.assignment.has(entry.canvasId),
          htmlUrl: entry.htmlUrl,
          pointsPossible: entry.pointsPossible,
        });
      } else {
        if (entry.at < changeCutoff) continue;
        items.push({
          key: `change:${entry.canvasId}:${entry.at}`,
          type: "change",
          canvasId: entry.canvasId,
          courseCanvasId,
          title: entry.title,
          subtitle: entry.field === "dueAt" ? "Due date moved" : "Points changed",
          at: entry.at,
          seen: Number(seenState.assignmentChange.get(entry.canvasId)?.seenVersion ?? 0) >= entry.at,
          seenVersion: String(entry.at),
          htmlUrl: entry.htmlUrl,
          change: {
            field: entry.field,
            before: entry.before,
            after: entry.after,
          },
        });
      }
    }
  }

  if (missingIds.size === 0) {
    return items.sort((x, y) => y.at - x.at);
  }

  // Fallback only for active courses not yet materialized into courseInboxSnapshots.
  const discussionTable = compact ? "discussionSummaries" : "discussions";
  const assignmentTable = compact ? "assignmentSummaries" : "assignments";

  const [announcements, recentAssignments, gradedAssignments, changes] = await Promise.all([
    ctx.db
      .query(discussionTable)
      .withIndex("by_user_announcement_postedAt", (q) =>
        q.eq("userId", userId).eq("isAnnouncement", true)
          .gte("postedAt", now - ANNOUNCEMENT_WINDOW_MS),
      )
      .collect(),
    ctx.db
      .query(assignmentTable)
      .withIndex("by_user_createdAt", (q) =>
        q.eq("userId", userId).gte("canvasCreatedAt", now - NEW_ASSIGNMENT_WINDOW_MS),
      )
      .collect(),
    ctx.db
      .query(assignmentTable)
      .withIndex("by_user_postedAt", (q) =>
        q.eq("userId", userId).gte("submission.postedAt", now - GRADE_WINDOW_MS),
      )
      .collect(),
    ctx.db
      .query("assignmentChanges")
      .withIndex("by_user_changedAt", (q) =>
        q.eq("userId", userId).gte("changedAt", now - 30 * DAY_MS),
      )
      .collect(),
  ]);

  const visibleAnnouncements = announcements
    .filter((a) => a.postedAt !== undefined && missingIds.has(a.courseCanvasId))
    .sort((a, b) => (a.postedAt ?? 0) - (b.postedAt ?? 0) || sourceOrder(a) - sourceOrder(b));

  const courseOrder = new Map([...missingIds].map((id, i) => [id, i]));
  const assignments = [...new Map([...recentAssignments, ...gradedAssignments].map((row) => [row.canvasId, row])).values()]
    .filter((row) => missingIds.has(row.courseCanvasId))
    .sort((a, b) => courseOrder.get(a.courseCanvasId)! - courseOrder.get(b.courseCanvasId)! ||
      sourceOrder(a) - sourceOrder(b));

  const assignmentById = new Map(
    assignments.map((assignment) => [assignment.canvasId, assignment]),
  );
  const visibleChanges = changes.filter((c) => missingIds.has(c.courseCanvasId));
  const missingChangeAssignmentIds = [
    ...new Set(
      visibleChanges
        .map((c) => c.assignmentCanvasId)
        .filter((id) => !assignmentById.has(id)),
    ),
  ];

  if (missingChangeAssignmentIds.length > 0) {
    const missingAssignments = await Promise.all(
      missingChangeAssignmentIds.map((canvasId) =>
        ctx.db
          .query(assignmentTable)
          .withIndex("by_user_canvasId", (q) => q.eq("userId", userId).eq("canvasId", canvasId))
          .unique(),
      ),
    );
    for (const row of missingAssignments) {
      if (row !== null) assignmentById.set(row.canvasId, row);
    }
  }

  for (const a of visibleAnnouncements) {
    items.push({
      key: `announcement:${a.canvasId}`,
      type: "announcement",
      canvasId: a.canvasId,
      courseCanvasId: a.courseCanvasId,
      title: a.title,
      subtitle: "sourceId" in a ? a.excerpt : announcementExcerpt(a.message),
      at: a.postedAt!,
      seen: seenState.discussion.has(a.canvasId),
      htmlUrl: a.htmlUrl,
    });
  }

  for (const a of assignments) {
    const postedAt = a.submission?.postedAt;
    const seen = seenState.assignment.get(a.canvasId);
    if (postedAt !== undefined && postedAt >= now - GRADE_WINDOW_MS) {
      const version = gradeVersion(postedAt);
      items.push({
        key: `grade:${a.canvasId}`,
        type: "grade",
        canvasId: a.canvasId,
        courseCanvasId: a.courseCanvasId,
        title: a.name,
        subtitle: a.submission?.grade,
        at: postedAt,
        seen: (seenState.grade.get(a.canvasId) ?? seen)?.seenVersion === version,
        seenVersion: version,
        htmlUrl: a.htmlUrl,
        score: a.submission?.score,
        grade: a.submission?.grade,
        pointsPossible: a.pointsPossible,
      });
    }
    const createdAt = a.canvasCreatedAt;
    if (createdAt !== undefined && createdAt >= now - NEW_ASSIGNMENT_WINDOW_MS) {
      items.push({
        key: `assignment:${a.canvasId}`,
        type: "assignment",
        canvasId: a.canvasId,
        courseCanvasId: a.courseCanvasId,
        title: a.name,
        at: createdAt,
        seen: seen !== undefined,
        htmlUrl: a.htmlUrl,
        pointsPossible: a.pointsPossible,
      });
    }
  }

  for (const change of visibleChanges) {
    const assignment = assignmentById.get(change.assignmentCanvasId);
    if (assignment === undefined) continue;
    const version = String(change.changedAt);
    items.push({
      key: `change:${change.assignmentCanvasId}:${change.changedAt}`,
      type: "change",
      canvasId: change.assignmentCanvasId,
      courseCanvasId: change.courseCanvasId,
      title: assignment.name,
      subtitle:
        change.field === "dueAt" ? "Due date moved" : "Points changed",
      at: change.changedAt,
      seen:
        Number(seenState.assignmentChange.get(change.assignmentCanvasId)?.seenVersion ?? 0) >=
        change.changedAt,
      seenVersion: version,
      htmlUrl: assignment.htmlUrl,
      change: {
        field: change.field,
        before: change.before,
        after: change.after,
      },
    });
  }

  return items.sort((x, y) => y.at - x.at);
}

export const feed = query({
  args: { now: v.optional(v.number()) },
  returns: v.array(feedItem),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) return [];
    const userId = identity.subject;
    const now = args.now ?? Date.now();
    return buildFeed(ctx, userId, now);
  },
});

export const gradeDetail = query({
  args: { assignmentCanvasId: v.number() },
  returns: v.union(
    v.object({
      score: v.optional(v.number()),
      pointsPossible: v.optional(v.number()),
      grade: v.optional(v.string()),
      postedAt: v.optional(v.number()),
      scoreStatistics: v.optional(scoreStatisticsFields),
      comments: v.array(
        v.object({
          authorName: v.string(),
          comment: v.string(),
          createdAt: v.number(),
        }),
      ),
      group: v.optional(
        v.object({ name: v.string(), weight: v.optional(v.number()) }),
      ),
      course: v.object({
        currentScore: v.optional(v.number()),
        currentGrade: v.optional(v.string()),
      }),
      todoKey: v.string(),
      htmlUrl: v.string(),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) return null;
    const userId = identity.subject;
    const [assignment, compact] = await Promise.all([
      ctx.db
        .query("assignments")
        .withIndex("by_user_canvasId", (q) =>
          q
            .eq("userId", userId)
            .eq("canvasId", args.assignmentCanvasId),
        )
        .unique(),
      compactListsEnabled(ctx),
    ]);
    if (assignment === null) return null;
    const assignmentGroupCanvasId = assignment.assignmentGroupCanvasId;
    const [course, group] = await Promise.all([
      ctx.db
        .query(compact ? "courseSummaries" : "courses")
        .withIndex("by_user_canvasId", (q) =>
          q
            .eq("userId", userId)
            .eq("canvasId", assignment.courseCanvasId),
        )
        .unique(),
      assignmentGroupCanvasId === undefined
        ? Promise.resolve(null)
        : ctx.db
            .query("assignmentGroups")
            .withIndex("by_user_canvasId", (q) =>
              q
                .eq("userId", userId)
                .eq("canvasId", assignmentGroupCanvasId),
            )
            .unique(),
    ]);
    const posted = assignment.submission?.postedAt !== undefined;
    const showCourseScore = posted && course?.hideFinalGrades !== true;
    return {
      score: posted ? assignment.submission?.score : undefined,
      pointsPossible: assignment.pointsPossible,
      grade: posted ? assignment.submission?.grade : undefined,
      postedAt: assignment.submission?.postedAt,
      scoreStatistics: posted ? assignment.scoreStatistics : undefined,
      comments: posted ? (assignment.submission?.comments ?? []) : [],
      group: group
        ? {
            name: group.name,
            weight: course?.applyAssignmentGroupWeights ? group.groupWeight : undefined,
          }
        : undefined,
      course: {
        currentScore: showCourseScore ? course?.currentScore : undefined,
        currentGrade: showCourseScore ? course?.currentGrade : undefined,
      },
      todoKey: `assignment:${assignment.canvasId}`,
      htmlUrl: assignment.htmlUrl,
    };
  },
});

export const markAllSeen = mutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const items = await buildFeed(ctx, userId, Date.now());
    const unseen = items.filter((item) => !item.seen);
    if (unseen.length === 0) return null;
    // Deduplicate by (kind, canvasId) keeping the highest version (for multiple changes).
    const byKey = new Map<string, { kind: "discussion" | "assignmentChange" | "grade" | "assignment"; canvasId: number; seenVersion?: string }>();
    for (const item of unseen) {
      const kind = item.type === "announcement" ? "discussion" : item.type === "change" ? "assignmentChange" : item.type;
      const key = `${kind}:${item.canvasId}`;
      const prev = byKey.get(key);
      if (!prev || (kind === "assignmentChange" && Number(item.seenVersion ?? 0) > Number(prev.seenVersion ?? 0))) {
        byKey.set(key, { kind, canvasId: item.canvasId, seenVersion: item.seenVersion });
      }
    }
    const entries = [...byKey.values()];
    const seenAt = Date.now();
    await Promise.all([
      ...entries.map((entry) =>
        upsertSeen(ctx, userId, entry.kind, entry.canvasId, entry.seenVersion, false),
      ),
      syncInboxSeenEntries(
        ctx,
        userId,
        entries.map((entry) => ({
          kind: entry.kind,
          canvasId: entry.canvasId,
          seenAt,
          seenVersion: entry.seenVersion,
        })),
      ),
    ]);
    return null;
  },
});
