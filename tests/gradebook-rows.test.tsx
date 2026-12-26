// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useSyncExternalStore, type ReactNode } from "react";
import { getFunctionName, type FunctionReference } from "convex/server";
import type { Gradebook, GradeRow } from "../convex/lib/grades";
import { CourseGradebook } from "../src/components/grades/gradebook";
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
vi.mock("@clerk/clerk-react", () => ({ useAuth: () => ({ userId: "u1" }) }));
vi.mock("convex/react", () => ({ useMutation: () => store.markSeen }));
vi.mock("@/lib/convex-query", () => ({
  useQuery: (query: FunctionReference<"query">) =>
    useSyncExternalStore(subscribe, () => store.results[getFunctionName(query)]),
}));
// Every row draws exactly one link, holding its name.
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, onClick }: { children: ReactNode; onClick?: () => void }) => {
    if (typeof children === "string") store.rendered.push(children);
    return <button onClick={onClick}>{children}</button>;
  },
}));

const DUE = Date.UTC(2026, 8, 11, 3, 30); // Sep 10 in Chicago, Sep 11 in UTC
function assignment(canvasId: number, score?: number): GradeRow {
  return {
    canvasId, name: `HW ${canvasId}`, pointsPossible: 10, dueAt: DUE, score,
    postedAt: score === undefined ? undefined : DUE + canvasId,
  };
}
function makeBook(): Gradebook {
  return {
    course: { currentScore: 80 },
    groups: [
      { canvasId: 100, name: "Homework", position: 1, dropLowest: 1, assignments: [assignment(1, 5), assignment(2, 7), assignment(3, 9)] },
      { canvasId: 200, name: "Labs", position: 2, assignments: Array.from({ length: 20 }, (_, i) => assignment(10 + i, i % 2 ? 8 : undefined)) },
    ],
  };
}
/** Runs a change and returns the names of the rows it rendered again. */
function rowsRenderedBy(change: () => void): string[] {
  store.rendered = [];
  act(change);
  return [...store.rendered].sort();
}
function deliver(name: string, result: unknown) {
  store.results = { ...store.results, [name]: result };
  for (const listener of store.listeners) listener();
}
const field = (id: number) => screen.getByLabelText<HTMLInputElement>(`What-if score for HW ${id}`);
const type = (id: number, value: string) => rowsRenderedBy(() => { fireEvent.change(field(id), { target: { value } }); });
const text = (name: string) => within(screen.getByRole("table")).getByText(name).closest('[role="row"]')!.textContent;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 8, 20, 12) });
  localStorage.clear();
  setDisplayTimeZone("America/Chicago");
  store.markSeen.mockClear();
  store.results = { "grades:course": makeBook(), "seenState:list": [], "courses:list": [], "credentials:status": null };
  render(<CourseGradebook courseCanvasId={7} embedded />);
});
afterEach(() => {
  cleanup();
  setDisplayTimeZone(undefined);
  vi.useRealTimers();
});
const enterWhatIf = () => rowsRenderedBy(() => { fireEvent.keyDown(window, { key: "w" }); });

it("renders only the edited row for a what-if score, and keeps earlier edits", () => {
  expect(enterWhatIf()).toHaveLength(23);
  expect(type(10, "9")).toEqual(["HW 10"]);
  expect(text("HW 10")).toContain("90.0%");
  expect(type(10, "9.")).toEqual([]); // still 9, and the field keeps the dot
  expect(field(10).value).toBe("9.");
  expect(type(11, "4")).toEqual(["HW 11"]);
  expect(text("HW 11")).toContain("was 8");
  expect(text("Labs")).toContain("85 / 110"); // 9 + 4 + nine 8s
  act(() => { vi.advanceTimersByTime(300); });
  expect(JSON.parse(localStorage.getItem("whatif:u1:7")!)).toEqual({ 10: 9, 11: 4 });

  // Clearing the field goes back to Canvas's score.
  expect(type(11, "")).toEqual(["HW 11"]);
  expect(text("HW 11")).toContain("80.0%");
  expect(text("HW 11")).not.toContain("was");
});

it("moves the dropped label when an edit changes which score is lowest", () => {
  enterWhatIf();
  expect(text("HW 1")).toContain("dropped");
  expect(type(3, "2")).toEqual(["HW 1", "HW 3"]);
  expect(text("HW 1")).not.toContain("dropped");
  expect(text("HW 3")).toContain("dropped");
  expect(text("Homework")).toContain("12 / 20");
});

it("reset empties every field and brings Canvas's scores back", () => {
  enterWhatIf();
  type(3, "2");
  type(10, "oops");
  type(12, "6");
  act(() => { fireEvent.click(screen.getAllByText("Reset")[0]); });
  expect([3, 10, 12].map((id) => field(id).value)).toEqual(["", "", ""]);
  expect(text("HW 1")).toContain("dropped");
  expect(text("Homework")).toContain("16 / 20");
  type(10, "9");
  act(() => { vi.advanceTimersByTime(300); });
  expect(JSON.parse(localStorage.getItem("whatif:u1:7")!)).toEqual({ 10: 9 });
});

it("renders no row for a clock tick, a seen mark or an identical result, in either mode", () => {
  const quiet = () => {
    expect(rowsRenderedBy(() => { vi.advanceTimersByTime(60_000); })).toEqual([]);
    expect(rowsRenderedBy(() => deliver("seenState:list", [{ canvasId: 1, seenAt: 1 }]))).toEqual([]);
    expect(rowsRenderedBy(() => deliver("grades:course", makeBook()))).toEqual([]);
  };
  quiet();
  enterWhatIf();
  type(10, "9");
  quiet();
});

it("updates a row when Canvas posts its grade, and every row when the time zone changes", () => {
  expect(text("HW 10")).toContain("—");
  fireEvent.click(screen.getByRole("button", { name: "HW 10" }));
  expect(store.markSeen).not.toHaveBeenCalled(); // nothing posted to have seen

  const book = makeBook();
  Object.assign(book.groups[1].assignments[0], { score: 10, postedAt: DUE });
  expect(rowsRenderedBy(() => deliver("grades:course", book))).toEqual(["HW 10"]);
  expect(text("HW 10")).toContain("10 / 10");
  fireEvent.click(screen.getByRole("button", { name: "HW 10" }));
  expect(store.markSeen).toHaveBeenCalledWith({ kind: "grade", canvasId: 10, seenVersion: String(DUE) });

  expect(text("HW 1")).toContain("Thu Sep 10");
  expect(rowsRenderedBy(() => setDisplayTimeZone("UTC"))).toHaveLength(23);
  expect(text("HW 1")).toContain("Fri Sep 11");
});
