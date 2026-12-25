// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { ConvexProvider } from "convex/react";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../convex/_generated/api";
import type { FeedItem } from "../convex/inbox";
import schema from "../convex/schema";
import { ConvexQueryCacheProvider, useQuery } from "../src/lib/convex-query";
import { applyMarkAllSeen, applyMarkManySeen, applyMarkSeen, applyMarkUnseen, useMarkSeen } from "../src/lib/optimistic-seen";
import { QuerySnapshotStore, snapshotKeyFor } from "../src/lib/query-snapshots";
import { createBackend } from "./helpers/backend-socket";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 9, 14, 15);
const userId = "student";
const ago = (days: number) => NOW - days * DAY;
const KINDS = ["discussion", "assignment", "grade", "assignmentChange"] as const;

async function setup() {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    const base = { userId, courseCanvasId: 1, syncedAt: NOW, htmlUrl: "" };
    await ctx.db.insert("courses", { userId, canvasId: 1, name: "A", courseCode: "A", enrollmentState: "active", syncedAt: NOW });
    // 11 leaves the 30-day window a minute after the feed was asked for.
    for (const [canvasId, postedAt] of [[10, ago(1)], [11, ago(30) + 60_000]] as const) {
      await ctx.db.insert("discussions", { ...base, canvasId, title: `Post ${canvasId}`, isAnnouncement: true, postedAt, readState: "unread", unreadCount: 0 });
    }
    // 1 is new and graded; 2 is graded, read under the old scheme; 3 changed twice.
    for (const canvasId of [1, 2, 3]) {
      await ctx.db.insert("assignments", {
        ...base, canvasId, name: `HW ${canvasId}`, submissionTypes: ["online_upload"],
        canvasCreatedAt: canvasId === 3 ? ago(20) : ago(2),
        submission: canvasId === 3 ? undefined : { workflowState: "graded", score: 9, postedAt: ago(1) },
      });
    }
    await ctx.db.insert("seenState", { userId, kind: "assignment", canvasId: 2, seenAt: ago(1), seenVersion: String(ago(1)) });
    for (const days of [3, 2]) {
      await ctx.db.insert("assignmentChanges", { userId, courseCanvasId: 1, assignmentCanvasId: 3, field: "dueAt", changedAt: ago(days) });
    }
  });
  const student = t.withIdentity({ subject: userId });
  const backend = createBackend(student);
  const feedWatch = backend.client.watchQuery(api.inbox.feed, { now: NOW });
  const listWatches = KINDS.map((kind) => backend.client.watchQuery(api.seenState.list, { kind }));
  for (const w of [feedWatch, ...listWatches]) w.onUpdate(() => {});
  await backend.sync();
  const feed = () => feedWatch.localQueryResult()!;
  const all = () => ({ feed: feed(), rows: listWatches.map((w) => w.localQueryResult()) });
  const unread = () => feed().filter((i) => !i.seen).map((i) => i.key.replace(/^(change:\d+):.*/, "$1") + (i.type === "change" ? `@${(NOW - i.at) / DAY}` : ""));
  const { client } = backend;
  type Kind = (typeof KINDS)[number];
  const mark = (kind: Kind, canvasId: number, seenVersion?: string) =>
    client.mutation(api.seenState.markSeen, { kind, canvasId, seenVersion }, { optimisticUpdate: applyMarkSeen });
  const unmark = (kind: Kind, canvasId: number) =>
    client.mutation(api.seenState.markUnseen, { kind, canvasId }, { optimisticUpdate: applyMarkUnseen });
  const markAll = () => client.mutation(api.inbox.markAllSeen, {}, { optimisticUpdate: applyMarkAllSeen });
  return { t, ...backend, feed, all, unread, mark, unmark, markAll };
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

it("shows at the click what the server then answers, and re-creates only the changed items", async () => {
  const { client, sync, feed, all, unread, mark, unmark, markAll } = await setup();
  const grade = String(ago(1));
  const steps: [string, () => Promise<unknown>, string[]][] = [
    ["announcement", () => mark("discussion", 10), ["grade:1", "assignment:1", "change:3@2", "change:3@3", "announcement:11"]],
    ["older change only", () => mark("assignmentChange", 3, String(ago(3))), ["grade:1", "assignment:1", "change:3@2", "announcement:11"]],
    ["newer change", () => mark("assignmentChange", 3, String(ago(2))), ["grade:1", "assignment:1", "announcement:11"]],
    ["an older mark takes nothing back", () => mark("assignmentChange", 3, String(ago(3))), ["grade:1", "assignment:1", "announcement:11"]],
    ["new assignment, not its grade", () => mark("assignment", 1), ["grade:1", "announcement:11"]],
    ["a grade at another version", () => mark("grade", 1, "5"), ["grade:1", "announcement:11"]],
    ["grade", () => mark("grade", 1, grade), ["announcement:11"]],
    ["both changes unread together", () => unmark("assignmentChange", 3), ["change:3@2", "change:3@3", "announcement:11"]],
    ["legacy assignment unread, grade stays read", () => unmark("assignment", 2), ["assignment:2", "change:3@2", "change:3@3", "announcement:11"]],
    ["grade unread", () => unmark("grade", 2), ["grade:2", "assignment:2", "change:3@2", "change:3@3", "announcement:11"]],
    // The course page sends newest first and the last entry wins, so the newer change stays unread.
    ["several at once", () => client.mutation(
      api.seenState.markManySeen,
      { items: [{ kind: "grade", canvasId: 2, seenVersion: grade }, { kind: "assignment", canvasId: 2 }, { kind: "assignment", canvasId: 1 },
        { kind: "assignmentChange", canvasId: 3, seenVersion: String(ago(2)) }, { kind: "assignmentChange", canvasId: 3, seenVersion: String(ago(3)) }] },
      { optimisticUpdate: applyMarkManySeen },
    ), ["change:3@2", "announcement:11"]],
    ["all but the one past the window", () => { vi.setSystemTime(NOW + 2 * 60_000); return markAll(); }, ["announcement:11"]],
  ];
  for (const [name, run, expected] of steps) {
    const before = feed();
    const changing = new Set<string>();
    const reply = run();
    const shown = all();
    before.forEach((item, i) => { if (item.seen !== shown.feed[i].seen) changing.add(item.key); });
    expect(unread().sort(), name).toEqual(expected.sort());
    expect(shown.feed.filter((item, i) => item !== before[i]).map((i) => i.key), name).toEqual(
      before.filter((i) => changing.has(i.key)).map((i) => i.key));
    await sync();
    await reply;
    expect(shown, name).toEqual(all());
  }
});

it("clears a grade's old version from the assignment row", async () => {
  const { sync, all, unmark, unread } = await setup();
  void unmark("grade", 2);
  const shown = all();
  expect(unread()).toContain("grade:2");
  expect(unread()).not.toContain("assignment:2");
  await sync();
  expect(shown).toEqual(all());
});

it("handles read then unread, a regrade and a lost connection before the reply, and undoes a refused write", async () => {
  const { t, sync, sent, goOffline, failWrites, feed, unread, mark, unmark, markAll } = await setup();
  void mark("discussion", 10);
  expect(unread()).not.toContain("announcement:10");
  void unmark("discussion", 10);
  expect(unread()).toContain("announcement:10");
  void mark("grade", 1, String(ago(1)));
  expect(unread()).not.toContain("grade:1");

  await t.run(async (ctx) => {
    const row = (await ctx.db.query("assignments").collect()).find((a) => a.canvasId === 1)!;
    await ctx.db.patch(row._id, { submission: { workflowState: "graded", score: 10, postedAt: NOW } });
  });
  await sync({ writes: false });
  expect(unread()).toEqual(expect.arrayContaining(["announcement:10", "grade:1"]));

  goOffline();
  await vi.waitFor(() => expect(sent.length).toBe(6), 5000); // all three, resent in order
  const shown = feed();
  await sync();
  expect(feed()).toEqual(shown);

  failWrites();
  const before = feed();
  const reply = markAll().catch((e: Error) => e.message);
  expect(unread()).toEqual([]);
  await sync();
  expect(await reply).toContain("refused");
  expect(feed()).toBe(before);
});

it("keeps one markSeen across renders and saves only confirmed results for the next visit", async () => {
  const { client, sync } = await setup();
  const saved = () => {
    window.dispatchEvent(new Event("pagehide"));
    const store = new QuerySnapshotStore(userId);
    const items = store.get<FeedItem[]>(snapshotKeyFor(api.inbox.feed, { now: NOW })!);
    store.dispose();
    return items?.find((i) => i.canvasId === 10)?.seen;
  };
  const { result, rerender } = renderHook(() => ({ items: useQuery(api.inbox.feed, { now: NOW }), markSeen: useMarkSeen() }), {
    wrapper: ({ children }) => (
      <ConvexProvider client={client}><ConvexQueryCacheProvider owner={userId}>{children}</ConvexQueryCacheProvider></ConvexProvider>
    ),
  });
  const { markSeen } = result.current;
  rerender();
  // `useMarkSeenOnMount` runs an effect on it: a new one each render would never stop writing.
  expect(result.current.markSeen).toBe(markSeen);

  act(() => void markSeen({ kind: "discussion", canvasId: 10 }));
  expect(result.current.items!.find((i) => i.canvasId === 10)!.seen).toBe(true);
  expect(saved()).toBe(false);
  await act(() => sync());
  expect(saved()).toBe(true);
});
