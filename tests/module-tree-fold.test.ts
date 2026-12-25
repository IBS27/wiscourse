import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { internal } from "../convex/_generated/api";
import type { ModuleItemRow, ModuleRow } from "../convex/storeContent";

const rebuilds = vi.hoisted(() => ({ count: 0 }));
vi.mock("../convex/lib/projections", async (importOriginal) => {
  const original = await importOriginal<typeof import("../convex/lib/projections")>();
  return {
    ...original,
    rebuildCourseModuleTree: (...args: Parameters<typeof original.rebuildCourseModuleTree>) => {
      rebuilds.count++;
      return original.rebuildCourseModuleTree(...args);
    },
  };
});

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";
const courseCanvasId = 1;
const now = Date.UTC(2026, 8, 12, 17);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  rebuilds.count = 0;
});
afterEach(() => vi.useRealTimers());

const mod = (canvasId: number, state: ModuleRow["state"]): ModuleRow => ({
  canvasId, name: `Week ${canvasId}`, position: canvasId, state,
  prerequisiteModuleCanvasIds: canvasId > 1 ? [canvasId - 1] : [],
  requireSequentialProgress: false, published: true, itemCount: 2,
});
const item = (canvasId: number, moduleCanvasId: number, completed: boolean): ModuleItemRow => ({
  canvasId, moduleCanvasId, position: canvasId % 10, indent: 0, type: "Page",
  title: `Item ${canvasId}`, pageUrl: `item-${canvasId}`, published: true,
  completionRequirement: { type: "must_view", completed },
});

const seedModules = [mod(1, "started"), mod(2, "unlocked"), mod(3, "locked")];
const seedItems = [
  item(11, 1, true), item(12, 1, false),
  item(21, 2, false), item(22, 2, false),
  item(31, 3, false), item(32, 3, false),
];

type T = ReturnType<typeof newBackend>;
const newBackend = () => convexTest(schema, modules);
type Metrics = { calls: number; read: number; written: number; bytesWritten: number; rebuilds: number };

// One course's module store step, as syncModules issues it. The snapshots
// were recorded from the former upsertModules + upsertModuleItems pair.
async function store(
  t: T,
  moduleRows: ModuleRow[],
  itemRows: ModuleItemRow[],
  completeItems: boolean,
): Promise<Metrics> {
  const before = rebuilds.count;
  const m = await t.mutation(async (ctx) => {
    await ctx.runMutation(internal.storeContent.upsertModuleTree, {
      userId, courseCanvasId, modules: moduleRows, items: itemRows, pruneItems: completeItems,
    });
    return ctx.meta.getTransactionMetrics();
  });
  const total: Metrics = {
    calls: 1,
    read: m.documentsRead.used,
    written: m.documentsWritten.used,
    bytesWritten: m.bytesWritten.used,
    rebuilds: 0,
  };
  total.rebuilds = rebuilds.count - before;
  return total;
}

async function stored(t: T) {
  return t.run(async (ctx) => {
    const strip = <D extends { _id: unknown; _creationTime: number; canvasId?: number }>(rows: D[]) =>
      rows
        .map((row) => {
          const rest: Partial<D> = { ...row };
          delete rest._id;
          delete rest._creationTime;
          return rest;
        })
        .sort((a, b) => (a.canvasId ?? 0) - (b.canvasId ?? 0));
    return {
      modules: strip(await ctx.db.query("modules").collect()),
      moduleItems: strip(await ctx.db.query("moduleItems").collect()),
      trees: strip(await ctx.db.query("courseModuleTrees").collect()),
    };
  });
}

it("stores modules, items and the tree identically, with one rebuild when both change", async () => {
  const t = newBackend();
  const seed = await store(t, seedModules, seedItems, true);
  expect(await stored(t)).toMatchSnapshot("seed");

  // Unchanged replay.
  vi.setSystemTime(now + 60_000);
  const replay = await store(t, seedModules, seedItems, true);
  expect(await stored(t)).toMatchSnapshot("seed");

  // A student finishes item 12: its completion flips and module 1 completes.
  vi.setSystemTime(now + 120_000);
  const finishedModules = [mod(1, "completed"), ...seedModules.slice(1)];
  const finishedItems = seedItems.map((row) => (row.canvasId === 12 ? item(12, 1, true) : row));
  const finish = await store(t, finishedModules, finishedItems, true);
  expect(await stored(t)).toMatchSnapshot("module state and item completion changed");

  // Incomplete item fetch: module 3 is pruned, but its missing items stay.
  vi.setSystemTime(now + 180_000);
  const partial = await store(t, finishedModules.slice(0, 2), finishedItems.slice(0, 4), false);
  expect(await stored(t)).toMatchSnapshot("modules pruned, items kept");

  // Complete fetch: the orphaned items are pruned too.
  vi.setSystemTime(now + 240_000);
  const pruned = await store(t, finishedModules.slice(0, 2), finishedItems.slice(0, 4), true);
  expect(await stored(t)).toMatchSnapshot("items pruned");

  // The two-mutation path this replaced measured (convex-test, summed):
  // seed 14 read / 13 written / 2 rebuilds, finish 30 / 6 / 2.
  expect(seed).toMatchObject({ calls: 1, read: 9, written: 12, rebuilds: 1 });
  expect(replay).toMatchObject({ calls: 1, written: 0, rebuilds: 0 });
  expect(finish).toMatchObject({ calls: 1, read: 19, written: 5, rebuilds: 1 });
  expect(partial).toMatchObject({ calls: 1, rebuilds: 1 });
  expect(pruned).toMatchObject({ calls: 1, rebuilds: 1 });
});
