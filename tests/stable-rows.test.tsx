// @vitest-environment jsdom
// Long lists must not re-render every row when one row changes, when the
// minute clock ticks, or when Convex re-delivers the same result.
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { api } from "../convex/_generated/api";
import type { FeedItem } from "../convex/inbox";
import type { TodoItem } from "../convex/todos";
import { AgendaItem } from "../src/components/agenda/agenda-item";
import { InboxRow } from "../src/components/inbox/row";
import { useStableQuery } from "../src/lib/convex-query";
import { shareStructure } from "../src/lib/structural-share";

const convex = vi.hoisted(() => ({ result: undefined as unknown, rowRenders: 0 }));
vi.mock("convex/react", () => ({
  // The list under test gets `convex.result`; the course list stays loading.
  useQuery: (_query: unknown, args?: unknown) =>
    args === "skip" || Object.keys(args as object).length === 0 ? undefined : convex.result,
  // Each agenda row asks for its mutation once per render.
  useMutation: () => {
    convex.rowRenders += 1;
    return () => Promise.resolve(null);
  },
  useConvex: () => null,
  usePaginatedQuery: () => null,
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}));
const feedTitle = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/lib/feed", async (original) => {
  const feed = await original<typeof import("../src/lib/feed")>();
  // Each inbox row asks for its title once per render.
  return { ...feed, feedTitle: (item: FeedItem) => (feedTitle.calls += 1, feed.feedTitle(item)) };
});

afterEach(cleanup);

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 9, 14, 18, 0);
/** A fresh object graph with the same content: what every Convex result is. */
const redelivered = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function todo(i: number, dueAt: number): TodoItem {
  return {
    key: `assignment:${i}`, kind: "assignment", canvasId: i, courseCanvasId: 7, title: `Homework ${i}`,
    dueAt, submission: "unsubmitted", subtasks: [{ id: "a", title: "Read", done: false }],
  } as TodoItem;
}

function Tasks({ now }: { now: number }) {
  const todos = useStableQuery(api.todos.list, { now: 0 }) ?? [];
  return todos.map((item) => <AgendaItem key={item.key} item={item} todayKey="2026-10-14" now={now} />);
}

function Inbox({ now }: { now: number }) {
  const feed = useStableQuery(api.inbox.feed, { now: 0 }) ?? [];
  return feed.map((item) => <InboxRow key={item.key} item={item} now={now} selected={false} />);
}

it("re-renders only the task rows whose content or lateness text changed", () => {
  // Row 0 is 90 minutes late; the rest are due tomorrow.
  const todos = [todo(0, NOW - 1.5 * HOUR), ...Array.from({ length: 49 }, (_, i) => todo(i + 1, NOW + 24 * HOUR))];
  const renders = (act: () => void) => {
    convex.rowRenders = 0;
    act();
    return convex.rowRenders;
  };
  let view!: ReturnType<typeof render>;
  convex.result = redelivered(todos);
  expect(renders(() => (view = render(<Tasks now={NOW} />)))).toBe(50);
  expect(screen.getAllByText("1 hour late")).toHaveLength(1);

  // Reconnect: the same result arrives again as new objects.
  convex.result = redelivered(todos);
  expect(renders(() => view.rerender(<Tasks now={NOW} />))).toBe(0);

  // The minute clock ticks and no label changes.
  expect(renders(() => view.rerender(<Tasks now={NOW + 60_000} />))).toBe(0);

  // Half an hour on, row 0 reads "2 hours late": that row, and only that row.
  expect(renders(() => view.rerender(<Tasks now={NOW + 0.5 * HOUR} />))).toBe(1);
  expect(screen.getAllByText("2 hours late")).toHaveLength(1);

  // One task changes on the server, and a new one lands at the top.
  const next = redelivered(todos);
  next[10].title = "Homework 10 (revised)";
  next.unshift(todo(99, NOW + 48 * HOUR));
  convex.result = next;
  expect(renders(() => view.rerender(<Tasks now={NOW + 0.5 * HOUR} />))).toBe(2);
  expect(screen.getByText("Homework 10 (revised)")).toBeTruthy();
});

it("re-renders only the inbox rows whose content or age text changed", () => {
  // Row 0 is 5 minutes old (its "5m" turns over every minute); the rest are hours old.
  const feed = Array.from({ length: 50 }, (_, i): FeedItem => ({
    key: `announcement:${i}`, type: "announcement", canvasId: i, courseCanvasId: 7, title: `Notice ${i}`,
    at: i === 0 ? NOW - 5 * 60_000 : NOW - (i + 1) * HOUR - 60_000, seen: false, htmlUrl: "https://canvas.test",
  } as FeedItem));
  const renders = (act: () => void) => {
    feedTitle.calls = 0;
    act();
    return feedTitle.calls;
  };
  let view!: ReturnType<typeof render>;
  convex.result = redelivered(feed);
  expect(renders(() => (view = render(<Inbox now={NOW} />)))).toBe(50);

  convex.result = redelivered(feed);
  expect(renders(() => view.rerender(<Inbox now={NOW} />))).toBe(0);

  expect(renders(() => view.rerender(<Inbox now={NOW + 60_000} />))).toBe(1);
  expect(screen.getByText("6m")).toBeTruthy();

  const next = redelivered(feed);
  next[20].seen = true;
  convex.result = next;
  expect(renders(() => view.rerender(<Inbox now={NOW + 60_000} />))).toBe(1);
});

it("shares structure only where values are deep-equal", () => {
  const bytes = (...values: number[]) => new Uint8Array(values).buffer;
  const prev = {
    rows: [{ _id: "a", tags: ["x"], big: 1n, blob: bytes(1, 2) }, { _id: "b", tags: [], big: 2n, blob: bytes(3) }],
    cursor: null,
  };
  const equal = { rows: [{ _id: "a", tags: ["x"], big: 1n, blob: bytes(1, 2) }, { _id: "b", tags: [], big: 2n, blob: bytes(3) }], cursor: null };
  expect(shareStructure(prev, equal)).toBe(prev);

  // Row b changed and a new row pushed both down one place.
  const next = {
    rows: [{ _id: "c", tags: [], big: 3n, blob: bytes() }, { _id: "a", tags: ["x"], big: 1n, blob: bytes(1, 2) }, { _id: "b", tags: [], big: 2n, blob: bytes(4) }],
    cursor: null,
  };
  const frozen = JSON.stringify(next, (_key, value: unknown) => (typeof value === "bigint" ? `${value}n` : value));
  const shared = shareStructure(prev, next);
  expect(shared).toEqual(next);
  expect(shared.rows[1]).toBe(prev.rows[0]);
  expect(shared.rows[2]).not.toBe(prev.rows[1]);
  expect(shared.rows[2].blob).toBe(next.rows[2].blob);
  // Inputs are never written to.
  expect(JSON.stringify(next, (_key, value: unknown) => (typeof value === "bigint" ? `${value}n` : value))).toBe(frozen);

  // Differing shapes and prototypes are never merged.
  class Point { x = 1; }
  const point = new Point();
  expect(shareStructure({ x: 1 }, point)).toBe(point);
  expect(shareStructure([1], { 0: 1 })).toEqual({ 0: 1 });
  expect(shareStructure({ a: 1, b: undefined }, { a: 1, c: undefined })).toEqual({ a: 1, c: undefined });
  expect(Object.keys(shareStructure({ a: 1, b: undefined }, { a: 1, c: undefined }))).toEqual(["a", "c"]);
  expect(shareStructure({ a: 1 }, { a: 1, b: 2 })).toEqual({ a: 1, b: 2 });
  expect(shareStructure(1n, 1n)).toBe(1n);
  expect(shareStructure(prev, null)).toBe(null);
});
