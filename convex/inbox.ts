import { compactListsEnabled, sourceOrder, announcementExcerpt } from "./lib/listSummaries";
import { v, type Infer } from "convex/values";
import { mutation, query, type QueryCtx, type MutationCtx } from "./_generated/server";
import { requireUserId } from "./lib/auth";
import { gradeVersion, upsertSeen } from "./seenState";
import { DAY_MS } from "./lib/time";
import { scoreStatisticsFields } from "./schema";
import { activeCourseIds } from "./lib/courses";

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

// A recent grade can belong to an old assignment. Merge both indexed paths
// and retain source creation order so equal-time items keep their old order.
async function activeAssignments(ctx: QueryCtx | MutationCtx, userId: string, courseIds: Set<number>, now: number, compact: boolean) {
  const table = compact ? "assignmentSummaries" : "assignments";
  const [recent, graded] = await Promise.all([
    ctx.db.query(table).withIndex("by_user_createdAt", (q) =>
      q.eq("userId", userId).gte("canvasCreatedAt", now - NEW_ASSIGNMENT_WINDOW_MS)).collect(),
    ctx.db.query(table).withIndex("by_user_postedAt", (q) =>
      q.eq("userId", userId).gte("submission.postedAt", now - GRADE_WINDOW_MS)).collect(),
  ]);
  const courseOrder = new Map([...courseIds].map((id, i) => [id, i]));
  return [...new Map([...recent, ...graded].map((row) => [row.canvasId, row])).values()]
    .filter((row) => courseIds.has(row.courseCanvasId))
    .sort((a, b) => courseOrder.get(a.courseCanvasId)! - courseOrder.get(b.courseCanvasId)! ||
      sourceOrder(a) - sourceOrder(b));
}

async function buildFeed(ctx: QueryCtx | MutationCtx, userId: string, now: number): Promise<FeedItem[]> {
  const items: FeedItem[] = [];
  const compact = await compactListsEnabled(ctx);
  const discussionTable = compact ? "discussionSummaries" : "discussions";
  const assignmentTable = compact ? "assignmentSummaries" : "assignments";

  const [activeIds, announcements, recentAssignments, gradedAssignments, changes, recentSeen] = await Promise.all([
    activeCourseIds(ctx, userId, compact),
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
    // Every feed item is at most 30 days old, so any matching seenState row
    // falls within a single bounded by_user_seenAt scan (skipping all historical
    // semesters in one indexed query).
    ctx.db
      .query("seenState")
      .withIndex("by_user_seenAt", (q) =>
        q.eq("userId", userId).gte("seenAt", now - 35 * DAY_MS),
      )
      .collect(),
  ]);
  void activeAssignments;

  const seenDiscussions = new Map<number, (typeof recentSeen)[number]>();
  const seenAssignments = new Map<number, (typeof recentSeen)[number]>();
  const seenGrades = new Map<number, (typeof recentSeen)[number]>();
  const seenChanges = new Map<number, (typeof recentSeen)[number]>();
  for (const row of recentSeen) {
    if (row.kind === "discussion") seenDiscussions.set(row.canvasId, row);
    else if (row.kind === "assignment") seenAssignments.set(row.canvasId, row);
    else if (row.kind === "grade") seenGrades.set(row.canvasId, row);
    else if (row.kind === "assignmentChange") seenChanges.set(row.canvasId, row);
  }

  const visibleAnnouncements = announcements
    .filter((a) => a.postedAt !== undefined && activeIds.has(a.courseCanvasId))
    .sort((a, b) => (a.postedAt ?? 0) - (b.postedAt ?? 0) || sourceOrder(a) - sourceOrder(b));

  const courseOrder = new Map([...activeIds].map((id, i) => [id, i]));
  const assignments = [...new Map([...recentAssignments, ...gradedAssignments].map((row) => [row.canvasId, row])).values()]
    .filter((row) => activeIds.has(row.courseCanvasId))
    .sort((a, b) => courseOrder.get(a.courseCanvasId)! - courseOrder.get(b.courseCanvasId)! ||
      sourceOrder(a) - sourceOrder(b));

  const assignmentById = new Map(
    assignments.map((assignment) => [assignment.canvasId, assignment]),
  );
  const visibleChanges = changes.filter((c) => activeIds.has(c.courseCanvasId));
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
      seen: seenDiscussions.has(a.canvasId),
      htmlUrl: a.htmlUrl,
    });
  }

  for (const a of assignments) {
    const postedAt = a.submission?.postedAt;
    const seen = seenAssignments.get(a.canvasId);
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
        // Existing assignment rows supply the grade history until first changed.
        seen: (seenGrades.get(a.canvasId) ?? seen)?.seenVersion === version,
        seenVersion: version,
        htmlUrl: a.htmlUrl,
        score: a.submission?.score,
        grade: a.submission?.grade,
        pointsPossible: a.pointsPossible,
      });
    }
    // Rows synced before we stored Canvas's created_at have no date and
    // are never "new".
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
        Number(seenChanges.get(change.assignmentCanvasId)?.seenVersion ?? 0) >=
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
    await Promise.all(
      [...byKey.values()].map((entry) =>
        upsertSeen(ctx, userId, entry.kind, entry.canvasId, entry.seenVersion),
      ),
    );
    return null;
  },
});
