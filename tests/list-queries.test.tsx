// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { convexTest } from "convex-test";
import { getFunctionName, type FunctionReference } from "convex/server";
import { useMemo, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { FeedItem } from "../convex/inbox";
import { LIST_BUCKET_MS, TODO_FUTURE_MS, TODO_PAST_MS } from "../convex/lib/listWindows";
import schema from "../convex/schema";
import type { TodoItem } from "../convex/todos";
import { zonedToUtc } from "../convex/lib/zones";
import { useCalendarData } from "../src/components/calendar/use-calendar";
import { calendarWeekDays, monthDays } from "../src/lib/calendar";
import { addDays } from "../src/lib/dates";
import { listBucket, listCovers, todosInRange, trimFeed, trimTodos, useInboxFeed, useTodoList, useTodoRange } from "../src/lib/list-queries";
import { OwnerSession } from "../src/lib/owner-session";

const server = vi.hoisted(() => ({ calls: [] as [string, unknown][], warmed: [] as unknown[], results: new Map<string, unknown>() }));
vi.mock("../src/lib/convex-query", () => {
  // A result stored under the exact arguments wins over one for the function.
  const useQuery = (query: FunctionReference<"query">, args: unknown) => {
    if (args === "skip") return undefined;
    const name = getFunctionName(query);
    server.calls.push([name, args]);
    const exact = `${name}${JSON.stringify(args)}`;
    return server.results.has(exact) ? server.results.get(exact) : server.results.get(name);
  };
  const warm = (_: unknown, args: unknown) => void server.warmed.push(args);
  return { useQuery, useStableQuery: useQuery, useWarmQuery: () => warm };
});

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

describe("a range taken from the sliding list", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
  });
  afterEach(() => void vi.useRealTimers());

  // Course 1 active; 2 active; 3 completed. "some" leaves course 2 on the source tables.
  it.each(["none", "some", "all"])("equals todos.list(range) (course projections: %s)", async (projected) => {
    const t = convexTest(schema, modules);
    const student = t.withIdentity({ subject: userId });
    let seed = 11;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const bucket = listBucket(START, userId);
    const [low, high] = [bucket - TODO_PAST_MS, bucket + TODO_FUTURE_MS];
    const week = { from: zonedToUtc("2026-11-01", 0, "America/Chicago"), to: zonedToUtc("2026-11-08", 0, "America/Chicago") };
    // Every edge used below, to the millisecond, and random times well past both ends.
    const edges = [low, high, week.from, week.to].flatMap((e) => [e - 1, e, e + 1]);
    const time = () => (rnd(3) === 0 ? edges[rnd(edges.length)] : low - 40 * DAY + rnd(240 * 24 * 60) * MIN);
    const maybe = <T,>(value: T) => (rnd(3) === 0 ? undefined : value);
    await t.run(async (ctx) => {
      for (const canvasId of [1, 2, 3]) {
        await ctx.db.insert("courses", { userId, canvasId, name: "C", courseCode: "C", enrollmentState: canvasId === 3 ? "completed" : "active", syncedAt: START });
      }
      for (let i = 0; i < 240; i++) {
        const kind = (["assignment", "assignment", "quiz", "discussion"] as const)[rnd(4)];
        const dueAt = maybe(time());
        const row = { userId, courseCanvasId: 1 + rnd(3), canvasId: 1000 + i, dueAt, htmlUrl: "", syncedAt: START };
        const wrapped = rnd(5) === 0 ? 1000 + rnd(240) : undefined; // listed under its assignment
        const title = `Item ${rnd(40)}`; // titles repeat
        if (kind === "assignment") {
          await ctx.db.insert("assignments", {
            ...row, name: title, submissionTypes: rnd(4) === 0 ? ["none"] : ["online_upload"],
            unlockAt: maybe(START + 5 * DAY), lockAt: maybe(START - DAY),
            submission: maybe({ workflowState: "graded", score: 9, submittedAt: START, postedAt: maybe(START) }),
          });
        } else if (kind === "quiz") {
          await ctx.db.insert("quizzes", { ...row, title, quizType: "assignment", assignmentCanvasId: wrapped });
        } else {
          await ctx.db.insert("discussions", { ...row, title, assignmentCanvasId: wrapped, isAnnouncement: rnd(4) === 0, readState: "unread", unreadCount: 0 });
        }
        const plan = { userId, subtasks: [], plannedDay: maybe(`2026-11-${10 + rnd(20)}`), doneAt: rnd(2) === 0 ? time() : undefined };
        if (rnd(2) === 0) await ctx.db.insert("todos", { ...plan, source: "canvas", canvasKind: kind, canvasId: 1000 + i, courseCanvasId: maybe(row.courseCanvasId) });
        if (rnd(6) === 0) await ctx.db.insert("todos", { ...plan, source: "local", title, dueAt: maybe(time()), courseCanvasId: maybe(row.courseCanvasId) });
      }
    });
    for (const courseCanvasId of { none: [], some: [1, 3], all: [1, 2, 3] }[projected]!) {
      await t.mutation(internal.listMigration.backfillCourseProjections, { userId, courseCanvasId });
    }

    // Also the previous bucket's list: it is on screen while a new one loads.
    const lists = [
      await student.query(api.todos.list, { now: bucket }),
      await student.query(api.todos.list, { now: bucket - LIST_BUCKET_MS }),
    ];
    const ranges = [week, { from: low, to: high }, { from: low, to: low }, { from: high, to: high }];
    for (let i = 0; i < 20; i++) {
      const from = low + rnd(140 * 24 * 60) * MIN;
      ranges.push({ from, to: Math.min(high, from + rnd(45 * 24 * 60) * MIN) });
    }
    // Every week in the window, midnight to midnight, on two clocks with different DST rules.
    for (const zone of ["America/Chicago", "Australia/Lord_Howe"]) {
      for (let day = "2026-10-04"; day < "2027-02-21"; day = addDays(day, 7)) {
        ranges.push({ from: zonedToUtc(day, 0, zone), to: zonedToUtc(addDays(day, 7), 0, zone) });
      }
    }
    const byKey = (items: TodoItem[]) => [...items].sort((a, b) => (a.key < b.key ? -1 : 1));
    const order = (items: TodoItem[]) => items.map((i) => [i.dueAt, i.title]);
    const sizes = new Set<number>();
    for (const range of ranges) {
      expect(listCovers(range, bucket)).toBe(true);
      const asked = await student.query(api.todos.list, range);
      for (const list of lists) {
        const derived = todosInRange(list, range);
        expect(byKey(derived)).toEqual(byKey(asked));
        // Only tasks with the same due time and title may swap places.
        expect(order(derived)).toEqual(order(asked));
      }
      sizes.add(asked.length);
    }
    expect(sizes.size).toBeGreaterThan(12);
    expect(listCovers({ from: low - 1, to: high }, bucket)).toBe(false);
    expect(listCovers({ from: low, to: high + 1 }, bucket)).toBe(false);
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

  describe("one range", () => {
    let result: TodoItem[] | undefined;
    function Range({ range }: { range: { from: number; to: number } }) {
      result = useTodoRange(range);
      return null;
    }
    const page = (range: { from: number; to: number }) => <OwnerSession owner={userId}><Range range={range} /></OwnerSession>;
    const item = (key: string, rest: object) => ({ key, kind: "assignment", ...rest });
    const asked = () => server.calls.filter(([, a]) => "from" in (a as object)).map(([, a]) => a);
    const near = { from: START, to: START + 7 * DAY };
    const next = { from: START + 7 * DAY, to: START + 14 * DAY };
    const far = { from: START + 200 * DAY, to: START + 207 * DAY };
    const list = [
      item("a", { dueAt: START + DAY }),
      item("b", { dueAt: START + 8 * DAY }),
      item("planned", { todoId: "p" }),
      { key: "l", kind: "local" },
    ];
    const keys = () => result?.map((i) => i.key);
    beforeEach(() => {
      server.results = new Map<string, unknown>([["todos:list", list]]);
      render(page(near)).unmount(); // restarts the clock an earlier test left behind
      server.calls = [];
    });

    it("pages inside the window without a request, and shows live changes", () => {
      const view = render(page(near));
      expect(keys()).toEqual(["a", "planned", "l"]);
      view.rerender(page(next));
      expect(keys()).toEqual(["b", "planned", "l"]);
      const before = result;
      advance(6 * 3_600_000);
      expect(result).toBe(before); // one array while the clock runs
      server.results.set("todos:list", [...list, item("c", { dueAt: START + 9 * DAY })]);
      view.rerender(page(next));
      expect(keys()).toEqual(["b", "planned", "l", "c"]);
      expect(asked()).toEqual([]);
    });

    it("asks outside the window, showing what the list has meanwhile", () => {
      const own = `todos:list${JSON.stringify(far)}`;
      server.results.set(own, undefined);
      const view = render(page(far));
      expect(keys()).toEqual(["planned", "l"]);
      server.results.set(own, [item("far", { dueAt: far.from })]);
      view.rerender(page({ ...far }));
      expect(keys()).toEqual(["far"]);
      expect(asked().at(-1)).toEqual(far);
    });

    it("asks for the first range too when the list is not there yet, and only for that one", () => {
      server.results = new Map([[`todos:list${JSON.stringify(near)}`, [list[0]]]]);
      const view = render(page(near));
      expect(keys()).toEqual(["a"]);
      view.rerender(page(next));
      expect(result).toBeUndefined();
      server.results.set("todos:list", list);
      view.rerender(page(next));
      expect(keys()).toEqual(["b", "planned", "l"]);
      expect(asked().every((a) => JSON.stringify(a) === JSON.stringify(near))).toBe(true);
    });

    it("prefetches the events of exactly the previous and next page, once this page has its own", () => {
      // Weeks around the DST change, and months of five and six rows.
      const weeks = ["2026-10-25", "2026-11-01", "2026-11-08"].map(calendarWeekDays);
      const months = ["2026-07-15", "2026-08-15", "2026-09-15"].map(monthDays);
      const requested = () => server.calls.filter(([name]) => name === "calendar:range").at(-1)![1];
      function Page({ pages: [prev, days, next] }: { pages: string[][] }) {
        const near = useMemo(() => [prev, next], [prev, next]);
        useCalendarData({ days, near });
        return null;
      }
      const show = (pages: string[][]) => {
        server.warmed = [];
        render(<OwnerSession owner={userId}><Page pages={pages} /></OwnerSession>);
        return requested();
      };
      for (const pages of [weeks, months]) {
        server.results.delete("calendar:range");
        const own = pages.map((days) => show([days, days, days]));
        show(pages);
        expect(server.warmed).toEqual([]);
        server.results.set("calendar:range", []);
        show(pages);
        expect(server.warmed).toEqual([own[0], own[2]]);
      }
      const event = { _id: "e", source: "canvas", title: "E", startAt: START };
      server.results.set("calendar:range", Array.from({ length: 101 }, () => event));
      show(weeks);
      expect(server.warmed).toEqual([]);
    });
  });
});
