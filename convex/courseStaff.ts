import { sameValue } from "./lib/equality";
import { syncListSummary } from "./lib/listSummaries";
import { patchManifestRow } from "./lib/syncManifest";
import { getCanvasClient } from "./credentials";
import { courseInstructors } from "./sync";
import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import {
  internalQuery,
  internalMutation,
  internalAction,
} from "./_generated/server";
import { internal } from "./_generated/api";
import { courseText, sourceFingerprint } from "./lib/courseSource";
import { identifyInstructors } from "./lib/instructorEvidence";
import { instructorFields } from "./lib/fields";
import { coursesTable } from "./lib/mirrorTables";

/** Marks a cursor that lists the page ids still to read, rather than a scan position. */
const PAGE_IDS = "pages:";
/** Documents are at most 1 MiB, so a batch stays well inside the 16 MiB read limit. */
const PAGE_BATCH = 8;

function mayNameStaff(p: Omit<Doc<"pages">, "_id" | "_creationTime" | "body" | "syncedAt">) {
  return (
    p.published &&
    !p.lockedForUser &&
    !p.contentUnavailable &&
    (p.isFrontPage ||
      /syllabus|contact|instructor|course.information|teaching/i.test(p.title + " " + p.url))
  );
}

/** Text of the pages that may name the course staff, in creation order. */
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
    let pageIds = args.cursor?.startsWith(PAGE_IDS)
      ? args.cursor.slice(PAGE_IDS.length).split(",")
      : null;
    if (args.cursor === null) {
      const hubMeta = await ctx.db
        .query("courseHubMeta")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", args.userId).eq("courseCanvasId", args.courseCanvasId),
        )
        .unique();
      if (hubMeta?.pageSummariesReady === true) {
        const summaries = await ctx.db
          .query("pageSummaries")
          .withIndex("by_user_course", (q) =>
            q.eq("userId", args.userId).eq("courseCanvasId", args.courseCanvasId),
          )
          .collect();
        pageIds = summaries
          .filter(mayNameStaff)
          .sort((a, b) => a.sourceCreatedAt - b.sourceCreatedAt)
          .map((summary) => summary.sourceId);
      }
    }
    if (pageIds !== null) {
      const pages = await Promise.all(
        pageIds.slice(0, PAGE_BATCH).map((pageId) => {
          const id = ctx.db.normalizeId("pages", pageId);
          return id && ctx.db.get(id);
        }),
      );
      const rest = pageIds.slice(PAGE_BATCH);
      return {
        text: pages
          // A page can change or go away between batches.
          .filter((p) => p !== null)
          .filter(
            (p) =>
              p.userId === args.userId &&
              p.courseCanvasId === args.courseCanvasId &&
              mayNameStaff(p),
          )
          .map((p) => courseText(p.body ?? "", args.courseCanvasId))
          .join("\n"),
        cursor: PAGE_IDS + rest.join(","),
        done: rest.length === 0,
      };
    }
    // Courses without complete summaries still read every page.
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
        .filter(mayNameStaff)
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
      ...coursesTable.validator.fields,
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

/** PDFs that may name the course staff, with their text when it is already extracted. */
export const documents = internalQuery({
  args: { userId: v.string(), courseCanvasId: v.number() },
  returns: v.array(
    v.object({
      canvasId: v.number(),
      url: v.string(),
      fingerprint: v.string(),
      text: v.union(v.string(), v.null()),
    }),
  ),
  handler: async (ctx, args) => {
    const files = await ctx.db
      .query("files")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", args.userId).eq("courseCanvasId", args.courseCanvasId),
      )
      .take(1000);
    const candidates = files
      .filter(
        (f) =>
          !f.lockedForUser &&
          !f.hidden &&
          f.contentType === "application/pdf" &&
          /syllabus|course.*info/i.test(f.displayName),
      )
      .slice(0, 3);
    return await Promise.all(
      candidates.map(async (f) => {
        const fingerprint = sourceFingerprint("files", f)!;
        const cached = await ctx.db
          .query("courseDocuments")
          .withIndex("by_user_course_file", (q) =>
            q
              .eq("userId", args.userId)
              .eq("courseCanvasId", args.courseCanvasId)
              .eq("fileCanvasId", f.canvasId),
          )
          .unique();
        return {
          canvasId: f.canvasId,
          url: f.url,
          fingerprint,
          text: cached?.fingerprint === fingerprint ? cached.text : null,
        };
      }),
    );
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
