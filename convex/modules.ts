import { v } from "convex/values";
import { query } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";

/**
 * The modules page of a course: modules in Canvas order, each with its
 * items nested. Two indexed reads, no per-module fan-out — moduleItems
 * carry `courseCanvasId` precisely so this stays one query.
 */
export const listByCourse = query({
  args: { courseCanvasId: v.number() },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) return [];

    // 1-doc materialized module tree fast path.
    const tree = await ctx.db
      .query("courseModuleTrees")
      .withIndex("by_user_course", (q) =>
        q.eq("userId", identity.subject).eq("courseCanvasId", args.courseCanvasId),
      )
      .unique();
    if (tree !== null) return tree.modules;

    const [modules, items] = await Promise.all([
      ctx.db
        .query("modules")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", identity.subject).eq("courseCanvasId", args.courseCanvasId),
        )
        .collect(),
      ctx.db
        .query("moduleItems")
        .withIndex("by_user_course", (q) =>
          q.eq("userId", identity.subject).eq("courseCanvasId", args.courseCanvasId),
        )
        .collect(),
    ]);

    const byModule = new Map<number, Doc<"moduleItems">[]>();
    for (const item of items) {
      const bucket = byModule.get(item.moduleCanvasId);
      if (bucket) bucket.push(item);
      else byModule.set(item.moduleCanvasId, [item]);
    }
    for (const bucket of byModule.values()) {
      bucket.sort((a, b) => a.position - b.position);
    }

    return modules
      .sort((a, b) => a.position - b.position)
      .map((module) => ({
        canvasId: module.canvasId,
        courseCanvasId: module.courseCanvasId,
        name: module.name,
        position: module.position,
        unlockAt: module.unlockAt,
        state: module.state,
        prerequisiteModuleCanvasIds: module.prerequisiteModuleCanvasIds,
        requireSequentialProgress: module.requireSequentialProgress,
        published: module.published,
        itemCount: module.itemCount,
        items: (byModule.get(module.canvasId) ?? []).map((item) => ({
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
        })),
      }));
  },
});
