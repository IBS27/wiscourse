import { sameValue } from "./lib/equality";
import { syncListSummary } from "./lib/listSummaries";
import { patchManifestRow } from "./lib/syncManifest";
import { getCanvasClient } from "./credentials";
import { courseInstructors } from "./sync";
import { v } from "convex/values";
import {
  internalQuery,
  internalMutation,
  internalAction,
} from "./_generated/server";
import { internal } from "./_generated/api";
import { courseText } from "./lib/courseSource";
import { identifyInstructors } from "./lib/instructorEvidence";
import schema, { instructorFields } from "./schema";
const SUMMARY_CURSOR = "summaries:";
/** Which pages feed instructor identification; shared by the `pages` and `pageSummaries` paths. */
function isStaffSource(p: {
  published: boolean;
  lockedForUser?: boolean;
  contentUnavailable?: boolean;
  isFrontPage: boolean;
  title: string;
  url: string;
}): boolean {
  return Boolean(
    p.published &&
      !p.lockedForUser &&
      !p.contentUnavailable &&
      (p.isFrontPage ||
        /syllabus|contact|instructor|course.information|teaching/i.test(
          p.title + " " + p.url,
        )),
  );
}
type SourceKey = { createdAt: number; id: string };
function compareKeys(a: SourceKey, b: SourceKey): number {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
function summaryKey(raw: string): SourceKey {
  const split = raw.indexOf(":");
  return { createdAt: Number(raw.slice(0, split)), id: raw.slice(split + 1) };
}
export const sources = internalQuery({
  args: {
    userId: v.string(),
    courseCanvasId: v.number(),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.object({
    text: v.string(),
    cursor: v.string(),
    done: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const scope = { userId: args.userId, courseCanvasId: args.courseCanvasId };
    // A summary cursor keeps a drain on the path it started on.
    let summaryPath = args.cursor?.startsWith(SUMMARY_CURSOR) ?? false;
    if (args.cursor === null) {
      const hubMeta = await ctx.db
        .query("courseHubMeta")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", scope.userId).eq("courseCanvasId", scope.courseCanvasId),
        )
        .unique();
      summaryPath = hubMeta?.pageSummariesReady === true;
    }
    if (summaryPath) {
      // Bodies are only read for the few pages whose summary matches.
      const summaries = await ctx.db
        .query("pageSummaries")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", scope.userId).eq("courseCanvasId", scope.courseCanvasId),
        )
        .collect();
      const after = args.cursor ? summaryKey(args.cursor.slice(SUMMARY_CURSOR.length)) : null;
      // Same order as the `pages.by_user_course` scan below: creation time, then id.
      const candidates = summaries
        .filter(isStaffSource)
        .map((s) => ({ createdAt: s.sourceCreatedAt, id: s.sourceId }))
        .filter((c) => after === null || compareKeys(c, after) > 0)
        .sort(compareKeys);
      const texts: string[] = [];
      let bytes = 0;
      let taken = 0;
      while (taken < candidates.length && bytes < 1_000_000) {
        const source = await ctx.db.get(candidates[taken++].id);
        if (source === null || !isStaffSource(source)) continue;
        bytes += source.body?.length ?? 0;
        texts.push(courseText(source.body ?? "", args.courseCanvasId));
      }
      const last = candidates[taken - 1];
      return {
        text: texts.join("\n"),
        cursor: last ? `${SUMMARY_CURSOR}${last.createdAt}:${last.id}` : (args.cursor ?? ""),
        done: taken === candidates.length,
      };
    }
    const page = await ctx.db
      .query("pages")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", args.userId).eq("courseCanvasId", args.courseCanvasId),
      )
      .paginate({
        cursor: args.cursor,
        numItems: 40,
        maximumBytesRead: 1_000_000,
      });
    return {
      text: page.page
        .filter(isStaffSource)
        .map((p) => courseText(p.body ?? "", args.courseCanvasId))
        .join("\n"),
      cursor: page.continueCursor,
      done: page.isDone,
    };
  },
});
export const course = internalQuery({
  args: { userId: v.string(), courseCanvasId: v.number() },
  returns: v.union(
    v.null(),
    v.object({
      _id: v.id("courses"),
      _creationTime: v.number(),
      ...schema.tables.courses.validator.fields,
    }),
  ),
  handler: (ctx, a) =>
    ctx.db
      .query("courses")
      .withIndex("by_user_canvasId", (q) =>
        q.eq("userId", a.userId).eq("canvasId", a.courseCanvasId),
      )
      .unique(),
});
export const save = internalMutation({
  args: {
    userId: v.string(),
    courseCanvasId: v.number(),
    instructors: v.array(instructorFields),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const course = await ctx.db
      .query("courses")
      .withIndex("by_user_canvasId", (q) =>
        q.eq("userId", a.userId).eq("canvasId", a.courseCanvasId),
      )
      .unique();
    if (course && !sameValue(course.verifiedInstructors, a.instructors)) {
      await ctx.db.patch(course._id, { verifiedInstructors: a.instructors, syncedAt: Date.now() });
      await syncListSummary(ctx, "courses", { ...course, verifiedInstructors: a.instructors });
    }
    return null;
  },
});
export const refresh = internalAction({
  args: { userId: v.string(), courseCanvasId: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const course = await ctx.runQuery(internal.courseStaff.course, args);
    if (!course) return null;
    let text = courseText(course.syllabusBody ?? "", args.courseCanvasId);
    let cursor: string | null = null;
    do {
      const page: { text: string; cursor: string; done: boolean } =
        await ctx.runQuery(internal.courseStaff.sources, { ...args, cursor });
      text += "\n" + page.text;
      cursor = page.done ? null : page.cursor;
    } while (cursor !== null);
    let instructors = identifyInstructors(text, course.instructors ?? []);
    if (!instructors.length) {
      const cachedPdfText = await ctx.runQuery(internal.courseStaff.cachedDocumentsText, args);
      if (cachedPdfText) {
        instructors = identifyInstructors(
          text + "\n" + cachedPdfText,
          course.instructors ?? [],
        );
      }
    }
    if (!instructors.length) {
      const pdfText = await ctx.runAction(internal.filePreview.staffText, args);
      instructors = identifyInstructors(
        text + "\n" + pdfText,
        course.instructors ?? [],
      );
    }
    await ctx.runMutation(internal.courseStaff.save, { ...args, instructors });
    return null;
  },
});

export const cachedDocumentsText = internalQuery({
  args: { userId: v.string(), courseCanvasId: v.number() },
  returns: v.string(),
  handler: async (ctx, args) => {
    const docs = await ctx.db
      .query("courseDocuments")
      .withIndex("by_user_course_file", (q) =>
        q.eq("userId", args.userId).eq("courseCanvasId", args.courseCanvasId),
      )
      .take(10);
    return docs.map((d) => d.text).join("\n");
  },
});

export const documents = internalQuery({
  args: { userId: v.string(), courseCanvasId: v.number() },
  returns: v.array(v.string()),
  handler: async (ctx, args) => {
    const files = await ctx.db
      .query("files")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", args.userId).eq("courseCanvasId", args.courseCanvasId),
      )
      .take(1000);
    return files
      .filter(
        (f) =>
          !f.lockedForUser &&
          !f.hidden &&
          f.contentType === "application/pdf" &&
          /syllabus|course.*info/i.test(f.displayName),
      )
      .slice(0, 3)
      .map((f) => f.url);
  },
});

export const roster = internalMutation({
  args: {
    userId: v.string(),
    courseCanvasId: v.number(),
    instructors: v.array(instructorFields),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const course = await ctx.db
      .query("courses")
      .withIndex("by_user_canvasId", (q) =>
        q.eq("userId", a.userId).eq("canvasId", a.courseCanvasId),
      )
      .unique();
    if (course && !sameValue(course.instructors, a.instructors)) {
      const updated = { ...course, instructors: a.instructors };
      await ctx.db.patch(course._id, { instructors: a.instructors, syncedAt: Date.now() });
      await Promise.all([
        syncListSummary(ctx, "courses", updated),
        patchManifestRow(ctx, a.userId, "courses", 0, a.courseCanvasId, updated),
      ]);
    }
    return null;
  },
});
export const refreshRoster = internalAction({
  args: { userId: v.string(), courseCanvasId: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const lease = await ctx.runMutation(internal.syncStore.claimSync, {
      userId: args.userId,
      full: false,
    });
    if (lease === null) throw new Error("Canvas is syncing; retry shortly");
    try {
      const { client } = await getCanvasClient(ctx, args.userId);
      const instructors = await courseInstructors(client, args.courseCanvasId);
      await ctx.runMutation(internal.courseStaff.roster, {
        ...args,
        instructors,
      });
    } finally {
      await ctx.runMutation(internal.syncStore.releaseSync, {
        userId: args.userId,
        lease,
      });
    }
    await ctx.runAction(internal.courseStaff.refresh, args);
    return null;
  },
});
