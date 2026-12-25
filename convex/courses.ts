import { omit } from "convex-helpers";
import { compactListsEnabled } from "./lib/listSummaries";
import { v, type Infer } from "convex/values";
import { mutation, query, type MutationCtx } from "./_generated/server";
import { COURSE_COLORS, courseColor } from "./lib/fields";
import { coursesTable } from "./lib/mirrorTables";
import { requireUserId } from "./lib/auth";
import { parseSyllabusFacts } from "./lib/syllabusFacts";
import { getSeenByIds } from "./seenState";
import { DAY_MS } from "./lib/time";
import { bumpIcsRevision } from "./lib/projections";

const FRESH_FILE_WINDOW_MS = 14 * DAY_MS;

const syllabusFacts = v.object({
  meets: v.optional(v.string()),
  location: v.optional(v.string()),
  officeHours: v.optional(v.string()),
  textbook: v.optional(v.string()),
});
const courseFields = {
  _id: v.id("courses"),
  _creationTime: v.number(),
  ...coursesTable.validator.fields,
};
const courseListItem = v.object({
  ...omit(courseFields, ["syncedAt", "syllabusBody"]),
  color: courseColor,
  nickname: v.optional(v.string()),
  position: v.optional(v.number()),
  hidden: v.boolean(),
});

/**
 * Courses with their local-only presentation (colour, nickname, order,
 * hidden) folded in. A course with no saved colour gets one from the
 * palette by its position in the canvasId order, so colours are stable
 * across syncs without a write.
 */
export const list = query({
  args: {},
  returns: v.array(courseListItem),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) return [];
    const userId = identity.subject;
    const compact = await compactListsEnabled(ctx);
    const [courses, prefs] = await Promise.all([
      ctx.db
        .query(compact ? "courseSummaries" : "courses")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .collect(),
      ctx.db
        .query("coursePrefs")
        .withIndex("by_user_course", (q) => q.eq("userId", userId))
        .collect(),
    ]);
    const prefByCourse = new Map(prefs.map((p) => [p.courseCanvasId, p]));

    // `syllabusBody` is unbounded instructor HTML; keep it out of the list
    // payload and let `get` fetch it for the one course being viewed.
    return courses
      .sort((a, b) => a.canvasId - b.canvasId)
      .map((course, index) => {
        const pref = prefByCourse.get(course.canvasId);
        return {
          ...("sourceId" in course
            ? { ...omit(course, ["_id", "_creationTime", "sourceId", "sourceCreatedAt"]), _id: course.sourceId, _creationTime: course.sourceCreatedAt }
            : omit(course, ["syncedAt", "syllabusBody"])),
          enrollmentState: course.enrollmentState ?? "active",
          color: pref?.color ?? COURSE_COLORS[index % COURSE_COLORS.length],
          nickname: pref?.nickname,
          position: pref?.position,
          hidden: pref?.hidden ?? false,
        };
      })
      .sort((a, b) => {
        if (a.position !== b.position) {
          return (a.position ?? Infinity) - (b.position ?? Infinity);
        }
        return a.name.localeCompare(b.name);
      });
  },
});

/** The single course, syllabus included. Fetched only when one is opened. */
export const get = query({
  args: { canvasId: v.number() },
  returns: v.union(v.object(courseFields), v.null()),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) return null;
    return await ctx.db
      .query("courses")
      .withIndex("by_user_canvasId", (q) =>
        q.eq("userId", identity.subject).eq("canvasId", args.canvasId),
      )
      .unique();
  },
});

/**
 * Just the parsed syllabus facts — what a course row or header needs,
 * without shipping the syllabus HTML that `get` carries.
 */
export const facts = query({
  args: { canvasId: v.number() },
  returns: v.union(syllabusFacts, v.null()),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) return null;
    const compact = await compactListsEnabled(ctx);
    if (compact) {
      const summary = await ctx.db
        .query("courseSummaries")
        .withIndex("by_user_canvasId", (q) =>
          q.eq("userId", identity.subject).eq("canvasId", args.canvasId),
        )
        .unique();
      if (summary === null) return null;
      if (summary.syllabusFacts !== undefined) return summary.syllabusFacts;
    }
    const course = await ctx.db
      .query("courses")
      .withIndex("by_user_canvasId", (q) =>
        q.eq("userId", identity.subject).eq("canvasId", args.canvasId),
      )
      .unique();
    if (course === null) return null;
    return course.syllabusFacts ?? parseSyllabusFacts(course.syllabusBody);
  },
});

export const hub = query({
  args: { canvasId: v.number() },
  returns: v.union(
    v.object({
      gradedCount: v.number(),
      assignmentCount: v.number(),
      heaviestGroup: v.optional(
        v.object({ name: v.string(), weight: v.number() }),
      ),
      currentScore: v.optional(v.number()),
      currentGrade: v.optional(v.string()),
      newFiles: v.number(),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) return null;
    const userId = identity.subject;
    const since = Date.now() - FRESH_FILE_WINDOW_MS;

    // 2-doc materialized fast path (courseGradeSummaries + courseHubMeta).
    const [gradeSummary, hubMeta] = await Promise.all([
      ctx.db
        .query("courseGradeSummaries")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", userId).eq("courseCanvasId", args.canvasId),
        )
        .unique(),
      ctx.db
        .query("courseHubMeta")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", userId).eq("courseCanvasId", args.canvasId),
        )
        .unique(),
    ]);

    if (gradeSummary !== null && hubMeta !== null) {
      const candidateFileIds = hubMeta.recentFiles
        .filter((f) => f.at >= since)
        .map((f) => f.canvasId);
      const seenFiles = await getSeenByIds(ctx, userId, "file", candidateFileIds);
      let newFiles = 0;
      for (const canvasId of candidateFileIds) {
        if (!seenFiles.has(canvasId)) newFiles++;
      }
      return {
        newFiles,
        gradedCount: gradeSummary.gradedCount,
        assignmentCount: gradeSummary.assignmentCount,
        heaviestGroup: gradeSummary.heaviestGroup,
        currentScore: gradeSummary.course.currentScore,
        currentGrade: gradeSummary.course.currentGrade,
      };
    }

    const compact = await compactListsEnabled(ctx);
    const [course, assignments, groups, recentFiles, undatedFiles] = await Promise.all([
      ctx.db
        .query(compact ? "courseSummaries" : "courses")
        .withIndex("by_user_canvasId", (q) =>
          q.eq("userId", userId).eq("canvasId", args.canvasId),
        )
        .unique(),
      ctx.db
        .query(compact ? "assignmentSummaries" : "assignments")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", userId).eq("courseCanvasId", args.canvasId),
        )
        .collect(),
      ctx.db
        .query("assignmentGroups")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", userId).eq("courseCanvasId", args.canvasId),
        )
        .collect(),
      ctx.db
        .query("files")
        .withIndex("by_user_course_updatedAt", (q) =>
          q.eq("userId", userId).eq("courseCanvasId", args.canvasId).gte("updatedAt", since),
        )
        .collect(),
      ctx.db
        .query("files")
        .withIndex("by_user_course_updatedAt", (q) =>
          q.eq("userId", userId).eq("courseCanvasId", args.canvasId).eq("updatedAt", undefined),
        )
        .collect(),
    ]);
    if (course === null) return null;
    const weightedGroups = course.applyAssignmentGroupWeights
      ? groups.filter(
          (group): group is typeof group & { groupWeight: number } =>
            group.groupWeight !== undefined && group.groupWeight > 0,
        )
      : [];
    const heaviest = weightedGroups.sort(
      (a, b) => b.groupWeight - a.groupWeight,
    )[0];
    const hideTotals = course.hideFinalGrades === true;

    const candidateFileIds: number[] = [];
    for (const file of recentFiles) {
      if (file.hidden !== true) candidateFileIds.push(file.canvasId);
    }
    for (const file of undatedFiles) {
      if (file.hidden !== true && file.modifiedAt !== undefined && file.modifiedAt >= since) {
        candidateFileIds.push(file.canvasId);
      }
    }

    const seenFiles = await getSeenByIds(ctx, userId, "file", candidateFileIds);
    let newFiles = 0;
    for (const canvasId of candidateFileIds) {
      if (!seenFiles.has(canvasId)) newFiles++;
    }

    return {
      newFiles,
      gradedCount: assignments.filter(
        (assignment) => assignment.submission?.postedAt !== undefined,
      ).length,
      assignmentCount: assignments.length,
      heaviestGroup: heaviest
        ? { name: heaviest.name, weight: heaviest.groupWeight }
        : undefined,
      currentScore: hideTotals ? undefined : course.currentScore,
      currentGrade: hideTotals ? undefined : course.currentGrade,
    };
  },
});

export interface CoursePrefsPatch {
  color?: Infer<typeof courseColor>;
  nickname?: string | null;
  hidden?: boolean;
  position?: number | null;
}

/** Local presentation only; nothing here reaches Canvas. */
export async function patchCoursePrefs(
  ctx: MutationCtx,
  userId: string,
  courseCanvasId: number,
  rest: CoursePrefsPatch,
): Promise<void> {
  const patch = {
    ...(rest.color !== undefined && { color: rest.color }),
    ...(rest.nickname !== undefined && { nickname: rest.nickname?.trim() || undefined }),
    ...(rest.hidden !== undefined && { hidden: rest.hidden }),
    ...(rest.position !== undefined && { position: rest.position ?? undefined }),
  };
  const existing = await ctx.db
    .query("coursePrefs")
    .withIndex("by_user_course", (q) =>
      q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
    )
    .unique();
  if (existing) await ctx.db.patch(existing._id, patch);
  else await ctx.db.insert("coursePrefs", { userId, courseCanvasId, ...patch });
  if (rest.hidden !== undefined || rest.nickname !== undefined) {
    await bumpIcsRevision(ctx, userId);
  }
}

export const setPrefs = mutation({
  args: {
    courseCanvasId: v.number(),
    color: v.optional(courseColor),
    nickname: v.optional(v.union(v.string(), v.null())),
    hidden: v.optional(v.boolean()),
    position: v.optional(v.union(v.number(), v.null())),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    const { courseCanvasId, ...rest } = args;
    await patchCoursePrefs(ctx, userId, courseCanvasId, rest);
    return null;
  },
});
