// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useSyncExternalStore, type ReactNode } from "react";
import { getFunctionName, type FunctionReference } from "convex/server";
import type { TodoItem } from "../convex/todos";
import { ModuleAccordion } from "../src/components/course/module-accordion";
import { useModuleRowContext } from "../src/components/course/module-context";
import { ModuleTimeline } from "../src/components/course/module-timeline";
import type { FileDoc, ModuleItemDoc, ModuleWithItems } from "../src/components/course/module-utils";
import { useToday } from "../src/lib/hooks";
import { setDisplayTimeZone } from "../src/lib/time-zone";

const store = vi.hoisted(() => {
  const markSeen = Object.assign(vi.fn(async () => null), { withOptimisticUpdate: () => markSeen });
  return {
    results: {} as Record<string, unknown>,
    listeners: new Set<() => void>(),
    rendered: [] as string[],
    markSeen,
  };
});
const subscribe = (listener: () => void) => {
  store.listeners.add(listener);
  return () => store.listeners.delete(listener);
};
vi.mock("convex/react", () => ({ useMutation: () => store.markSeen }));
vi.mock("@/lib/convex-query", () => {
  const useQuery = (query: FunctionReference<"query">) =>
    useSyncExternalStore(subscribe, () => store.results[getFunctionName(query)]);
  return { useQuery, useStableQuery: useQuery };
});
// Every item below links inside the app, so each row draws exactly one Link.
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, onClick, id }: { children: ReactNode; onClick?: () => void; id: string }) => {
    store.rendered.push(id);
    return <button id={id} onClick={onClick}>{children}</button>;
  },
}));

const NOW = Date.UTC(2026, 8, 10, 17); // Thu noon in Chicago
const HOUR = 3_600_000;
const COURSE = 7;
function item(canvasId: number, type: ModuleItemDoc["type"], over: Partial<ModuleItemDoc> = {}): ModuleItemDoc {
  return {
    canvasId, moduleCanvasId: 1, position: canvasId, indent: 0, type, title: `Item ${canvasId}`,
    contentCanvasId: 100 + canvasId, pageUrl: type === "Page" ? `page-${canvasId}` : undefined, published: true, ...over,
  };
}
function makeModules(): ModuleWithItems[] {
  return [{
    canvasId: 1, courseCanvasId: COURSE, name: "Week 1", position: 1, prerequisiteModuleCanvasIds: [],
    requireSequentialProgress: false, published: true, itemCount: 4,
    items: [item(1, "Page"), item(2, "File"), item(3, "Assignment"), item(4, "Assignment")],
  }];
}
function todo(contentId: number, dueAt: number, over: Partial<TodoItem> = {}) {
  return { key: `assignment:${contentId}`, kind: "assignment", courseCanvasId: COURSE, dueAt, submission: "unsubmitted", ...over };
}
const makeTodos = (over: Partial<TodoItem> = {}) => [todo(103, NOW + 90_000), todo(104, NOW + 14 * HOUR, over)];
const makeTree = (size = 2_000_000) => ({ folders: [], files: [{ canvasId: 102, filename: "slides.pdf", size }] as FileDoc[] });

function Page({ view }: { view: "timeline" | "accordion" }) {
  const ctx = useModuleRowContext(String(COURSE));
  const todayKey = useToday();
  const modules = useSyncExternalStore(subscribe, () => store.results.modules) as ModuleWithItems[];
  return view === "timeline"
    ? <ModuleTimeline modules={modules} ctx={ctx} courseStartKey={undefined} todayKey={todayKey} />
    : <ModuleAccordion modules={modules} ctx={ctx} />;
}
/** Runs a change and returns the ids of the rows it rendered again. */
function rowsRenderedBy(change: () => void): string[] {
  store.rendered = [];
  act(change);
  return [...store.rendered].sort();
}
function deliver(results: Record<string, unknown>) {
  store.results = { ...store.results, ...results };
  for (const listener of store.listeners) listener();
}
const text = (id: number) => document.getElementById(`item-${id}`)!.textContent;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  setDisplayTimeZone("America/Chicago");
  store.markSeen.mockClear();
  store.results = { modules: makeModules(), "files:tree": makeTree(), "todos:list": makeTodos(), "seenState:list": [] };
});
afterEach(() => {
  cleanup();
  setDisplayTimeZone(undefined);
  vi.useRealTimers();
});

it.each(["timeline", "accordion"] as const)("%s: a seen mark or identical results move the count, not the rows", (view) => {
  render(<Page view={view} />);
  expect(screen.getByText("0 of 4 viewed")).toBeTruthy();
  expect(rowsRenderedBy(() => deliver({ "seenState:list": [{ canvasId: 1, seenAt: 1 }] }))).toEqual([]);
  expect(screen.getByText("1 of 4 viewed")).toBeTruthy();
  expect(rowsRenderedBy(() => deliver({
    modules: makeModules(), "files:tree": makeTree(), "todos:list": makeTodos(), "seenState:list": [{ canvasId: 1, seenAt: 1 }],
  }))).toEqual([]);

  // The click handler reads the current seen list, though the rows never re-rendered.
  fireEvent.click(document.getElementById("item-1")!);
  expect(store.markSeen).not.toHaveBeenCalled();
  fireEvent.click(document.getElementById("item-2")!);
  expect(store.markSeen).toHaveBeenCalledWith({ kind: "moduleItem", canvasId: 2, seenVersion: undefined });

  expect(rowsRenderedBy(() => deliver({ "seenState:list": [] }))).toEqual([]);
  expect(screen.getByText("0 of 4 viewed")).toBeTruthy();
});

it("a clock tick renders only the row whose due time just passed", () => {
  render(<Page view="timeline" />);
  expect(text(3)).toContain("Today");
  expect(rowsRenderedBy(() => { vi.advanceTimersByTime(60_000); })).toEqual([]);
  expect(rowsRenderedBy(() => { vi.advanceTimersByTime(60_000); })).toEqual(["item-3"]);
  expect(text(3)).toContain("Overdue");
});

it("a changed title, file, submission or target renders just that row", () => {
  render(<Page view="timeline" />);
  const [module] = makeModules();
  const edit = (id: number, over: Partial<ModuleItemDoc>) =>
    [{ ...module, items: module.items.map((i) => (i.canvasId === id ? { ...i, ...over } : i)) }];
  expect(rowsRenderedBy(() => deliver({ modules: edit(1, { title: "Renamed" }) }))).toEqual(["item-1"]);
  expect(text(1)).toContain("Renamed");
  expect(rowsRenderedBy(() => deliver({ modules: edit(1, { title: "Renamed", pageUrl: "moved" }) }))).toEqual(["item-1"]);
  const before = text(2);
  expect(rowsRenderedBy(() => deliver({ "files:tree": makeTree(9_000_000) }))).toEqual(["item-2"]);
  expect(text(2)).not.toBe(before);
  expect(rowsRenderedBy(() => deliver({ "todos:list": makeTodos({ submission: "submitted" }) }))).toEqual(["item-4"]);
  expect(text(4)).toContain("Submitted");
});

it("due words follow the time zone and the calendar day", () => {
  render(<Page view="timeline" />);
  expect(text(4)).toContain("Tomorrow"); // 2 AM Friday in Chicago, 9 PM Thursday in Honolulu
  expect(rowsRenderedBy(() => setDisplayTimeZone("Pacific/Honolulu"))).toEqual(["item-4"]);
  expect(text(4)).toContain("Today");
  act(() => setDisplayTimeZone("America/Chicago"));
  expect(text(4)).toContain("Tomorrow");
  act(() => { vi.advanceTimersByTime(13 * HOUR); });
  expect(text(4)).toContain("Today");
});
