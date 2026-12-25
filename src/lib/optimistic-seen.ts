// What convex/seenState.ts and inbox.ts will answer, applied to the loaded feed
// and seen rows at the click. Every badge counts the feed, so all move together.

import type { OptimisticLocalStore } from "convex/browser";
import type { FunctionArgs } from "convex/server";
import { api } from "../../convex/_generated/api";
import type { FeedItem } from "../../convex/inbox";
import { DAY_MS } from "./dates";
import { feedSeenKind } from "./feed";
import { calledAt, updateLoaded, useOptimisticMutation } from "./optimistic";

type Entry = FunctionArgs<typeof api.seenState.markSeen>;

const keyOf = (entry: Pick<Entry, "kind" | "canvasId">) => `${entry.kind}:${entry.canvasId}`;

function setFeedSeen(store: OptimisticLocalStore, seenAfter: (item: FeedItem) => boolean) {
  updateLoaded(store, api.inbox.feed, (items) => {
    const next = items.map((item) => {
      const seen = seenAfter(item);
      return seen === item.seen ? item : { ...item, seen };
    });
    return next.some((item, i) => item !== items[i]) ? next : items;
  });
}

function markEntries(store: OptimisticLocalStore, entries: Entry[], at: number) {
  // As on the server, the last entry for an id wins.
  const byKey = new Map(entries.map((entry) => [keyOf(entry), entry]));
  setFeedSeen(store, (item) => {
    const entry = byKey.get(keyOf({ kind: feedSeenKind(item.type), canvasId: item.canvasId }));
    if (entry === undefined) return item.seen;
    // A regrade is new again; one mark covers every change up to its time.
    if (item.type === "grade") return entry.seenVersion === item.seenVersion;
    if (item.type === "change") return item.seen || Number(entry.seenVersion ?? 0) >= item.at;
    return true;
  });
  updateLoaded(store, api.seenState.list, (rows, { kind }) => {
    const left = new Map([...byKey.values()].filter((e) => e.kind === kind).map((e) => [e.canvasId, e]));
    if (left.size === 0) return rows;
    const next = rows.map((row) => {
      const entry = left.get(row.canvasId);
      if (entry === undefined) return row;
      left.delete(row.canvasId);
      const seenVersion =
        kind === "assignmentChange"
          ? String(Math.max(Number(row.seenVersion ?? 0), Number(entry.seenVersion ?? 0)))
          : (entry.seenVersion ?? row.seenVersion);
      return { ...row, seenAt: at, seenVersion };
    });
    for (const { canvasId, seenVersion } of left.values()) next.push({ canvasId, seenAt: at, seenVersion });
    return next;
  });
}

export function applyMarkSeen(store: OptimisticLocalStore, args: Entry) {
  markEntries(store, [args], calledAt(args));
}

export function applyMarkManySeen(store: OptimisticLocalStore, args: FunctionArgs<typeof api.seenState.markManySeen>) {
  markEntries(store, args.items, calledAt(args));
}

export function applyMarkUnseen(store: OptimisticLocalStore, args: FunctionArgs<typeof api.seenState.markUnseen>) {
  setFeedSeen(store, (item) => (feedSeenKind(item.type) === args.kind && item.canvasId === args.canvasId ? false : item.seen));
  // Grades were once marked by a version on the assignment's own row. Unreading
  // the grade clears it there; unreading the assignment moves it to the grade.
  const legacy =
    args.kind === "assignment"
      ? store.getQuery(api.seenState.list, { kind: "assignment" })?.find((row) => row.canvasId === args.canvasId)
      : undefined;
  updateLoaded(store, api.seenState.list, (rows, { kind }) => {
    const row = rows.find((r) => r.canvasId === args.canvasId);
    if (kind === args.kind) return row === undefined ? rows : rows.filter((r) => r !== row);
    if (args.kind === "grade" && kind === "assignment" && row?.seenVersion !== undefined) {
      return rows.map((r) => (r === row ? { ...r, seenVersion: undefined } : r));
    }
    if (kind === "grade" && row === undefined && legacy?.seenVersion !== undefined) return [...rows, legacy];
    return rows;
  });
}

// The server marks what is in the feed's window when it runs; a loaded feed's
// `now` is a little older, so its last items can already be outside.
const windowMs = (item: FeedItem) => (item.type === "assignment" ? 7 : 30) * DAY_MS;

export function applyMarkAllSeen(store: OptimisticLocalStore, args: FunctionArgs<typeof api.inbox.markAllSeen>) {
  const at = calledAt(args);
  const entries = new Map<string, Entry>();
  for (const item of store.getAllQueries(api.inbox.feed).flatMap(({ value }) => value ?? [])) {
    if (item.seen || item.at < at - windowMs(item)) continue;
    const entry = { kind: feedSeenKind(item.type), canvasId: item.canvasId, seenVersion: item.seenVersion };
    const previous = entries.get(keyOf(entry));
    if (Number(entry.seenVersion ?? 0) >= Number(previous?.seenVersion ?? 0)) entries.set(keyOf(entry), entry);
  }
  markEntries(store, [...entries.values()], at);
}

export const useMarkSeen = () => useOptimisticMutation(api.seenState.markSeen, applyMarkSeen);
export const useMarkManySeen = () => useOptimisticMutation(api.seenState.markManySeen, applyMarkManySeen);
export const useMarkUnseen = () => useOptimisticMutation(api.seenState.markUnseen, applyMarkUnseen);
export const useMarkAllSeen = () => useOptimisticMutation(api.inbox.markAllSeen, applyMarkAllSeen);
