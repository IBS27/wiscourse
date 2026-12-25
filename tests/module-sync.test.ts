import { afterEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { internal } from "../convex/_generated/api";
import type { ActionCtx, MutationCtx } from "../convex/_generated/server";
import { CanvasClient } from "../convex/canvas/client";
import { syncCourseContent } from "../convex/canvas/syncContent";
import type { ModuleItemRow, ModuleRow } from "../convex/storeContent";

const convexModules = import.meta.glob("../convex/**/*.{ts,js}");
const scope = { userId: "student", courseCanvasId: 1 };

type Content = { modules: ModuleRow[]; items: ModuleItemRow[] };

/** 6 modules with 10 items each. */
const content: Content = {
  modules: Array.from({ length: 6 }, (_, m) => ({
    canvasId: m + 1, name: `Module ${m + 1}`, position: m + 1, state: "unlocked" as const,
    prerequisiteModuleCanvasIds: [], requireSequentialProgress: false, published: true, itemCount: 10,
  })),
  items: Array.from({ length: 60 }, (_, i) => ({
    canvasId: 100 + i, moduleCanvasId: Math.floor(i / 10) + 1, position: (i % 10) + 1, indent: 0,
    type: "Assignment" as const, title: `Item ${i}`, contentCanvasId: 1000 + i, published: true,
    completionRequirement: { type: "must_submit", completed: false },
  })),
};
const modulesChanged = content.modules.slice(0, 5).map((row, i) => (i === 0 ? { ...row, name: "Renamed" } : row));
const itemsChanged = content.items.slice(0, 59).map((row, i) => (i === 0 ? { ...row, title: "Renamed item" } : row));

async function measure(t: ReturnType<typeof convexTest>, write: (ctx: MutationCtx) => Promise<unknown>) {
  const metrics = await t.mutation(async (ctx) => {
    await write(ctx as unknown as MutationCtx);
    return ctx.meta.getTransactionMetrics();
  });
  return { bytesRead: metrics.bytesRead.used, documentsWritten: metrics.documentsWritten.used };
}

const combined = (next: Content) => (ctx: MutationCtx) =>
  ctx.runMutation(internal.storeContent.upsertModulesWithItems, {
    ...scope, ...next, pruneModules: true, pruneItems: true,
  });
const oldPair = (next: Content) => async (ctx: MutationCtx) => {
  await ctx.runMutation(internal.storeContent.upsertModules, { ...scope, rows: next.modules, prune: true });
  await ctx.runMutation(internal.storeContent.upsertModuleItems, { ...scope, rows: next.items, prune: true });
};

async function setup() {
  const t = convexTest(schema, convexModules);
  await measure(t, combined(content));
  await t.run((ctx) => ctx.db.insert("courseInterpretations", {
    ...scope, enabled: true, sourceRevision: 0, generation: 0, status: "ready",
    requestedAt: 0, model: "test", promptVersion: "test",
  }));
  const state = () => t.run(async (ctx) => {
    const tree = await ctx.db.query("courseModuleTrees").unique();
    const interpretation = await ctx.db.query("courseInterpretations").unique();
    return { modules: tree?.modules, sourceRevision: interpretation?.sourceRevision };
  });
  return { t, state };
}

afterEach(() => vi.unstubAllGlobals());

it.each([
  ["modules", { modules: modulesChanged, items: content.items }],
  ["items", { modules: content.modules, items: itemsChanged }],
  ["both", { modules: modulesChanged, items: itemsChanged }],
])("stores the same tree and source revision as the old pair when %s changed", async (_, next) => {
  const before = await setup();
  const after = await setup();
  await measure(before.t, oldPair(next));
  await measure(after.t, combined(next));
  const state = await after.state();
  expect(state).toEqual(await before.state());
  expect(state.modules).toHaveLength(next.modules.length);
});

it("rebuilds the tree once when modules and items both changed", async () => {
  const next = { modules: modulesChanged, items: itemsChanged };
  const old = await measure((await setup()).t, oldPair(next));
  const now = await measure((await setup()).t, combined(next));
  expect(now.documentsWritten).toBe(old.documentsWritten - 1);
  expect(now.bytesRead).toBeLessThan(old.bytesRead);
});

it("writes nothing on an unchanged replay", async () => {
  const { t } = await setup();
  expect((await measure(t, combined(content))).documentsWritten).toBe(0);
});

it("keeps old items when one item listing is denied, while modules still update, in one mutation", async () => {
  const { t, state } = await setup();
  // Module 1 omits its items and its listing 403s. Module 6 is gone.
  vi.stubGlobal("fetch", vi.fn(async (input: string) =>
    new URL(input).pathname.endsWith("/courses/1/modules")
      ? new Response(JSON.stringify(modulesChanged.map((row) => ({
          id: row.canvasId, name: row.name, position: row.position, state: row.state,
          published: row.published, items_count: 10,
          items: row.canvasId === 1 ? undefined : content.items
            .filter((item) => item.moduleCanvasId === row.canvasId)
            .map((item) => ({
              id: item.canvasId, module_id: item.moduleCanvasId, position: item.position,
              type: item.type, title: item.title, content_id: item.contentCanvasId,
            })),
        }))), { status: 200 })
      : new Response('{"status":"unauthorized"}', { status: 403 })));
  const runMutation = vi.fn(t.mutation);
  await syncCourseContent(
    { runMutation } as unknown as ActionCtx,
    scope.userId,
    new CanvasClient({ instance: "canvas.wisc.edu", accessToken: "test-token" }),
    scope.courseCanvasId,
    { full: false },
  );
  expect(runMutation).toHaveBeenCalledTimes(1);
  const { modules } = await state();
  expect(modules?.map((module) => module.canvasId)).toEqual([1, 2, 3, 4, 5]);
  expect(modules?.[0]).toMatchObject({ name: "Renamed" });
  expect(modules?.[0].items.map((item) => item.title)).toEqual(content.items.slice(0, 10).map((item) => item.title));
});
