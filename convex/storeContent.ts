// Persistence for per-course Canvas content (modules, module items, pages,
// folders, files). Actions in canvas/syncContent.ts only talk to Canvas;
// every write lands here, where Convex gives us exactly-once semantics.
//
// Each mutation takes the *complete* set of rows it was given for one
// course. `prune: true` means "this payload is authoritative" (a full
// sync fetched everything), so rows Canvas no longer returns are deleted.

import { touchInterpretation } from "./lib/interpretationRevision";
import { v, type Infer } from "convex/values";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { completionRequirement, moduleItemType, moduleState } from "./lib/fields";
import { removeSearchEntry, updateSearchEntry } from "./lib/searchEntries";
import { upsertByCanvasId } from "./lib/upsert";
import {
  markCoursePagesSummarized,
  rebuildCourseHubMeta,
  rebuildCourseModuleTree,
  removePageSummary,
  syncPageSummary,
} from "./lib/projections";
import {
  loadSyncManifest,
  patchManifestRow,
  patchManifestRows,
  saveSyncManifest,
} from "./lib/syncManifest";

// Row validators mirror the schema tables minus the columns this layer
// fills in itself (userId, courseCanvasId, syncedAt).

const moduleRow = v.object({
  canvasId: v.number(),
  name: v.string(),
  position: v.number(),
  unlockAt: v.optional(v.number()),
  state: v.optional(moduleState),
  prerequisiteModuleCanvasIds: v.array(v.number()),
  requireSequentialProgress: v.boolean(),
  published: v.optional(v.boolean()),
  itemCount: v.optional(v.number()),
});

const moduleItemRow = v.object({
  canvasId: v.number(),
  moduleCanvasId: v.number(),
  position: v.number(),
  indent: v.number(),
  type: moduleItemType,
  title: v.string(),
  contentCanvasId: v.optional(v.number()),
  pageUrl: v.optional(v.string()),
  externalUrl: v.optional(v.string()),
  htmlUrl: v.optional(v.string()),
  published: v.optional(v.boolean()),
  completionRequirement: v.optional(completionRequirement),
});

const pageRow = v.object({
  canvasId: v.number(),
  url: v.string(),
  title: v.string(),
  body: v.optional(v.string()),
  isFrontPage: v.boolean(),
  contentUnavailable: v.optional(v.boolean()),
  published: v.boolean(),
  updatedAt: v.optional(v.number()),
  htmlUrl: v.string(),
  lockedForUser: v.optional(v.boolean()),
});

const folderRow = v.object({
  canvasId: v.number(),
  parentFolderCanvasId: v.optional(v.number()),
  name: v.string(),
  fullName: v.string(),
  position: v.optional(v.number()),
  filesCount: v.optional(v.number()),
  foldersCount: v.optional(v.number()),
  lockedForUser: v.optional(v.boolean()),
});

const fileRow = v.object({
  canvasId: v.number(),
  folderCanvasId: v.optional(v.number()),
  displayName: v.string(),
  filename: v.string(),
  contentType: v.string(),
  size: v.number(),
  url: v.string(),
  thumbnailUrl: v.optional(v.string()),
  updatedAt: v.optional(v.number()),
  modifiedAt: v.optional(v.number()),
  lockedForUser: v.optional(v.boolean()),
  hidden: v.optional(v.boolean()),
});

export type ModuleRow = Infer<typeof moduleRow>;
export type ModuleItemRow = Infer<typeof moduleItemRow>;
export type PageRow = Infer<typeof pageRow>;
export type FolderRow = Infer<typeof folderRow>;
export type FileRow = Infer<typeof fileRow>;

type ContentPayload<Row> = {
  userId: string;
  courseCanvasId: number;
  rows: Row[];
  prune: boolean;
};

/** Upserts one table of the module tree. Returns whether the tree is stale. */
async function storeModuleRows(
  ctx: MutationCtx,
  payload:
    | ({ table: "modules" } & ContentPayload<ModuleRow>)
    | ({ table: "moduleItems" } & ContentPayload<ModuleItemRow>),
): Promise<boolean> {
  const { table, userId, courseCanvasId, prune } = payload;
  const rows = payload.rows.map((row) => ({ ...row, courseCanvasId }));
  const res = await upsertByCanvasId(ctx, table, userId, rows, undefined, {
    courseCanvasId,
    prune,
  });
  return res.changedCount > 0 || res.deleted.length > 0;
}

/** Stores a course's modules and items together and rebuilds the tree once. */
export const upsertModulesWithItems = internalMutation({
  args: {
    userId: v.string(),
    courseCanvasId: v.number(),
    modules: v.array(moduleRow),
    items: v.array(moduleItemRow),
    pruneModules: v.boolean(),
    pruneItems: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { userId, courseCanvasId } = args;
    // One at a time: both can bump the interpretation's sourceRevision, and
    // running them in parallel would lose a bump.
    const modulesChanged = await storeModuleRows(ctx, {
      table: "modules", userId, courseCanvasId, rows: args.modules, prune: args.pruneModules,
    });
    const itemsChanged = await storeModuleRows(ctx, {
      table: "moduleItems", userId, courseCanvasId, rows: args.items, prune: args.pruneItems,
    });
    if (modulesChanged || itemsChanged) {
      await rebuildCourseModuleTree(ctx, userId, courseCanvasId);
    }
    return null;
  },
});

// upsertModules and upsertModuleItems are no longer called. Kept for one
// release because a sync action already running during a deploy still calls
// them by name. Remove them in the release after upsertModulesWithItems ships.
export const upsertModules = internalMutation({
  args: {
    userId: v.string(),
    courseCanvasId: v.number(),
    rows: v.array(moduleRow),
    prune: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    if (await storeModuleRows(ctx, { table: "modules", ...args })) {
      await rebuildCourseModuleTree(ctx, args.userId, args.courseCanvasId);
    }
    return null;
  },
});

export const upsertModuleItems = internalMutation({
  args: {
    userId: v.string(),
    courseCanvasId: v.number(),
    rows: v.array(moduleItemRow),
    prune: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    if (await storeModuleRows(ctx, { table: "moduleItems", ...args })) {
      await rebuildCourseModuleTree(ctx, args.userId, args.courseCanvasId);
    }
    return null;
  },
});

export const upsertPages = internalMutation({
  args: {
    userId: v.string(),
    courseCanvasId: v.number(),
    rows: v.array(pageRow),
    prune: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const rows = args.rows.map((row) => ({
      ...row,
      courseCanvasId: args.courseCanvasId,
    }));
    await upsertByCanvasId(ctx, "pages", args.userId, rows, undefined, {
      courseCanvasId: args.courseCanvasId,
      prune: args.prune,
    });
    return null;
  },
});

export const upsertFolders = internalMutation({
  args: {
    userId: v.string(),
    courseCanvasId: v.number(),
    rows: v.array(folderRow),
    prune: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const rows = args.rows.map((row) => ({
      ...row,
      courseCanvasId: args.courseCanvasId,
    }));
    await upsertByCanvasId(ctx, "folders", args.userId, rows, undefined, {
      courseCanvasId: args.courseCanvasId,
      prune: args.prune,
    });
    return null;
  },
});

export const upsertFiles = internalMutation({
  args: {
    userId: v.string(),
    courseCanvasId: v.number(),
    rows: v.array(fileRow),
    prune: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const rows = args.rows.map((row) => ({
      ...row,
      courseCanvasId: args.courseCanvasId,
    }));
    const res = await upsertByCanvasId(ctx, "files", args.userId, rows, undefined, {
      courseCanvasId: args.courseCanvasId,
      prune: args.prune,
    });
    if (res.changedCount > 0 || res.deleted.length > 0) {
      await rebuildCourseHubMeta(ctx, args.userId, args.courseCanvasId);
    }
    return null;
  },
});

const SUMMARY_READ_BUDGET_BYTES = 8 * 1024 * 1024;
const SUMMARY_QUERY_BUDGET = 2000;

/**
 * Reads only the pages without a summary, a few at a time. Stops at half the
 * transaction limits; the next prune picks up the rest.
 */
async function createMissingPageSummaries(
  ctx: MutationCtx,
  userId: string,
  pageIds: Iterable<number>,
  summarized: ReadonlySet<number>,
): Promise<number> {
  const missing = [...pageIds].filter((id) => !summarized.has(id));
  let created = 0;
  for (let i = 0; i < missing.length; i += 4) {
    const { bytesRead, databaseQueries } = await ctx.meta.getTransactionMetrics();
    if (bytesRead.used > SUMMARY_READ_BUDGET_BYTES || databaseQueries.used > SUMMARY_QUERY_BUDGET) break;
    await Promise.all(
      missing.slice(i, i + 4).map(async (canvasId) => {
        const page = await ctx.db
          .query("pages")
          .withIndex("by_user_canvasId", (q) => q.eq("userId", userId).eq("canvasId", canvasId))
          .unique();
        if (page === null) return;
        await syncPageSummary(ctx, page);
        created++;
      }),
    );
  }
  return created;
}

// These finish a paged content fetch without sending all HTML in one mutation.
export const prunePages = internalMutation({
  args: {
    userId: v.string(),
    courseCanvasId: v.number(),
    keepCanvasIds: v.array(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const keep = new Set(args.keepCanvasIds);
    // Sharded manifest fast path avoids scanning all full HTML page docs.
    const [manifest, hubMeta] = await Promise.all([
      loadSyncManifest(ctx, args.userId, "pages", args.courseCanvasId),
      ctx.db
        .query("courseHubMeta")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", args.userId).eq("courseCanvasId", args.courseCanvasId),
        )
        .unique(),
    ]);
    if (manifest !== null) {
      const toDeleteIds: number[] = [];
      for (const id of manifest.entries.keys()) {
        if (!keep.has(id)) toDeleteIds.push(id);
      }
      if (toDeleteIds.length > 0) {
        await Promise.all([
          touchInterpretation(ctx, args.userId, args.courseCanvasId),
          ...toDeleteIds.map(async (canvasId) => {
            manifest.entries.delete(canvasId);
            const page = await ctx.db
              .query("pages")
              .withIndex("by_user_canvasId", (q) =>
                q.eq("userId", args.userId).eq("canvasId", canvasId),
              )
              .unique();
            await Promise.all([
              page ? ctx.db.delete(page._id) : Promise.resolve(),
              removePageSummary(ctx, args.userId, canvasId),
              removeSearchEntry(ctx, "pages", args.userId, canvasId),
            ]);
          }),
        ]);
        await saveSyncManifest(
          ctx,
          manifest.docs,
          args.userId,
          "pages",
          args.courseCanvasId,
          manifest.entries,
        );
      }
      if (hubMeta?.pageSummariesReady !== true) {
        const summaries = await ctx.db
          .query("pageSummaries")
          .withIndex("by_user_course", (q) =>
            q.eq("userId", args.userId).eq("courseCanvasId", args.courseCanvasId),
          )
          .collect();
        // Unchanged legacy pages were never rewritten, so they have no summary yet.
        const created = await createMissingPageSummaries(
          ctx,
          args.userId,
          manifest.entries.keys(),
          new Set(summaries.map((summary) => summary.canvasId)),
        );
        if (summaries.length + created === manifest.entries.size) {
          await markCoursePagesSummarized(ctx, args.userId, args.courseCanvasId);
        }
      }
      return null;
    }

    const pages = await ctx.db
      .query("pages")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", args.userId).eq("courseCanvasId", args.courseCanvasId),
      )
      .take(2001);
    if (pages.length > 2000)
      throw new Error("Course page snapshot exceeds 2000 pages");
    const toDelete = pages.filter((page) => !keep.has(page.canvasId));
    const keptPages = pages.filter((page) => keep.has(page.canvasId));
    if (toDelete.length > 0) {
      await Promise.all([
        touchInterpretation(ctx, args.userId, args.courseCanvasId),
        ...toDelete.map(async (page) => {
          await Promise.all([
            ctx.db.delete(page._id),
            removePageSummary(ctx, args.userId, page.canvasId),
            removeSearchEntry(ctx, "pages", args.userId, page.canvasId),
          ]);
        }),
      ]);
    }
    if (hubMeta?.pageSummariesReady !== true) {
      await Promise.all(keptPages.map((page) => syncPageSummary(ctx, page)));
      await markCoursePagesSummarized(ctx, args.userId, args.courseCanvasId);
    }
    return null;
  },
});

export const markPageUnavailable = internalMutation({
  args: { userId: v.string(), courseCanvasId: v.number(), url: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("pages")
      .withIndex("by_user_course_url", (q) =>
        q
          .eq("userId", args.userId)
          .eq("courseCanvasId", args.courseCanvasId)
          .eq("url", args.url),
      )
      .unique();
    if (page && (!page.contentUnavailable || page.body)) {
      const updated = { ...page, body: "", contentUnavailable: true };
      await Promise.all([
        touchInterpretation(ctx, args.userId, args.courseCanvasId),
        ctx.db.patch(page._id, { body: "", contentUnavailable: true, syncedAt: Date.now() }),
        syncPageSummary(ctx, updated),
        updateSearchEntry(ctx, "pages", updated),
        patchManifestRow(ctx, args.userId, "pages", args.courseCanvasId, page.canvasId, updated),
      ]);
    }
    return null;
  },
});

export const setFrontPage = internalMutation({
  args: {
    userId: v.string(),
    courseCanvasId: v.number(),
    canvasId: v.union(v.number(), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const previous = await ctx.db
      .query("pages")
      .withIndex("by_user_course_front", (q) =>
        q
          .eq("userId", args.userId)
          .eq("courseCanvasId", args.courseCanvasId)
          .eq("isFrontPage", true),
      )
      .take(100);
    if (previous.length === 100)
      throw new Error("Too many front pages for one course");
    const stale = previous.filter((page) => page.canvasId !== args.canvasId);
    if (stale.length > 0) {
      const now = Date.now();
      const manifestUpdates: Array<{ canvasId: number; row: Record<string, unknown> }> = [];
      await Promise.all([
        touchInterpretation(ctx, args.userId, args.courseCanvasId),
        ...stale.map(async (page) => {
          const updated = { ...page, isFrontPage: false };
          manifestUpdates.push({ canvasId: page.canvasId, row: updated });
          await Promise.all([
            ctx.db.patch(page._id, { isFrontPage: false, syncedAt: now }),
            syncPageSummary(ctx, updated),
          ]);
        }),
      ]);
      await patchManifestRows(
        ctx,
        args.userId,
        "pages",
        args.courseCanvasId,
        manifestUpdates,
      );
    }
    return null;
  },
});
