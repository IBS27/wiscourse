// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { convexTest } from "convex-test";
import { ConvexProvider, type ConvexReactClient } from "convex/react";
import { getFunctionName, type FunctionArgs, type FunctionReference, type FunctionReturnType } from "convex/server";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import { CommandPaletteDialog } from "../src/components/search/command-palette-dialog";

// The palette itself is irrelevant to paging, and its theme code needs matchMedia.
vi.mock("../src/components/search/palette", () => ({ Palette: () => null }));

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";
type SearchArgs = FunctionArgs<typeof api.search.index>;
type SearchPage = FunctionReturnType<typeof api.search.index>;

/** Two courses, the first completed if it has any inactive files. Each file has its own folder. */
async function setup(files: { inactive: number; active: number }) {
  const t = convexTest(schema, modules);
  await t.mutation(internal.syncStore.upsertCourses, {
    userId,
    courses: [
      { canvasId: 1, name: "Old", courseCode: "OLD", enrollmentState: files.inactive ? "completed" : "active" },
      { canvasId: 2, name: "Current", courseCode: "CS", enrollmentState: "active" },
    ],
  });
  await t.run(async (ctx) => {
    for (let i = 0; i < files.inactive + files.active; i++) {
      await ctx.db.insert("searchEntries", {
        userId, kind: "file", canvasId: 100 + i, courseCanvasId: i < files.inactive ? 1 : 2,
        title: `File ${i}`, htmlUrl: "", folderCanvasId: 100 + i,
      });
    }
  });
  return t.withIdentity({ subject: userId });
}

afterEach(cleanup);

it("loads the whole search index in a small first page and then large ones", async () => {
  // The two course rows bring the index to 1,250.
  const student = await setup({ inactive: 0, active: 1248 });
  const requested: number[] = [];
  const pages: SearchPage[] = [];
  // Just enough client for the real pagination hook, answered by the real query.
  const watches = new Map<string, { value?: SearchPage; listeners: Set<() => void> }>();
  const client = {
    logger: console,
    watchQuery(query: FunctionReference<"query">, args: SearchArgs) {
      const key = JSON.stringify([getFunctionName(query), args]);
      let watch = watches.get(key);
      if (!watch) {
        const created: { value?: SearchPage; listeners: Set<() => void> } = { listeners: new Set() };
        watches.set(key, (watch = created));
        requested.push(args.paginationOpts.numItems);
        void student.query(api.search.index, args).then((value) => {
          pages.push(value);
          created.value = value;
          created.listeners.forEach((notify) => notify());
        });
      }
      const { listeners } = watch;
      return {
        localQueryResult: () => watch.value,
        onUpdate: (notify: () => void) => (listeners.add(notify), () => listeners.delete(notify)),
        journal: () => undefined,
      };
    },
  } as unknown as ConvexReactClient;
  render(
    <ConvexProvider client={client}>
      <CommandPaletteDialog open={false} mobile={false} scope={undefined} onOpenChange={vi.fn()} onScope={vi.fn()} />
    </ConvexProvider>,
  );
  await waitFor(() => expect(pages.at(-1)?.isDone).toBe(true), { timeout: 10_000 });

  expect(requested).toEqual([200, 1000, 1000]);
  expect(pages.map((page) => page.page.length)).toEqual([200, 1000, 50]);
  const ids = pages.flatMap((page) => page.page.map((row) => row.canvasId));
  expect(ids.sort((a, b) => a - b)).toEqual([1, 2, ...Array.from({ length: 1248 }, (_, i) => 100 + i)]);
});

it("caps a search page at 1,000 rows, within transaction limits when every row needs a folder lookup", async () => {
  const student = await setup({ inactive: 0, active: 1248 });
  const { result, metrics } = await student.query(async (ctx) => {
    const result: SearchPage = await ctx.runQuery(api.search.index, { paginationOpts: { cursor: null, numItems: 5000 } });
    return { result, metrics: await ctx.meta.getTransactionMetrics() };
  });
  expect(result.page).toHaveLength(1000);
  expect(result.isDone).toBe(false);
  expect(Object.keys(result).sort()).toEqual(["continueCursor", "isDone", "page"]);
  expect(metrics.databaseQueries.used).toBeGreaterThanOrEqual(998);
  expect(metrics.databaseQueries.used).toBeLessThan(1_100);
});

it("continues past a search page with only inactive courses", async () => {
  const student = await setup({ inactive: 1000, active: 5 });
  const first = await student.query(api.search.index, { paginationOpts: { cursor: null, numItems: 1000 } });
  expect(first).toMatchObject({ page: [], isDone: false });
  const second = await student.query(api.search.index, { paginationOpts: { cursor: first.continueCursor, numItems: 1000 } });
  expect(second.isDone).toBe(true);
  expect(second.page).toHaveLength(6);
});
