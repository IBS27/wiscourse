// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { ConvexProvider } from "convex/react";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import schema from "../convex/schema";
import type { TodoItem } from "../convex/todos";
import { ConvexQueryCacheProvider, useQuery } from "../src/lib/convex-query";
import {
  applyRemoveSubtask, applySetDone, applySetPlannedDay, applySetSubtaskDone, useSetDone,
} from "../src/lib/optimistic-todos";
import { QuerySnapshotStore, snapshotKeyFor } from "../src/lib/query-snapshots";
import { createBackend } from "./helpers/backend-socket";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 9, 14, 15);
const userId = "student";
const list = { now: NOW };
const assignment = (canvasId: number) => ({ kind: "assignment" as const, canvasId });

async function setup() {
  const t = convexTest(schema, modules);
  let task!: Id<"todos">;
  await t.run(async (ctx) => {
    await ctx.db.insert("courses", { userId, canvasId: 1, name: "A", courseCode: "A", enrollmentState: "active", syncedAt: NOW });
    const plan = { userId, source: "canvas" as const, canvasKind: "assignment" as const, courseCanvasId: 1 };
    for (const [canvasId, dueAt] of [[1, NOW + DAY], [2, NOW + 2 * DAY], [3, NOW + 200 * DAY], [4, undefined]] as const) {
      await ctx.db.insert("assignments", {
        userId, canvasId, courseCanvasId: 1, name: `HW ${canvasId}`, dueAt, htmlUrl: "", syncedAt: NOW, submissionTypes: ["online_upload"],
      });
    }
    await ctx.db.insert("todos", { ...plan, canvasId: 2, subtasks: [], doneAt: NOW - DAY, doneBySubmission: true });
    // Listed only because they carry a plan: due past the window, and undated.
    await ctx.db.insert("todos", { ...plan, canvasId: 3, subtasks: [], plannedDay: "2026-10-15" });
    await ctx.db.insert("todos", { ...plan, canvasId: 4, subtasks: [{ id: "a", title: "A", done: false }] });
    task = await ctx.db.insert("todos", {
      userId, source: "local", title: "Mine", subtasks: [{ id: "a", title: "A", done: false }, { id: "b", title: "B", done: false }],
    });
  });
  const student = t.withIdentity({ subject: userId });
  const backend = createBackend(student);
  const watch = backend.client.watchQuery(api.todos.list, list);
  watch.onUpdate(() => {});
  const items = () => watch.localQueryResult()!;
  const item = (canvasId: number) => items().find((i) => i.canvasId === canvasId)!;
  const setDone = (canvasId: number, done: boolean) =>
    backend.client.mutation(api.todos.setDone, { ref: assignment(canvasId), done }, { optimisticUpdate: applySetDone });
  await backend.sync();
  return { t, student, task, ...backend, items, item, setDone };
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// A new plan row's id is the server's to make, and nothing on screen reads it.
const visible = (items: (TodoItem | null | undefined)[]) => items.map((i) => i && { ...i, todoId: i.kind === "local" ? i.todoId : null });

it("shows at the click what the server then answers, and re-creates only the changed item", async () => {
  const { client, sync, items, task } = await setup();
  const mine = { kind: "local" as const, todoId: task };
  const refs = [assignment(1), assignment(2), assignment(3), assignment(4), mine];
  const range = { from: NOW, to: NOW + 300 * DAY };
  const others = [client.watchQuery(api.todos.list, range), ...refs.map((ref) => client.watchQuery(api.todos.get, { ref }))];
  for (const w of others) w.onUpdate(() => {});
  await sync();
  const all = () => [items(), ...others.map((w) => w.localQueryResult())].flat() as TodoItem[];

  const steps: [string, () => Promise<unknown>][] = [
    ...refs.flatMap((ref): [string, () => Promise<unknown>][] =>
      [true, false].map((done) => [
        `${JSON.stringify(ref)} done ${done}`,
        () => client.mutation(api.todos.setDone, { ref, done }, { optimisticUpdate: applySetDone }),
      ])),
    ...refs.flatMap((ref): [string, () => Promise<unknown>][] =>
      ["2026-10-20", null].map((plannedDay) => [
        `${JSON.stringify(ref)} planned ${plannedDay}`,
        () => client.mutation(api.todos.setPlannedDay, { ref, plannedDay }, { optimisticUpdate: applySetPlannedDay }),
      ])),
    ["subtask done", () => client.mutation(api.todos.setSubtaskDone, { ref: mine, subtaskId: "b", done: true }, { optimisticUpdate: applySetSubtaskDone })],
    ["subtask removed", () => client.mutation(api.todos.removeSubtask, { ref: mine, subtaskId: "a" }, { optimisticUpdate: applyRemoveSubtask })],
    // The last thing keeping an undated item listed.
    ["last subtask removed", () => client.mutation(api.todos.removeSubtask, { ref: assignment(4), subtaskId: "a" }, { optimisticUpdate: applyRemoveSubtask })],
  ];
  for (const [name, run] of steps) {
    const before = items();
    const reply = run();
    const shown = visible(all());
    const kept = before.filter((i) => items().includes(i)).length;
    await sync();
    await reply;
    expect(shown, name).toEqual(visible(all()));
    expect(kept, name).toBeGreaterThanOrEqual(before.length - 1);
  }
  expect(items().map((i) => i.title)).toEqual(["HW 1", "HW 2", "Mine"]);
});

it("handles a click back, a live update and a lost connection before the reply", async () => {
  const { t, sync, sent, goOffline, items, item, setDone } = await setup();
  void setDone(1, true);
  expect(item(1).doneAt).toBe(NOW);
  void setDone(1, false);
  expect(item(1).doneAt).toBeUndefined();
  void setDone(1, true);
  void setDone(2, false);

  await t.run(async (ctx) => {
    const row = (await ctx.db.query("assignments").collect()).find((a) => a.canvasId === 1)!;
    await ctx.db.patch(row._id, { name: "Renamed" });
  });
  vi.setSystemTime(NOW + 3000);
  await sync({ writes: false });
  // The live change shows, under the click's own time and state.
  expect(item(1)).toMatchObject({ title: "Renamed", doneAt: NOW });
  expect(item(2).doneAt).toBeUndefined();

  goOffline();
  await vi.waitFor(() => expect(sent.length).toBe(8), 5000); // all four, resent in order
  expect([item(1).doneAt, item(2).doneAt]).toEqual([NOW, undefined]);
  vi.setSystemTime(NOW + 5000);
  await sync();
  expect(item(1)).toMatchObject({ title: "Renamed", doneAt: NOW + 5000 });
  expect(item(2).doneAt).toBeUndefined();
  expect(item(2).submission).toBe("unsubmitted");
  expect(items()).toHaveLength(5);
});

it("goes back to the server's list when the write fails", async () => {
  const { sync, failWrites, items, setDone } = await setup();
  const before = items();
  failWrites();
  const reply = setDone(1, true).catch((e: Error) => e.message);
  expect(items()).not.toBe(before);
  await sync();
  expect(await reply).toContain("refused");
  expect(items()).toBe(before);
});

it("keeps one setDone across renders and saves only confirmed results for the next visit", async () => {
  const { client, sync } = await setup();
  const saved = () => {
    window.dispatchEvent(new Event("pagehide"));
    const store = new QuerySnapshotStore(userId);
    const items = store.get<TodoItem[]>(snapshotKeyFor(api.todos.list, list)!);
    store.dispose();
    return items?.find((i) => i.canvasId === 1)?.doneAt;
  };
  const { result, rerender } = renderHook(() => ({ items: useQuery(api.todos.list, list), setDone: useSetDone() }), {
    wrapper: ({ children }) => (
      <ConvexProvider client={client}><ConvexQueryCacheProvider owner={userId}>{children}</ConvexQueryCacheProvider></ConvexProvider>
    ),
  });
  const { setDone } = result.current;
  rerender();
  expect(result.current.setDone).toBe(setDone);

  act(() => void setDone({ ref: assignment(1), done: true }));
  expect(result.current.items!.find((i) => i.canvasId === 1)!.doneAt).toBe(NOW);
  expect(saved()).toBeUndefined();
  await act(sync);
  expect(saved()).toBe(NOW);
});
