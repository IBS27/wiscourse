import { v } from "convex/values";
import { omit } from "convex-helpers";
import { query } from "./_generated/server";
import { announcementExcerpt, compactListsEnabled } from "./lib/listSummaries";
import schema from "./schema";

const DEFAULT_ANNOUNCEMENT_LIMIT = 30;
const announcementItem = v.object({
  _id: v.id("discussions"),
  _creationTime: v.number(),
  ...schema.tables.discussions.validator.fields,
  courseName: v.string(),
});

const announcementSummaryItem = v.object({
  _id: v.id("discussions"),
  _creationTime: v.number(),
  ...omit(schema.tables.discussions.validator.fields, ["message", "syncedAt"]),
  excerpt: v.optional(v.string()),
  courseName: v.string(),
});

/** Newest activity on a topic: a reply if there is one, else its posting. */
function activityAt(discussion: { lastReplyAt?: number; postedAt?: number }): number {
  return Math.max(discussion.lastReplyAt ?? 0, discussion.postedAt ?? 0);
}

/**
 * The cross-course or per-course announcement feed, newest first.
 * Reads compact `discussionSummaries` (no full HTML messages — the UI
 * fetches `discussions.get` only when a row is expanded).
 */
export const announcements = query({
  args: {
    limit: v.optional(v.number()),
    courseCanvasId: v.optional(v.number()),
  },
  returns: v.array(announcementSummaryItem),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) return [];
    const limit = args.limit ?? DEFAULT_ANNOUNCEMENT_LIMIT;
    const courseCanvasId = args.courseCanvasId;
    const compact = await compactListsEnabled(ctx);
    const courseTable = compact ? "courseSummaries" : "courses";
    const [summaryRows, courses] = await Promise.all([
      courseCanvasId === undefined
        ? ctx.db
            .query("discussionSummaries")
            .withIndex("by_user_announcement_postedAt", (q) =>
              q.eq("userId", identity.subject).eq("isAnnouncement", true),
            )
            .order("desc")
            .take(limit)
        : ctx.db
            .query("discussionSummaries")
            .withIndex("by_user_course_announcement_postedAt", (q) =>
              q
                .eq("userId", identity.subject)
                .eq("courseCanvasId", courseCanvasId)
                .eq("isAnnouncement", true),
            )
            .order("desc")
            .take(limit),
      courseCanvasId === undefined
        ? ctx.db
            .query(courseTable)
            .withIndex("by_user", (q) => q.eq("userId", identity.subject))
            .collect()
        : ctx.db
            .query(courseTable)
            .withIndex("by_user_canvasId", (q) =>
              q
                .eq("userId", identity.subject)
                .eq("canvasId", courseCanvasId),
            )
            .unique()
            .then((course) => (course === null ? [] : [course])),
    ]);
    const courseNames = new Map(courses.map((c) => [c.canvasId, c.name]));

    if (summaryRows.length > 0) {
      return summaryRows.map((row) => ({
        _id: row.sourceId,
        _creationTime: row.sourceCreatedAt,
        userId: row.userId,
        courseCanvasId: row.courseCanvasId,
        canvasId: row.canvasId,
        title: row.title,
        isAnnouncement: row.isAnnouncement,
        postedAt: row.postedAt,
        lastReplyAt: row.lastReplyAt,
        dueAt: row.dueAt,
        assignmentCanvasId: row.assignmentCanvasId,
        authorName: row.authorName,
        unreadCount: row.unreadCount,
        readState: row.readState,
        locked: row.locked,
        pinned: row.pinned,
        htmlUrl: row.htmlUrl,
        excerpt: row.excerpt,
        courseName: courseNames.get(row.courseCanvasId) ?? "Unknown course",
      }));
    }

    const fallbackRows =
      courseCanvasId === undefined
        ? await ctx.db
            .query("discussions")
            .withIndex("by_user_announcement_postedAt", (q) =>
              q.eq("userId", identity.subject).eq("isAnnouncement", true),
            )
            .order("desc")
            .take(limit)
        : await ctx.db
            .query("discussions")
            .withIndex("by_user_course_announcement_postedAt", (q) =>
              q
                .eq("userId", identity.subject)
                .eq("courseCanvasId", courseCanvasId)
                .eq("isAnnouncement", true),
            )
            .order("desc")
            .take(limit);

    return fallbackRows.map((row) => ({
      _id: row._id,
      _creationTime: row._creationTime,
      userId: row.userId,
      courseCanvasId: row.courseCanvasId,
      canvasId: row.canvasId,
      title: row.title,
      isAnnouncement: row.isAnnouncement,
      postedAt: row.postedAt,
      lastReplyAt: row.lastReplyAt,
      dueAt: row.dueAt,
      assignmentCanvasId: row.assignmentCanvasId,
      authorName: row.authorName,
      unreadCount: row.unreadCount,
      readState: row.readState,
      locked: row.locked,
      pinned: row.pinned,
      htmlUrl: row.htmlUrl,
      excerpt: announcementExcerpt(row.message),
      courseName: courseNames.get(row.courseCanvasId) ?? "Unknown course",
    }));
  },
});

/**
 * Every topic in one course — announcements included, flagged by
 * `isAnnouncement` — pinned first, then by most recent activity.
 */
export const listByCourse = query({
  args: { courseCanvasId: v.number() },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) return [];
    const summaries = await ctx.db
      .query("discussionSummaries")
      .withIndex("by_user_course", (q) =>
        q
          .eq("userId", identity.subject)
          .eq("courseCanvasId", args.courseCanvasId),
      )
      .collect();
    if (summaries.length > 0) {
      return summaries.sort((a, b) => {
        const pinned = Number(b.pinned ?? false) - Number(a.pinned ?? false);
        return pinned !== 0 ? pinned : activityAt(b) - activityAt(a);
      });
    }
    const rows = await ctx.db
      .query("discussions")
      .withIndex("by_user_course", (q) =>
        q
          .eq("userId", identity.subject)
          .eq("courseCanvasId", args.courseCanvasId),
      )
      .collect();
    return rows.sort((a, b) => {
      const pinned = Number(b.pinned ?? false) - Number(a.pinned ?? false);
      return pinned !== 0 ? pinned : activityAt(b) - activityAt(a);
    });
  },
});

/** One topic (announcement or discussion) by Canvas id, body included. */
export const get = query({
  args: { canvasId: v.number() },
  returns: v.union(announcementItem, v.null()),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) return null;
    const [row, compact] = await Promise.all([
      ctx.db
        .query("discussions")
        .withIndex("by_user_canvasId", (q) =>
          q.eq("userId", identity.subject).eq("canvasId", args.canvasId),
        )
        .unique(),
      compactListsEnabled(ctx),
    ]);
    if (row === null) return null;
    const course = await ctx.db
      .query(compact ? "courseSummaries" : "courses")
      .withIndex("by_user_canvasId", (q) =>
        q.eq("userId", identity.subject).eq("canvasId", row.courseCanvasId),
      )
      .unique();
    return { ...row, courseName: course?.name ?? "Unknown course" };
  },
});
