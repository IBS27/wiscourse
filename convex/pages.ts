import { v } from "convex/values";
import { query } from "./_generated/server";
import { pagesTable } from "./lib/mirrorTables";
import type { Doc } from "./_generated/dataModel";

/** A page row minus its HTML body — what a list of pages needs. */
type PageSummary = Omit<Doc<"pages">, "body" | "syncedAt"> & { syncedAt?: number };

function summarize(page: Doc<"pages">): PageSummary {
  return {
    _id: page._id,
    _creationTime: page._creationTime,
    userId: page.userId,
    courseCanvasId: page.courseCanvasId,
    canvasId: page.canvasId,
    syncedAt: page.syncedAt,
    url: page.url,
    title: page.title,
    isFrontPage: page.isFrontPage,
    published: page.published,
    updatedAt: page.updatedAt,
    htmlUrl: page.htmlUrl,
    lockedForUser: page.lockedForUser,
  };
}

/**
 * Page index for a course. Reads compact `pageSummaries` (no HTML bodies)
 * only once `courseHubMeta.pageSummariesReady` confirms the course's page
 * summaries are complete; otherwise falls back to `pages`.
 */
export const listByCourse = query({
  args: { courseCanvasId: v.number() },
  handler: async (ctx, args): Promise<PageSummary[]> => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) return [];
    const hubMeta = await ctx.db
      .query("courseHubMeta")
      .withIndex("by_user_course", (q) =>
        q
          .eq("userId", identity.subject)
          .eq("courseCanvasId", args.courseCanvasId),
      )
      .unique();
    if (hubMeta?.pageSummariesReady === true) {
      const summaries = await ctx.db
        .query("pageSummaries")
        .withIndex("by_user_course", (q) =>
          q
            .eq("userId", identity.subject)
            .eq("courseCanvasId", args.courseCanvasId),
        )
        .collect();
      return summaries
        .sort((a, b) => {
          if (a.isFrontPage !== b.isFrontPage) return a.isFrontPage ? -1 : 1;
          return a.title.localeCompare(b.title);
        })
        .map((row) => ({
          _id: row.sourceId,
          _creationTime: row.sourceCreatedAt,
          userId: row.userId,
          courseCanvasId: row.courseCanvasId,
          canvasId: row.canvasId,
          url: row.url,
          title: row.title,
          isFrontPage: row.isFrontPage,
          contentUnavailable: row.contentUnavailable,
          published: row.published,
          updatedAt: row.updatedAt,
          htmlUrl: row.htmlUrl,
          lockedForUser: row.lockedForUser,
        }));
    }
    const pages = await ctx.db
      .query("pages")
      .withIndex("by_user_course", (q) =>
        q
          .eq("userId", identity.subject)
          .eq("courseCanvasId", args.courseCanvasId),
      )
      .collect();
    return pages
      .sort((a, b) => {
        if (a.isFrontPage !== b.isFrontPage) return a.isFrontPage ? -1 : 1;
        return a.title.localeCompare(b.title);
      })
      .map(summarize);
  },
});

/** One page by its Canvas slug — the stable key Canvas uses in links. */
export const get = query({
  args: { courseCanvasId: v.number(), url: v.string() },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) return null;
    return await ctx.db
      .query("pages")
      .withIndex("by_user_course_url", (q) =>
        q
          .eq("userId", identity.subject)
          .eq("courseCanvasId", args.courseCanvasId)
          .eq("url", args.url),
      )
      .unique();
  },
});

export const front = query({
  args: { courseCanvasId: v.number() },
  returns: v.union(
    v.null(),
    v.object({
      _id: v.id("pages"),
      _creationTime: v.number(),
      ...pagesTable.validator.fields,
    }),
  ),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) return null;
    return await ctx.db
      .query("pages")
      .withIndex("by_user_course_front", (q) =>
        q
          .eq("userId", identity.subject)
          .eq("courseCanvasId", args.courseCanvasId)
          .eq("isFrontPage", true),
      )
      .order("desc")
      .first();
  },
});
