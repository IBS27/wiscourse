// Materialized per-course read projections and 1-doc inbox seen state.
// Maintained transactionally on write (only when source rows actually change),
// turning 100-300 doc read queries into 1-7 compact doc reads.

import { omit } from "convex-helpers";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { sameValue } from "./equality";
import { compactListsEnabled, announcementExcerpt } from "./listSummaries";
import { latestPosted, summarize, type GradeCourse, type GradeGroup, type GradeRow, type Gradebook } from "./grades";
import { DAY_MS } from "./time";

const UNGROUPED_CANVAS_ID = 0;
const UNGROUPED_NAME = "Assignments";
const MAX_GRADEBOOK_ROWS = 1000;
const MAX_MODULE_ITEMS = 1200;
const MAX_PROJECTION_BYTES = 512 * 1024;
const RECENT_FILES_WINDOW_MS = 30 * DAY_MS;
const INBOX_SEEN_RETENTION_MS = 45 * DAY_MS;
const INBOX_SEEN_MAX_ENTRIES = 1500;

const NO_SUBMISSION_TYPES = new Set(["none", "on_paper", "not_graded"]);

// ---------------------------------------------------------------------------
// Page Summaries

export async function syncPageSummary(
  ctx: MutationCtx,
  page: Doc<"pages">,
): Promise<void> {
  const next = {
    ...omit(page, ["_id", "_creationTime", "body", "syncedAt"]),
    sourceId: page._id,
    sourceCreatedAt: page._creationTime,
  };
  const existing = await ctx.db
    .query("pageSummaries")
    .withIndex("by_user_canvasId", (q) =>
      q.eq("userId", page.userId).eq("canvasId", page.canvasId),
    )
    .unique();
  if (!existing) {
    await ctx.db.insert("pageSummaries", next);
  } else if (!sameValue(omit(existing, ["_id", "_creationTime"]), next)) {
    await ctx.db.replace(existing._id, next);
  }
}

export async function removePageSummary(
  ctx: MutationCtx,
  userId: string,
  canvasId: number,
): Promise<void> {
  const existing = await ctx.db
    .query("pageSummaries")
    .withIndex("by_user_canvasId", (q) =>
      q.eq("userId", userId).eq("canvasId", canvasId),
    )
    .unique();
  if (existing) await ctx.db.delete(existing._id);
}

// ---------------------------------------------------------------------------
// Course Module Trees (1 doc per course)

export async function rebuildCourseModuleTree(
  ctx: MutationCtx,
  userId: string,
  courseCanvasId: number,
): Promise<void> {
  const [modules, items, existing] = await Promise.all([
    ctx.db
      .query("modules")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
      )
      .collect(),
    ctx.db
      .query("moduleItems")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
      )
      .collect(),
    ctx.db
      .query("courseModuleTrees")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
      )
      .unique(),
  ]);

  if (items.length > MAX_MODULE_ITEMS) {
    if (existing) await ctx.db.delete(existing._id);
    return;
  }

  const byModule = new Map<number, Array<Omit<Doc<"moduleItems">, "_id" | "_creationTime" | "userId" | "courseCanvasId" | "syncedAt">>>();
  for (const item of items) {
    const clean = {
      canvasId: item.canvasId,
      moduleCanvasId: item.moduleCanvasId,
      position: item.position,
      indent: item.indent,
      type: item.type,
      title: item.title,
      contentCanvasId: item.contentCanvasId,
      pageUrl: item.pageUrl,
      externalUrl: item.externalUrl,
      htmlUrl: item.htmlUrl,
      published: item.published,
      completionRequirement: item.completionRequirement,
    };
    const bucket = byModule.get(item.moduleCanvasId);
    if (bucket) bucket.push(clean);
    else byModule.set(item.moduleCanvasId, [clean]);
  }
  for (const bucket of byModule.values()) {
    bucket.sort((a, b) => a.position - b.position);
  }

  const nextModules = modules
    .sort((a, b) => a.position - b.position)
    .map((m) => ({
      canvasId: m.canvasId,
      courseCanvasId: m.courseCanvasId,
      name: m.name,
      position: m.position,
      unlockAt: m.unlockAt,
      state: m.state,
      prerequisiteModuleCanvasIds: m.prerequisiteModuleCanvasIds,
      requireSequentialProgress: m.requireSequentialProgress,
      published: m.published,
      itemCount: m.itemCount,
      items: byModule.get(m.canvasId) ?? [],
    }));

  if (JSON.stringify(nextModules).length > MAX_PROJECTION_BYTES) {
    if (existing) await ctx.db.delete(existing._id);
    return;
  }

  if (!existing) {
    await ctx.db.insert("courseModuleTrees", {
      userId,
      courseCanvasId,
      modules: nextModules,
    });
  } else if (!sameValue(existing.modules, nextModules)) {
    await ctx.db.patch(existing._id, { modules: nextModules });
  }
}

// ---------------------------------------------------------------------------
// Course Grade Summaries & Gradebooks (1 doc each per course)

type GradeAssignmentLike = Pick<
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

function toGradeRow(assignment: GradeAssignmentLike): GradeRow {
  const submission = assignment.submission;
  const posted = submission?.postedAt !== undefined;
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

function toGradeCourse(
  courseDoc: Pick<
    Doc<"courses">,
    | "currentScore"
    | "currentGrade"
    | "finalScore"
    | "finalGrade"
    | "hideFinalGrades"
    | "applyAssignmentGroupWeights"
    | "gradingScheme"
  >,
  gradeCutoffs: Doc<"coursePrefs">["gradeCutoffs"],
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
    gradeCutoffs,
  };
}

async function readCourseForProjection(
  ctx: QueryCtx | MutationCtx,
  userId: string,
  courseCanvasId: number,
  compact: boolean,
) {
  return await ctx.db
    .query(compact ? "courseSummaries" : "courses")
    .withIndex("by_user_canvasId", (q) =>
      q.eq("userId", userId).eq("canvasId", courseCanvasId),
    )
    .unique();
}

async function readAssignmentsForCourseProjection(
  ctx: QueryCtx | MutationCtx,
  userId: string,
  courseCanvasId: number,
  compact: boolean,
) {
  return await ctx.db
    .query(compact ? "assignmentSummaries" : "assignments")
    .withIndex("by_user_course", (q) =>
      q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
    )
    .collect();
}

export async function rebuildCourseGrades(
  ctx: MutationCtx,
  userId: string,
  courseCanvasId: number,
): Promise<void> {
  const compact = await compactListsEnabled(ctx);
  const [courseDoc, pref, groupDocs, assignments, existingSummary, existingBook] =
    await Promise.all([
      readCourseForProjection(ctx, userId, courseCanvasId, compact),
      ctx.db
        .query("coursePrefs")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
        )
        .unique(),
      ctx.db
        .query("assignmentGroups")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
        )
        .collect(),
      readAssignmentsForCourseProjection(ctx, userId, courseCanvasId, compact),
      ctx.db
        .query("courseGradeSummaries")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
        )
        .unique(),
      ctx.db
        .query("courseGradebooks")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
        )
        .unique(),
    ]);

  if (courseDoc === null) {
    await Promise.all([
      existingSummary ? ctx.db.delete(existingSummary._id) : Promise.resolve(),
      existingBook ? ctx.db.delete(existingBook._id) : Promise.resolve(),
    ]);
    return;
  }

  const known = new Set(groupDocs.map((g) => g.canvasId));
  const byGroup = new Map<number, GradeAssignmentLike[]>();
  for (const assignment of assignments) {
    const groupId = assignment.assignmentGroupCanvasId;
    const key =
      groupId !== undefined && known.has(groupId) ? groupId : UNGROUPED_CANVAS_ID;
    const bucket = byGroup.get(key);
    if (bucket) bucket.push(assignment);
    else byGroup.set(key, [assignment]);
  }

  const sortRows = (rows: GradeAssignmentLike[]) =>
    rows
      .sort(
        (a, b) =>
          (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) ||
          (a.position ?? Infinity) - (b.position ?? Infinity) ||
          a.name.localeCompare(b.name),
      )
      .map(toGradeRow);

  const sortedGroups = [...groupDocs].sort((a, b) => a.position - b.position);
  const groups: GradeGroup[] = sortedGroups.map((group) => ({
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

  const gradeCourse = toGradeCourse(courseDoc, pref?.gradeCutoffs);
  const book: Gradebook = { course: gradeCourse, groups };
  const summary = summarize(book);
  const latest = latestPosted(book);

  let pointsSettled = 0;
  let weightedGroupCount = 0;
  for (const g of summary.groups) {
    pointsSettled += g.settledPossible;
    if (g.weight > 0) weightedGroupCount += 1;
  }
  const usesWeights = summary.weighted && weightedGroupCount > 0;
  const pointsTotal = pointsSettled + summary.pointsRemaining;

  let heaviestGroup: { name: string; weight: number } | undefined;
  if (courseDoc.applyAssignmentGroupWeights) {
    for (const g of sortedGroups) {
      const w = g.groupWeight ?? 0;
      if (w > 0 && (heaviestGroup === undefined || w > heaviestGroup.weight)) {
        heaviestGroup = { name: g.name, weight: w };
      }
    }
  }

  let gradedCount = 0;
  for (const a of assignments) {
    if (a.submission?.postedAt !== undefined) gradedCount += 1;
  }

  const nextSummary = {
    userId,
    courseCanvasId,
    active: courseDoc.enrollmentState !== "completed",
    course: gradeCourse,
    weighted: summary.weighted,
    usesWeights,
    weightedGroupCount,
    coverage: summary.coverage,
    pointsSettled,
    pointsTotal,
    pointsRemaining: summary.pointsRemaining,
    gradedCount,
    assignmentCount: assignments.length,
    heaviestGroup,
    groupWeights: sortedGroups.map((g) => ({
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

  const writes: Array<Promise<unknown>> = [];
  if (!existingSummary) {
    writes.push(ctx.db.insert("courseGradeSummaries", nextSummary));
  } else if (!sameValue(omit(existingSummary, ["_id", "_creationTime"]), nextSummary)) {
    writes.push(ctx.db.replace(existingSummary._id, nextSummary));
  }

  if (assignments.length <= MAX_GRADEBOOK_ROWS && JSON.stringify(book).length <= MAX_PROJECTION_BYTES) {
    if (!existingBook) {
      writes.push(ctx.db.insert("courseGradebooks", { userId, courseCanvasId, book }));
    } else if (!sameValue(existingBook.book, book)) {
      writes.push(ctx.db.patch(existingBook._id, { book }));
    }
  } else if (existingBook) {
    writes.push(ctx.db.delete(existingBook._id));
  }

  if (writes.length > 0) await Promise.all(writes);
}

export async function patchCourseGradeCutoffs(
  ctx: MutationCtx,
  userId: string,
  courseCanvasId: number,
  gradeCutoffs: Doc<"coursePrefs">["gradeCutoffs"],
): Promise<void> {
  const [summary, book] = await Promise.all([
    ctx.db
      .query("courseGradeSummaries")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
      )
      .unique(),
    ctx.db
      .query("courseGradebooks")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
      )
      .unique(),
  ]);
  const writes: Array<Promise<unknown>> = [];
  if (summary) {
    writes.push(
      ctx.db.patch(summary._id, {
        course: { ...summary.course, gradeCutoffs },
      }),
    );
  }
  if (book) {
    writes.push(
      ctx.db.patch(book._id, {
        book: {
          ...book.book,
          course: { ...book.book.course, gradeCutoffs },
        },
      }),
    );
  }
  if (writes.length > 0) await Promise.all(writes);
}

// ---------------------------------------------------------------------------
// Course Hub Meta (recent files, 1 tiny doc per course)

export async function rebuildCourseHubMeta(
  ctx: MutationCtx,
  userId: string,
  courseCanvasId: number,
  opts?: { pageSummariesReady?: boolean },
): Promise<void> {
  const since = Date.now() - RECENT_FILES_WINDOW_MS;
  const compact = await compactListsEnabled(ctx);
  const [courseDoc, recent, undated, existing] = await Promise.all([
    readCourseForProjection(ctx, userId, courseCanvasId, compact),
    ctx.db
      .query("files")
      .withIndex("by_user_course_updatedAt", (q) =>
        q.eq("userId", userId).eq("courseCanvasId", courseCanvasId).gte("updatedAt", since),
      )
      .collect(),
    ctx.db
      .query("files")
      .withIndex("by_user_course_updatedAt", (q) =>
        q.eq("userId", userId).eq("courseCanvasId", courseCanvasId).eq("updatedAt", undefined),
      )
      .collect(),
    ctx.db
      .query("courseHubMeta")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
      )
      .unique(),
  ]);

  if (courseDoc === null) {
    if (existing) await ctx.db.delete(existing._id);
    return;
  }

  const recentFiles: Array<{ canvasId: number; folderCanvasId?: number; at: number }> = [];
  for (const file of recent) {
    const at = file.updatedAt ?? file.modifiedAt;
    if (file.hidden !== true && at !== undefined && at >= since) {
      recentFiles.push({ canvasId: file.canvasId, folderCanvasId: file.folderCanvasId, at });
    }
  }
  for (const file of undated) {
    const at = file.modifiedAt;
    if (file.hidden !== true && at !== undefined && at >= since) {
      recentFiles.push({ canvasId: file.canvasId, folderCanvasId: file.folderCanvasId, at });
    }
  }
  recentFiles.sort((a, b) => b.at - a.at || a.canvasId - b.canvasId);

  const pageSummariesReady = opts?.pageSummariesReady ?? existing?.pageSummariesReady;
  const next = {
    userId,
    courseCanvasId,
    active: courseDoc.enrollmentState !== "completed",
    ...(pageSummariesReady !== undefined ? { pageSummariesReady } : {}),
    recentFiles,
  };
  if (!existing) {
    await ctx.db.insert("courseHubMeta", next);
  } else if (!sameValue(omit(existing, ["_id", "_creationTime"]), next)) {
    await ctx.db.replace(existing._id, next);
  }
}

export async function markCoursePagesSummarized(
  ctx: MutationCtx,
  userId: string,
  courseCanvasId: number,
): Promise<void> {
  const existing = await ctx.db
    .query("courseHubMeta")
    .withIndex("by_user_course", (q) =>
      q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
    )
    .unique();
  if (existing !== null) {
    if (existing.pageSummariesReady !== true) {
      await ctx.db.patch(existing._id, { pageSummariesReady: true });
    }
    return;
  }
  await rebuildCourseHubMeta(ctx, userId, courseCanvasId, { pageSummariesReady: true });
}

// ---------------------------------------------------------------------------
// Course Inbox Snapshots (1 doc per course)

export async function rebuildCourseInboxSnapshot(
  ctx: MutationCtx,
  userId: string,
  courseCanvasId: number,
): Promise<void> {
  const compact = await compactListsEnabled(ctx);
  const [courseDoc, discussions, assignments, changes, existing] = await Promise.all([
    readCourseForProjection(ctx, userId, courseCanvasId, compact),
    ctx.db
      .query(compact ? "discussionSummaries" : "discussions")
      .withIndex("by_user_course_announcement_postedAt", (q) =>
        q.eq("userId", userId).eq("courseCanvasId", courseCanvasId).eq("isAnnouncement", true),
      )
      .collect(),
    readAssignmentsForCourseProjection(ctx, userId, courseCanvasId, compact),
    ctx.db
      .query("assignmentChanges")
      .withIndex("by_user_changedAt", (q) => q.eq("userId", userId))
      .collect(),
    ctx.db
      .query("courseInboxSnapshots")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
      )
      .unique(),
  ]);

  if (courseDoc === null) {
    if (existing) await ctx.db.delete(existing._id);
    return;
  }

  const items: Doc<"courseInboxSnapshots">["items"] = [];
  const assignmentById = new Map(assignments.map((a) => [a.canvasId, a]));

  // Anchor recency pruning to the newest timestamp in the course so snapshots
  // stay tiny (excluding stale historical items) while still working for both
  // real-time production clocks and tests with fixed past `now` timestamps.
  let anchor = 0;
  for (const a of discussions) {
    if (a.postedAt !== undefined && a.postedAt > anchor) anchor = a.postedAt;
  }
  for (const a of assignments) {
    if (a.submission?.postedAt !== undefined && a.submission.postedAt > anchor) {
      anchor = a.submission.postedAt;
    }
    if (a.canvasCreatedAt !== undefined && a.canvasCreatedAt > anchor) {
      anchor = a.canvasCreatedAt;
    }
  }
  for (const c of changes) {
    if (c.courseCanvasId === courseCanvasId && c.changedAt > anchor) anchor = c.changedAt;
  }
  const annCutoff = anchor - 35 * DAY_MS;
  const gradeCutoff = anchor - 35 * DAY_MS;
  const newAssignCutoff = anchor - 14 * DAY_MS;
  const changeCutoff = anchor - 35 * DAY_MS;

  for (const a of discussions) {
    if (a.postedAt === undefined || a.postedAt < annCutoff) continue;
    const rawSub = "sourceId" in a ? a.excerpt : announcementExcerpt(a.message);
    items.push({
      kind: "announcement",
      canvasId: a.canvasId,
      at: a.postedAt,
      title: a.title,
      subtitle: rawSub && rawSub.length > 180 ? rawSub.slice(0, 180) : rawSub,
      htmlUrl: a.htmlUrl,
    });
  }

  for (const a of assignments) {
    const postedAt = a.submission?.postedAt;
    if (postedAt !== undefined && postedAt >= gradeCutoff) {
      items.push({
        kind: "grade",
        canvasId: a.canvasId,
        at: postedAt,
        title: a.name,
        score: a.submission?.score,
        grade: a.submission?.grade,
        pointsPossible: a.pointsPossible,
        htmlUrl: a.htmlUrl,
      });
    }
    const createdAt = a.canvasCreatedAt;
    if (createdAt !== undefined && createdAt >= newAssignCutoff) {
      items.push({
        kind: "newAssignment",
        canvasId: a.canvasId,
        at: createdAt,
        title: a.name,
        pointsPossible: a.pointsPossible,
        htmlUrl: a.htmlUrl,
      });
    }
  }

  for (const c of changes) {
    if (c.courseCanvasId !== courseCanvasId || c.changedAt < changeCutoff) continue;
    const assignment = assignmentById.get(c.assignmentCanvasId);
    if (assignment === undefined) continue;
    items.push({
      kind: "change",
      canvasId: c.assignmentCanvasId,
      at: c.changedAt,
      title: assignment.name,
      htmlUrl: assignment.htmlUrl,
      field: c.field,
      before: c.before,
      after: c.after,
    });
  }

  items.sort((a, b) => b.at - a.at || a.canvasId - b.canvasId);

  if (JSON.stringify(items).length > MAX_PROJECTION_BYTES) {
    if (existing) await ctx.db.delete(existing._id);
    return;
  }

  const next = {
    userId,
    courseCanvasId,
    active: courseDoc.enrollmentState !== "completed",
    items,
  };
  if (!existing) {
    await ctx.db.insert("courseInboxSnapshots", next);
  } else if (!sameValue(omit(existing, ["_id", "_creationTime"]), next)) {
    await ctx.db.replace(existing._id, next);
  }
}

// ---------------------------------------------------------------------------
// 1-doc Inbox Seen State (discussion, assignment, grade, assignmentChange)

// A repeat view only moves `seenAt`. `inbox.feed` never reads it (only ids and
// versions); it orders this document's own pruning. So a re-open refreshes it
// at most daily instead of rewriting the document, and re-running the feed,
// on every open. The stored value then trails the real last view by under a
// day, well inside the 45-day retention (the feed's windows are 30 days).
const INBOX_SEEN_REFRESH_MS = DAY_MS;
const seenAtIsStale = (prev: { seenAt: number }, seenAt: number) =>
  seenAt - prev.seenAt >= INBOX_SEEN_REFRESH_MS;

const INBOX_SEEN_KINDS = new Set(["discussion", "assignment", "grade", "assignmentChange"]);

export function isInboxSeenKind(kind: string): kind is "discussion" | "assignment" | "grade" | "assignmentChange" {
  return INBOX_SEEN_KINDS.has(kind);
}

function pruneSeenBucket<T extends { id: number; seenAt: number }>(
  map: ReadonlyMap<number, T>,
): T[] {
  let maxSeenAt = 0;
  for (const entry of map.values()) {
    if (entry.seenAt > maxSeenAt) maxSeenAt = entry.seenAt;
  }
  const cutoff = maxSeenAt - INBOX_SEEN_RETENTION_MS;
  let kept: T[] = [];
  for (const entry of map.values()) {
    if (entry.seenAt >= cutoff) kept.push(entry);
  }
  if (kept.length > INBOX_SEEN_MAX_ENTRIES) {
    kept.sort((a, b) => b.seenAt - a.seenAt || a.id - b.id);
    kept = kept.slice(0, INBOX_SEEN_MAX_ENTRIES);
  }
  kept.sort((a, b) => a.id - b.id);
  return kept;
}

async function ensureInboxSeenDoc(ctx: MutationCtx, userId: string): Promise<Doc<"inboxSeenState">> {
  const existing = await ctx.db
    .query("inboxSeenState")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
  if (existing !== null) return existing;

  const [discussions, assignments, grades, changes] = await Promise.all([
    ctx.db
      .query("seenState")
      .withIndex("by_user_kind_seenAt", (q) =>
        q.eq("userId", userId).eq("kind", "discussion"),
      )
      .order("desc")
      .take(INBOX_SEEN_MAX_ENTRIES),
    ctx.db
      .query("seenState")
      .withIndex("by_user_kind_seenAt", (q) =>
        q.eq("userId", userId).eq("kind", "assignment"),
      )
      .order("desc")
      .take(INBOX_SEEN_MAX_ENTRIES),
    ctx.db
      .query("seenState")
      .withIndex("by_user_kind_seenAt", (q) =>
        q.eq("userId", userId).eq("kind", "grade"),
      )
      .order("desc")
      .take(INBOX_SEEN_MAX_ENTRIES),
    ctx.db
      .query("seenState")
      .withIndex("by_user_kind_seenAt", (q) =>
        q.eq("userId", userId).eq("kind", "assignmentChange"),
      )
      .order("desc")
      .take(INBOX_SEEN_MAX_ENTRIES),
  ]);

  const doc = {
    userId,
    discussion: pruneSeenBucket(
      new Map(discussions.map((r) => [r.canvasId, { id: r.canvasId, seenAt: r.seenAt }])),
    ),
    assignment: pruneSeenBucket(
      new Map(
        assignments.map((r) => [
          r.canvasId,
          { id: r.canvasId, seenAt: r.seenAt, ...(r.seenVersion !== undefined ? { seenVersion: r.seenVersion } : {}) },
        ]),
      ),
    ),
    grade: pruneSeenBucket(
      new Map(
        grades.map((r) => [
          r.canvasId,
          { id: r.canvasId, seenAt: r.seenAt, ...(r.seenVersion !== undefined ? { seenVersion: r.seenVersion } : {}) },
        ]),
      ),
    ),
    assignmentChange: pruneSeenBucket(
      new Map(
        changes.map((r) => [
          r.canvasId,
          { id: r.canvasId, seenAt: r.seenAt, ...(r.seenVersion !== undefined ? { seenVersion: r.seenVersion } : {}) },
        ]),
      ),
    ),
  };
  const id = await ctx.db.insert("inboxSeenState", doc);
  return (await ctx.db.get(id))!;
}

export async function syncInboxSeenEntries(
  ctx: MutationCtx,
  userId: string,
  updates: ReadonlyArray<{
    kind: string;
    canvasId: number;
    seenAt: number;
    seenVersion?: string;
    remove?: boolean;
    clearVersion?: boolean;
  }>,
): Promise<void> {
  const relevant = updates.filter((u) => isInboxSeenKind(u.kind));
  if (relevant.length === 0) return;

  const doc = await ensureInboxSeenDoc(ctx, userId);
  const discussion = new Map(doc.discussion.map((e) => [e.id, e]));
  const assignment = new Map(doc.assignment.map((e) => [e.id, e]));
  const grade = new Map(doc.grade.map((e) => [e.id, e]));
  const assignmentChange = new Map(doc.assignmentChange.map((e) => [e.id, e]));
  let changed = false;

  for (const u of relevant) {
    if (u.kind === "discussion") {
      if (u.remove) {
        if (discussion.delete(u.canvasId)) changed = true;
      } else {
        const prev = discussion.get(u.canvasId);
        if (!prev || seenAtIsStale(prev, u.seenAt)) {
          discussion.set(u.canvasId, { id: u.canvasId, seenAt: u.seenAt });
          changed = true;
        }
      }
    } else if (u.kind === "assignment") {
      if (u.remove) {
        if (assignment.delete(u.canvasId)) changed = true;
      } else if (u.clearVersion) {
        const prev = assignment.get(u.canvasId);
        if (prev && prev.seenVersion !== undefined) {
          assignment.set(u.canvasId, { id: prev.id, seenAt: prev.seenAt });
          changed = true;
        }
      } else {
        const prev = assignment.get(u.canvasId);
        const nextVersion = u.seenVersion ?? prev?.seenVersion;
        if (!prev || seenAtIsStale(prev, u.seenAt) || prev.seenVersion !== nextVersion) {
          assignment.set(u.canvasId, {
            id: u.canvasId,
            seenAt: u.seenAt,
            ...(nextVersion !== undefined ? { seenVersion: nextVersion } : {}),
          });
          changed = true;
        }
      }
    } else if (u.kind === "grade") {
      if (u.remove) {
        if (grade.delete(u.canvasId)) changed = true;
      } else {
        const prev = grade.get(u.canvasId);
        if (!prev || seenAtIsStale(prev, u.seenAt) || prev.seenVersion !== u.seenVersion) {
          grade.set(u.canvasId, {
            id: u.canvasId,
            seenAt: u.seenAt,
            ...(u.seenVersion !== undefined ? { seenVersion: u.seenVersion } : {}),
          });
          changed = true;
        }
      }
    } else if (u.kind === "assignmentChange") {
      if (u.remove) {
        if (assignmentChange.delete(u.canvasId)) changed = true;
      } else {
        const prev = assignmentChange.get(u.canvasId);
        const nextVersion = String(
          Math.max(Number(prev?.seenVersion ?? 0), Number(u.seenVersion ?? 0)),
        );
        if (!prev || seenAtIsStale(prev, u.seenAt) || prev.seenVersion !== nextVersion) {
          assignmentChange.set(u.canvasId, {
            id: u.canvasId,
            seenAt: u.seenAt,
            seenVersion: nextVersion,
          });
          changed = true;
        }
      }
    }
  }

  if (changed) {
    await ctx.db.patch(doc._id, {
      discussion: pruneSeenBucket(discussion),
      assignment: pruneSeenBucket(assignment),
      grade: pruneSeenBucket(grade),
      assignmentChange: pruneSeenBucket(assignmentChange),
    });
  }
}

// ---------------------------------------------------------------------------
// Course Todo Snapshots (1 doc per course)

function submissionStateOf(
  assignment: Pick<Doc<"assignments">, "submissionTypes"> & {
    submission?: Omit<NonNullable<Doc<"assignments">["submission"]>, "comments">;
  },
): {
  state: "none" | "unsubmitted" | "submitted" | "graded" | "missing" | "late";
  submittedAt?: number;
  score?: number;
} {
  const s = assignment.submission;
  if (s === undefined) {
    return {
      state: assignment.submissionTypes.every((t) => NO_SUBMISSION_TYPES.has(t))
        ? "none"
        : "unsubmitted",
    };
  }
  if (s.workflowState === "graded" && s.postedAt !== undefined) {
    return { state: "graded", submittedAt: s.submittedAt, score: s.score };
  }
  if (s.submittedAt !== undefined) {
    return { state: "submitted", submittedAt: s.submittedAt };
  }
  if (s.missing === true) return { state: "missing" };
  if (s.late === true) return { state: "late" };
  return { state: "unsubmitted" };
}

export async function rebuildCourseTodoSnapshot(
  ctx: MutationCtx,
  userId: string,
  courseCanvasId: number,
): Promise<void> {
  const compact = await compactListsEnabled(ctx);
  const [courseDoc, assignments, quizzes, discussions, existing] = await Promise.all([
    readCourseForProjection(ctx, userId, courseCanvasId, compact),
    readAssignmentsForCourseProjection(ctx, userId, courseCanvasId, compact),
    ctx.db
      .query(compact ? "quizSummaries" : "quizzes")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
      )
      .collect(),
    ctx.db
      .query(compact ? "discussionSummaries" : "discussions")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
      )
      .collect(),
    ctx.db
      .query("courseTodoSnapshots")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
      )
      .unique(),
  ]);

  if (courseDoc === null) {
    if (existing) await ctx.db.delete(existing._id);
    return;
  }

  const items: Doc<"courseTodoSnapshots">["items"] = [];
  for (const a of assignments) {
    const sub = submissionStateOf(a);
    items.push({
      kind: "assignment",
      canvasId: a.canvasId,
      title: a.name,
      dueAt: a.dueAt,
      pointsPossible: a.pointsPossible,
      htmlUrl: a.htmlUrl,
      quizCanvasId: a.quizCanvasId,
      discussionCanvasId: a.discussionCanvasId,
      submission: sub.state,
      submittedAt: sub.submittedAt,
      score: sub.score,
    });
  }
  for (const q of quizzes) {
    if (q.assignmentCanvasId !== undefined) continue;
    items.push({
      kind: "quiz",
      canvasId: q.canvasId,
      title: q.title,
      dueAt: q.dueAt,
      pointsPossible: q.pointsPossible,
      htmlUrl: q.htmlUrl,
      submission: "none",
    });
  }
  for (const d of discussions) {
    if (d.isAnnouncement || d.assignmentCanvasId !== undefined) continue;
    items.push({
      kind: "discussion",
      canvasId: d.canvasId,
      title: d.title,
      dueAt: d.dueAt,
      htmlUrl: d.htmlUrl,
      submission: "none",
    });
  }

  items.sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) || a.canvasId - b.canvasId);

  if (JSON.stringify(items).length > MAX_PROJECTION_BYTES) {
    if (existing) await ctx.db.delete(existing._id);
    return;
  }

  const next = {
    userId,
    courseCanvasId,
    active: courseDoc.enrollmentState !== "completed",
    items,
  };
  if (!existing) {
    await ctx.db.insert("courseTodoSnapshots", next);
  } else if (!sameValue(omit(existing, ["_id", "_creationTime"]), next)) {
    await ctx.db.replace(existing._id, next);
  }
}

// ---------------------------------------------------------------------------
// Course pruning & ICS revision bumping

export async function deleteCourseProjections(
  ctx: MutationCtx,
  userId: string,
  courseCanvasId: number,
): Promise<void> {
  const [gradeSummary, gradebook, hubMeta, inboxSnap, todoSnap, moduleTree] =
    await Promise.all([
      ctx.db
        .query("courseGradeSummaries")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
        )
        .unique(),
      ctx.db
        .query("courseGradebooks")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
        )
        .unique(),
      ctx.db
        .query("courseHubMeta")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
        )
        .unique(),
      ctx.db
        .query("courseInboxSnapshots")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
        )
        .unique(),
      ctx.db
        .query("courseTodoSnapshots")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
        )
        .unique(),
      ctx.db
        .query("courseModuleTrees")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", userId).eq("courseCanvasId", courseCanvasId),
        )
        .unique(),
    ]);
  await Promise.all(
    [gradeSummary, gradebook, hubMeta, inboxSnap, todoSnap, moduleTree]
      .filter((doc): doc is NonNullable<typeof doc> => doc !== null)
      .map((doc) => ctx.db.delete(doc._id)),
  );
}

export async function bumpIcsRevision(ctx: MutationCtx, userId: string): Promise<void> {
  const pref = await ctx.db
    .query("userPrefs")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
  if (pref !== null && pref.icsSecret !== undefined) {
    await ctx.db.patch(pref._id, { icsRevision: (pref.icsRevision ?? 0) + 1 });
  }
}
