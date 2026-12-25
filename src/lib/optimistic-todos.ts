// What convex/todos.ts will answer, applied to the loaded lists at the click.
// This is the student's own checklist: `submission` is Canvas's and never touched.

import type { OptimisticLocalStore } from "convex/browser";
import type { FunctionArgs } from "convex/server";
import { api } from "../../convex/_generated/api";
import type { TodoItem, TodoRef } from "../../convex/todos";
import { DAY_MS } from "./dates";
import { calledAt, updateLoaded, useOptimisticMutation } from "./optimistic";

type Plan = Pick<TodoItem, "plannedDay" | "subtasks" | "doneAt" | "doneBySubmission">;
type Args<Name extends "setDone" | "setPlannedDay" | "setSubtaskDone" | "removeSubtask"> =
  FunctionArgs<(typeof api.todos)[Name]>;

// The default window of `buildList` in convex/todos.ts.
const PAST_MS = 30 * DAY_MS;
const FUTURE_MS = 120 * DAY_MS;

/** The server deletes a Canvas item's plan row once it holds nothing. */
function hasNoPlan(item: TodoItem): boolean {
  return (
    item.kind !== "local" &&
    item.plannedDay === undefined &&
    item.subtasks.length === 0 &&
    item.notes === undefined &&
    item.doneAt === undefined
  );
}

function patchItem(store: OptimisticLocalStore, ref: TodoRef, at: number, patch: (item: TodoItem) => Partial<Plan>) {
  const key = ref.kind === "local" ? `local:${ref.todoId}` : `${ref.kind}:${ref.canvasId}`;
  const apply = (item: TodoItem): TodoItem => {
    const next = { ...item, ...patch(item) };
    return hasNoPlan(next) ? { ...next, todoId: undefined } : next;
  };
  updateLoaded(store, api.todos.get, (item) => (item.key === key ? apply(item) : item));
  updateLoaded(store, api.todos.list, (items, args) => {
    const index = items.findIndex((item) => item.key === key);
    if (index === -1) return items;
    const item = apply(items[index]);
    const now = args.now ?? at;
    const inWindow =
      item.dueAt !== undefined &&
      item.dueAt >= (args.from ?? now - PAST_MS) &&
      item.dueAt <= (args.to ?? now + FUTURE_MS);
    // Outside the window only a plan keeps an item listed.
    const next = items.slice();
    if (hasNoPlan(item) && !inWindow) next.splice(index, 1);
    else next[index] = item;
    return next;
  });
}

export function applySetDone(store: OptimisticLocalStore, args: Args<"setDone">) {
  const at = calledAt(args);
  patchItem(store, args.ref, at, () => ({ doneAt: args.done ? at : undefined, doneBySubmission: undefined }));
}

export function applySetPlannedDay(store: OptimisticLocalStore, args: Args<"setPlannedDay">) {
  patchItem(store, args.ref, calledAt(args), () => ({ plannedDay: args.plannedDay ?? undefined }));
}

export function applySetSubtaskDone(store: OptimisticLocalStore, args: Args<"setSubtaskDone">) {
  patchItem(store, args.ref, calledAt(args), (item) => ({
    subtasks: item.subtasks.map((s) => (s.id === args.subtaskId ? { ...s, done: args.done } : s)),
  }));
}

export function applyRemoveSubtask(store: OptimisticLocalStore, args: Args<"removeSubtask">) {
  patchItem(store, args.ref, calledAt(args), (item) => ({
    subtasks: item.subtasks.filter((s) => s.id !== args.subtaskId),
  }));
}

export const useSetDone = () => useOptimisticMutation(api.todos.setDone, applySetDone);
export const useSetPlannedDay = () => useOptimisticMutation(api.todos.setPlannedDay, applySetPlannedDay);
export const useSetSubtaskDone = () => useOptimisticMutation(api.todos.setSubtaskDone, applySetSubtaskDone);
export const useRemoveSubtask = () => useOptimisticMutation(api.todos.removeSubtask, applyRemoveSubtask);
