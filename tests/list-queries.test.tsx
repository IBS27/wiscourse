// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { convexTest } from "convex-test";
import { getFunctionName, type FunctionReference } from "convex/server";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { FeedItem } from "../convex/inbox";
import { TODO_FUTURE_MS, TODO_PAST_MS } from "../convex/lib/listWindows";
import schema from "../convex/schema";
import type { TodoItem } from "../convex/todos";
import { listBucket, trimFeed, trimTodos, useInboxFeed, useTodoList } from "../src/lib/list-queries";
import { OwnerSession } from "../src/lib/owner-session";

const server = vi.hoisted(() => ({ calls: [] as [string, unknown][], results: new Map<string, unknown>() }));
vi.mock("../src/lib/convex-query", () => ({
  useStableQuery: (query: FunctionReference<"query">, args: unknown) => {
    const name = getFunctionName(query);
    server.calls.push([name, args]);
    return server.results.get(name);
  },
}));

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const MIN = 60_000;
const STEP = 15 * MIN;
const DAY = 86_400_000;
const userId = "user_2abcdefghijklmnopqrstuvwxyz";
// Spans the end of daylight saving time in Madison (Nov 1, 2026).
const START = Date.UTC(2026, 9, 31, 5);
const DAYS = 3;

describe("trimmed one-day bucket", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
  });
  afterEach(() => void vi.useRealTimers());

  it.each([true, false])("shows the exact window at every step (course projections: %s)", async (projected) => {
    const t = convexTest(schema, modules);
    const student = t.withIdentity({ subject: userId });
    const base = { userId, courseCanvasId: 1, syncedAt: START };
    // Offsets that cross an edge during the run, on and off the 15-minute grid.
    const offsets = [0, 1, STEP, 7 * STEP + 1, DAY - 1, DAY, DAY + 5 * STEP, 2.5 * DAY, 10 * DAY];
    let id = 0;
    await t.run(async (ctx) => {
      await ctx.db.insert("courses", { userId, canvasId: 1, name: "A", courseCode: "A", enrollmentState: "active", syncedAt: START });
      const assignment = async (fields: { dueAt?: number; canvasCreatedAt?: number; postedAt?: number }) => {
        const { postedAt, ...rest } = fields;
        id++;
        await ctx.db.insert("assignments", {
          ...base, ...rest, canvasId: id, name: `HW ${id}`, htmlUrl: "", submissionTypes: ["online_upload"],
          submission: postedAt === undefined ? undefined : { workflowState: "graded", postedAt },
        });
        return id;
      };
      const plan = (canvasId: number, doneAt?: number) =>
        ctx.db.insert("todos", { userId, source: "canvas", canvasKind: "assignment", canvasId, courseCanvasId: 1, subtasks: [], doneAt });
      for (const offset of offsets) {
        const past = START - 30 * DAY + offset;
        await assignment({ dueAt: past });
        await assignment({ dueAt: START + 120 * DAY + offset });
        await plan(await assignment({ dueAt: past })); // planned: stays
        await plan(await assignment({ dueAt: START - 60 * DAY }), past); // leaves by doneAt
        await plan(await assignment({}), past); // undated, leaves by doneAt
        await assignment({ canvasCreatedAt: START - 7 * DAY + offset });
        await assignment({ postedAt: past });
        const changed = await assignment({});
        await ctx.db.insert("assignmentChanges", { userId, courseCanvasId: 1, assignmentCanvasId: changed, field: "dueAt", changedAt: past });
        await ctx.db.insert("discussions", { ...base, canvasId: ++id, title: `Post ${id}`, isAnnouncement: true, postedAt: past, htmlUrl: "", readState: "unread", unreadCount: 0 });
        await ctx.db.insert("todos", { userId, source: "local", title: `Task ${id}`, subtasks: [], dueAt: START - 90 * DAY, doneAt: past });
      }
      await assignment({}); // undated, unplanned: never listed
      await ctx.db.insert("todos", { userId, source: "local", title: "Undated", subtasks: [] });
    });
    if (projected) await t.mutation(internal.listMigration.backfillCourseProjections, { userId, courseCanvasId: 1 });

    const sizes = { feed: new Set<number>(), todos: new Set<number>(), buckets: new Set<number>() };
    let bucket = NaN;
    let feed: FeedItem[] = [];
    let todos: TodoItem[] = [];
    for (let now = START; now <= START + DAYS * DAY; now += STEP) {
      vi.setSystemTime(now);
      if (listBucket(now, userId) !== bucket) {
        bucket = listBucket(now, userId);
        sizes.buckets.add(bucket);
        feed = await student.query(api.inbox.feed, { now: bucket });
        todos = await student.query(api.todos.list, { now: bucket });
      }
      const shownFeed = trimFeed(feed, now);
      const shownTodos = trimTodos(todos, now);
      expect(shownFeed).toEqual(await student.query(api.inbox.feed, { now }));
      expect(shownTodos).toEqual(
        await student.query(api.todos.list, { from: now - TODO_PAST_MS, to: now + TODO_FUTURE_MS }),
      );
      sizes.feed.add(shownFeed.length);
      sizes.todos.add(shownTodos.length);
    }
    expect(sizes.buckets.size).toBe(DAYS + 1);
    // The run did cross edges, so the comparison is not vacuous.
    expect(sizes.feed.size).toBeGreaterThan(5);
    expect(sizes.todos.size).toBeGreaterThan(5);

    // Everything on screen is marked; nothing unread is left behind a trim.
    await student.mutation(api.inbox.markAllSeen, {});
    const now = START + DAYS * DAY;
    const after = trimFeed(await student.query(api.inbox.feed, { now: listBucket(now, userId) }), now);
    expect(after.length).toBeGreaterThan(0);
    expect(after.filter((item) => !item.seen)).toEqual([]);
  });
});

it("spreads users over the day and keeps each bucket within one day", () => {
  const starts = Array.from({ length: 960 }, (_, i) => listBucket(START, `user_${i}abcdefghijklmnop${i * 7919}`));
  for (const start of starts) {
    expect(start).toBeLessThanOrEqual(START);
    expect(start).toBeGreaterThan(START - DAY);
  }
  const perHour = new Map<number, number>();
  for (const start of starts) {
    const hour = Math.floor((START - start) / 3_600_000);
    perHour.set(hour, (perHour.get(hour) ?? 0) + 1);
  }
  expect(perHour.size).toBe(24);
  expect(Math.max(...perHour.values())).toBeLessThan(3 * (960 / 24));
});

describe("list hooks", () => {
  let visibility: DocumentVisibilityState = "visible";
  let shown: { feed?: FeedItem[]; todos?: TodoItem[] }[] = [];
  const range = { from: 1, to: 2 };

  function Lists() {
    shown.push({ feed: useInboxFeed(), todos: useTodoList() });
    return null;
  }
  const mount = (child: ReactNode = <Lists />) => render(<OwnerSession owner={userId}>{child}</OwnerSession>);
  const args = (name: string) => [...new Set(server.calls.filter((c) => c[0] === name).map((c) => JSON.stringify(c[1])))];
  // One `act` per tick, so every clock change renders.
  const advance = (ms: number) => {
    for (let t = 0; t < ms; t += STEP) act(() => void vi.advanceTimersByTime(STEP));
  };

  beforeEach(() => {
    vi.useFakeTimers();
    // Just inside this user's bucket, past the first 15-minute tick.
    vi.setSystemTime(listBucket(START, userId) + STEP + MIN);
    visibility = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    server.calls = [];
    shown = [];
    const now = Date.now();
    server.results = new Map<string, unknown>([
      ["inbox:feed", [{ type: "grade", at: now }, { type: "assignment", at: now - 7 * DAY + 12 * 3_600_000 }]],
      ["todos:list", [{ kind: "assignment", dueAt: now }, { kind: "local" }]],
    ]);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("holds one subscription and one array while the window slides, then trims without refetching", () => {
    mount(<><Lists /><Lists /></>);
    advance(6 * 3_600_000);
    expect(args("inbox:feed")).toHaveLength(1);
    expect(args("todos:list")).toHaveLength(1);
    expect(shown.length).toBeGreaterThan(20);
    expect(new Set(shown.map((s) => s.feed)).size).toBe(1);
    expect(shown.at(-1)!.feed).toBe(server.results.get("inbox:feed"));
    expect(shown.at(-1)!.todos).toBe(server.results.get("todos:list"));

    advance(7 * 3_600_000);
    expect(shown.at(-1)!.feed).toHaveLength(1);
    expect(args("inbox:feed")).toHaveLength(1);
  });

  it("refetches once, and trims the old result at once, after days hidden", () => {
    mount();
    visibility = "hidden";
    advance(40 * DAY);
    expect(args("inbox:feed")).toHaveLength(1);
    visibility = "visible";
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    // The mock still returns the first result, as when offline.
    expect(args("inbox:feed")).toHaveLength(2);
    expect(shown.at(-1)!.feed).toEqual([]);
    expect(shown.at(-1)!.todos).toEqual([{ kind: "local" }]);
  });

  it("passes an explicit range through untrimmed", () => {
    let result: unknown;
    function Range() {
      result = useTodoList(range);
      return null;
    }
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date"] });
    mount(<Range />);
    expect(args("todos:list")).toEqual([JSON.stringify(range)]);
    expect(result).toBe(server.results.get("todos:list"));
  });
});
