// The gradebook for one course (and, for the index, every course),
// assembled from three synced tables.
//
// Two Canvas policies are enforced here and nowhere downstream, because a
// value that never leaves the server cannot leak into a UI by accident:
// - A score is withheld until the teacher posts it. `submission.postedAt`
//   is the only signal for that; a graded-but-unposted submission arrives
//   with a score attached and must still read as ungraded.
// - `hideFinalGrades` means the instructor hides course totals entirely.
//
// Arithmetic (subtotals, coverage, what-if) lives in convex/lib/grades.ts
// and runs on the client, so one pure module serves every surface.

import { v } from "convex/values";
import { mutation, query, type QueryCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { gradingSchemeEntry } from "./lib/fields";
import { requireUserId } from "./lib/auth";
import { compactListsEnabled } from "./lib/listSummaries";
import { latestPosted, summarize, type GradeCourse, type GradeGroup, type GradeRow, type Gradebook } from "./lib/grades";
import { patchCourseGradeCutoffs } from "./lib/projections";

const UNGROUPED_CANVAS_ID = 0; // Canvas ids start at 1, so 0 is free
const UNGROUPED_NAME = "Assignments";

type GradeAssignmentDoc = Pick<
  Doc<"assignments">,
  | "canvasId"
  | "name"
  | "pointsPossible"
  | "dueAt"
  | "position"
  | "omitFromFinalGrade"
  | "gradingType"
  | "assignmentGroupCanvasId"
  | "scoreStatistics"
> & {
  submission?: Omit<NonNullable<Doc<"assignments">["submission"]>, "comments">;
};

type GradeCourseDoc = Pick<
  Doc<"courses">,
  | "canvasId"
  | "enrollmentState"
  | "currentScore"
  | "currentGrade"
  | "finalScore"
  | "finalGrade"
  | "hideFinalGrades"
  | "applyAssignmentGroupWeights"
  | "gradingScheme"
>;

export function gradeRow(assignment: GradeAssignmentDoc): GradeRow {
  const submission = assignment.submission;
  const posted = submission?.postedAt !== undefined;
  // An excusal is a grading decision like any other: it shows once posted.
  const excused =
    posted && (submission?.excused === true || submission?.grade === "EX");
  return {
    canvasId: assignment.canvasId,
    name: assignment.name,
    pointsPossible: assignment.pointsPossible,
    dueAt: assignment.dueAt,
    omitFromFinalGrade: assignment.omitFromFinalGrade,
    gradingType: assignment.gradingType,
    score: posted && !excused ? submission?.score : undefined,
    grade: posted ? submission?.grade : undefined,
    postedAt: submission?.postedAt,
    submittedAt: submission?.submittedAt,
    late: submission?.late,
    missing: submission?.missing,
    excused: excused || undefined,
    median: assignment.scoreStatistics?.median,
  };
}

function courseFields(
  courseDoc: GradeCourseDoc,
  pref: Doc<"coursePrefs"> | undefined,
): GradeCourse {
  const hidden = courseDoc.hideFinalGrades === true;
  return {
    currentScore: hidden ? undefined : courseDoc.currentScore,
    currentGrade: hidden ? undefined : courseDoc.currentGrade,
    finalScore: hidden ? undefined : courseDoc.finalScore,
    finalGrade: hidden ? undefined : courseDoc.finalGrade,
    hideFinalGrades: courseDoc.hideFinalGrades,
    applyAssignmentGroupWeights: courseDoc.applyAssignmentGroupWeights,
    gradingScheme: courseDoc.gradingScheme,
    gradeCutoffs: pref?.gradeCutoffs,
  };
}

export async function buildGradebook(
  ctx: QueryCtx,
  userId: string,
  courseDoc: GradeCourseDoc,
  pref: Doc<"coursePrefs"> | undefined,
  compact?: boolean,
): Promise<Gradebook> {
  const useCompact = compact ?? (await compactListsEnabled(ctx));
  const [groupDocs, assignments] = await Promise.all([
    ctx.db
      .query("assignmentGroups")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", userId).eq("courseCanvasId", courseDoc.canvasId),
      )
      .collect(),
    ctx.db
      .query(useCompact ? "assignmentSummaries" : "assignments")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", userId).eq("courseCanvasId", courseDoc.canvasId),
      )
      .collect(),
  ]);

  const known = new Set(groupDocs.map((group) => group.canvasId));
  const byGroup = new Map<number, GradeAssignmentDoc[]>();
  for (const assignment of assignments) {
    const groupId = assignment.assignmentGroupCanvasId;
    // An assignment whose group Canvas never gave us (groups tab off, or
    // a delta-only sync) still has to appear on the page.
    const key =
      groupId !== undefined && known.has(groupId) ? groupId : UNGROUPED_CANVAS_ID;
    const bucket = byGroup.get(key);
    if (bucket) bucket.push(assignment);
    else byGroup.set(key, [assignment]);
  }

  const sortRows = (rows: GradeAssignmentDoc[]) =>
    rows
      .sort(
        (a, b) =>
          (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) ||
          (a.position ?? Infinity) - (b.position ?? Infinity) ||
          a.name.localeCompare(b.name),
      )
      .map(gradeRow);

  const groups: GradeGroup[] = groupDocs
    .sort((a, b) => a.position - b.position)
    .map((group) => ({
      canvasId: group.canvasId,
      name: group.name,
      position: group.position,
      groupWeight: group.groupWeight,
      dropLowest: group.dropLowest,
      dropHighest: group.dropHighest,
      neverDrop: group.neverDrop,
      assignments: sortRows(byGroup.get(group.canvasId) ?? []),
    }));

  const ungrouped = byGroup.get(UNGROUPED_CANVAS_ID);
  if (ungrouped !== undefined && ungrouped.length > 0) {
    groups.push({
      canvasId: UNGROUPED_CANVAS_ID,
      name: UNGROUPED_NAME,
      position: groups.length + 1,
      assignments: sortRows(ungrouped),
    });
  }

  return { course: courseFields(courseDoc, pref), groups };
}

async function prefFor(
  ctx: QueryCtx,
  userId: string,
  courseCanvasId: number,
): Promise<Doc<"coursePrefs"> | undefined> {
  return (
    (await ctx.db
      .query("coursePrefs")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
      )
      .unique()) ?? undefined
  );
}

export interface GradeSummaryRow {
  courseCanvasId: number;
  course: GradeCourse;
  weighted: boolean;
  usesWeights: boolean;
  weightedGroupCount: number;
  coverage: number;
  pointsSettled: number;
  pointsTotal: number;
  pointsRemaining: number;
  gradedCount: number;
  assignmentCount: number;
  heaviestGroup?: { name: string; weight: number };
  groupWeights: Array<{
    canvasId: number;
    name: string;
    groupWeight?: number;
  }>;
  latestPosted?: {
    canvasId: number;
    name: string;
    score: number;
    pointsPossible?: number;
    postedAt: number;
  };
}

function summarizeBookToRow(courseCanvasId: number, book: Gradebook): GradeSummaryRow {
  const s = summarize(book);
  const latest = latestPosted(book);
  let pointsSettled = 0;
  let weightedGroupCount = 0;
  for (const g of s.groups) {
    pointsSettled += g.settledPossible;
    if (g.weight > 0) weightedGroupCount += 1;
  }
  const usesWeights = s.weighted && weightedGroupCount > 0;
  const pointsTotal = pointsSettled + s.pointsRemaining;
  let heaviestGroup: { name: string; weight: number } | undefined;
  if (book.course.applyAssignmentGroupWeights) {
    for (const g of book.groups) {
      const w = g.groupWeight ?? 0;
      if (w > 0 && (heaviestGroup === undefined || w > heaviestGroup.weight)) {
        heaviestGroup = { name: g.name, weight: w };
      }
    }
  }
  let gradedCount = 0;
  let assignmentCount = 0;
  for (const g of book.groups) {
    assignmentCount += g.assignments.length;
    for (const a of g.assignments) {
      if (a.postedAt !== undefined) gradedCount += 1;
    }
  }
  return {
    courseCanvasId,
    course: book.course,
    weighted: s.weighted,
    usesWeights,
    weightedGroupCount,
    coverage: s.coverage,
    pointsSettled,
    pointsTotal,
    pointsRemaining: s.pointsRemaining,
    gradedCount,
    assignmentCount,
    heaviestGroup,
    groupWeights: book.groups
      .filter((g) => g.canvasId !== UNGROUPED_CANVAS_ID)
      .map((g) => ({
        canvasId: g.canvasId,
        name: g.name,
        groupWeight: g.groupWeight,
      })),
    latestPosted:
      latest !== undefined && latest.score !== undefined && latest.postedAt !== undefined
        ? {
            canvasId: latest.canvasId,
            name: latest.name,
            score: latest.score,
            pointsPossible: latest.pointsPossible,
            postedAt: latest.postedAt,
          }
        : undefined,
  };
}

export const course = query({
  args: { courseCanvasId: v.number() },
  handler: async (ctx, args): Promise<Gradebook | null> => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) return null;
    const userId = identity.subject;
    // 1-doc materialized gradebook fast path.
    const cached = await ctx.db
      .query("courseGradebooks")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", userId).eq("courseCanvasId", args.courseCanvasId),
      )
      .unique();
    if (cached !== null) return cached.book;

    const compact = await compactListsEnabled(ctx);
    const [courseDoc, pref] = await Promise.all([
      ctx.db
        .query(compact ? "courseSummaries" : "courses")
        .withIndex("by_user_canvasId", (q) =>
          q.eq("userId", userId).eq("canvasId", args.courseCanvasId),
        )
        .unique(),
      prefFor(ctx, userId, args.courseCanvasId),
    ]);
    if (courseDoc === null) return null;
    return await buildGradebook(ctx, userId, courseDoc, pref, compact);
  },
});

/** Lightweight 1-doc grade summary for course overview & syllabus weighting. */
export const summary = query({
  args: { courseCanvasId: v.number() },
  handler: async (ctx, args): Promise<GradeSummaryRow | null> => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) return null;
    const userId = identity.subject;
    const cached = await ctx.db
      .query("courseGradeSummaries")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", userId).eq("courseCanvasId", args.courseCanvasId),
      )
      .unique();
    if (cached !== null) {
      return {
        courseCanvasId: cached.courseCanvasId,
        course: cached.course,
        weighted: cached.weighted,
        usesWeights: cached.usesWeights,
        weightedGroupCount: cached.weightedGroupCount,
        coverage: cached.coverage,
        pointsSettled: cached.pointsSettled,
        pointsTotal: cached.pointsTotal,
        pointsRemaining: cached.pointsRemaining,
        gradedCount: cached.gradedCount,
        assignmentCount: cached.assignmentCount,
        heaviestGroup: cached.heaviestGroup,
        groupWeights: cached.groupWeights,
        latestPosted: cached.latestPosted,
      };
    }
    const compact = await compactListsEnabled(ctx);
    const [courseDoc, pref] = await Promise.all([
      ctx.db
        .query(compact ? "courseSummaries" : "courses")
        .withIndex("by_user_canvasId", (q) =>
          q.eq("userId", userId).eq("canvasId", args.courseCanvasId),
        )
        .unique(),
      prefFor(ctx, userId, args.courseCanvasId),
    ]);
    if (courseDoc === null) return null;
    const book = await buildGradebook(ctx, userId, courseDoc, pref, compact);
    return summarizeBookToRow(args.courseCanvasId, book);
  },
});

/**
 * Compact grade summary for every active course — reads 1 small doc per
 * active course from `courseGradeSummaries` instead of scanning every
 * assignment across all courses.
 */
export const index = query({
  args: {},
  handler: async (ctx): Promise<GradeSummaryRow[]> => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) return [];
    const userId = identity.subject;
    const compact = await compactListsEnabled(ctx);
    const [summaries, courses] = await Promise.all([
      ctx.db
        .query("courseGradeSummaries")
        .withIndex("by_user_active", (q) =>
          q.eq("userId", userId).eq("active", true),
        )
        .collect(),
      ctx.db
        .query(compact ? "courseSummaries" : "courses")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .collect(),
    ]);

    const activeCourses = courses.filter((c) => c.enrollmentState !== "completed");
    const summaryByCourse = new Map(summaries.map((s) => [s.courseCanvasId, s]));
    const rows: GradeSummaryRow[] = [];
    const missingCourses: typeof activeCourses = [];

    for (const courseDoc of activeCourses) {
      const cached = summaryByCourse.get(courseDoc.canvasId);
      if (cached !== undefined) {
        rows.push({
          courseCanvasId: cached.courseCanvasId,
          course: cached.course,
          weighted: cached.weighted,
          usesWeights: cached.usesWeights,
          weightedGroupCount: cached.weightedGroupCount,
          coverage: cached.coverage,
          pointsSettled: cached.pointsSettled,
          pointsTotal: cached.pointsTotal,
          pointsRemaining: cached.pointsRemaining,
          gradedCount: cached.gradedCount,
          assignmentCount: cached.assignmentCount,
          heaviestGroup: cached.heaviestGroup,
          groupWeights: cached.groupWeights,
          latestPosted: cached.latestPosted,
        });
      } else {
        missingCourses.push(courseDoc);
      }
    }

    if (missingCourses.length === 0) return rows;

    const prefs = await ctx.db
      .query("coursePrefs")
      .withIndex("by_user_course", (q) => q.eq("userId", userId))
      .collect();
    const prefByCourse = new Map(prefs.map((p) => [p.courseCanvasId, p]));
    const fallbackRows = await Promise.all(
      missingCourses.map(async (courseDoc) => {
        const book = await buildGradebook(
          ctx,
          userId,
          courseDoc,
          prefByCourse.get(courseDoc.canvasId),
          compact,
        );
        return summarizeBookToRow(courseDoc.canvasId, book);
      }),
    );
    return [...rows, ...fallbackRows];
  },
});

/** The student's own letter cutoffs for a course; `null` restores the default scale. */
export const setCutoffs = mutation({
  args: {
    courseCanvasId: v.number(),
    cutoffs: v.union(v.array(gradingSchemeEntry), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    if (args.cutoffs !== null) {
      if (args.cutoffs.length === 0) throw new Error("Give at least one cutoff");
      for (const entry of args.cutoffs) {
        if (entry.name.trim() === "") throw new Error("Every cutoff needs a letter");
        if (!(entry.value >= 0 && entry.value <= 1)) throw new Error("Cutoffs are fractions of 100");
      }
    }
    const existing = await ctx.db
      .query("coursePrefs")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", userId).eq("courseCanvasId", args.courseCanvasId),
      )
      .unique();
    const gradeCutoffs = args.cutoffs === null ? undefined : args.cutoffs;
    if (existing) await ctx.db.patch(existing._id, { gradeCutoffs });
    else if (gradeCutoffs !== undefined) {
      await ctx.db.insert("coursePrefs", { userId, courseCanvasId: args.courseCanvasId, gradeCutoffs });
    }
    await patchCourseGradeCutoffs(ctx, userId, args.courseCanvasId, gradeCutoffs);
    return null;
  },
});
