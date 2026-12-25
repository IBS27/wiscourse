import { afterEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";
const now = Date.UTC(2026, 8, 12, 17);
const MINUTE = 60_000;
const DAY = 86_400_000;

function setup() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  const t = convexTest(schema, modules);
  const student = t.withIdentity({ subject: userId });
  // The one document `inbox.feed` reads for seen state, exactly as stored.
  const seenDoc = () => t.run((ctx) => ctx.db.query("inboxSeenState").unique());
  const markSeen = (args: { kind: "discussion" | "grade" | "assignmentChange"; canvasId: number; seenVersion?: string }) =>
    student.mutation(async (ctx) => {
      await ctx.runMutation(api.seenState.markSeen, args);
      return (await ctx.meta.getTransactionMetrics()).documentsWritten.used;
    });
  return { t, student, seenDoc, markSeen };
}

afterEach(() => {
  vi.useRealTimers();
});

it("re-opening an already-seen inbox item leaves the feed's seen document untouched", async () => {
  const { student, seenDoc, markSeen } = setup();
  const items = [
    { kind: "discussion", canvasId: 10 },
    { kind: "grade", canvasId: 30, seenVersion: "100" },
    { kind: "assignmentChange", canvasId: 20, seenVersion: "5" },
  ] as const;
  for (const item of items) expect(await markSeen(item)).toBe(2); // seen row + seen document
  const first = await seenDoc();

  // Re-open each a few minutes later, then again as a client retry would.
  for (const item of items) {
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    expect(await markSeen(item)).toBe(1); // only the row that feeds "recently opened"
    expect(await markSeen(item)).toBe(1);
  }
  await student.mutation(api.seenState.markManySeen, { items: [...items] });
  expect(await seenDoc()).toEqual(first);

  // The recency row still moves, so search recents keep their order.
  const recent = await student.query(api.seenState.recent, { limit: 1 });
  expect(recent[0].seenAt).toBe(Date.now());

  // Real changes still land: a regrade, and unseen → seen again.
  await markSeen({ ...items[1], seenVersion: "200" });
  expect((await seenDoc())?.grade).toEqual([{ id: 30, seenAt: Date.now(), seenVersion: "200" }]);
  await student.mutation(api.seenState.markUnseen, { kind: "discussion", canvasId: 10 });
  expect((await seenDoc())?.discussion).toEqual([]);
  await markSeen(items[0]);
  expect((await seenDoc())?.discussion).toEqual([{ id: 10, seenAt: Date.now() }]);
});

it("keeps an item that is re-opened regularly and drops one left alone past retention", async () => {
  const { seenDoc, markSeen } = setup();
  await markSeen({ kind: "discussion", canvasId: 1 });
  await markSeen({ kind: "discussion", canvasId: 2 });
  for (let halfDays = 1; halfDays <= 120; halfDays++) {
    vi.setSystemTime(now + halfDays * (DAY / 2));
    await markSeen({ kind: "discussion", canvasId: 1 });
  }
  // A brand-new entry moves the retention cutoff to "now".
  vi.setSystemTime(Date.now() + DAY - 1);
  await markSeen({ kind: "discussion", canvasId: 3 });
  const doc = await seenDoc();
  expect(doc?.discussion.map((entry) => entry.id)).toEqual([1, 3]);
  expect(Date.now() - doc!.discussion[0].seenAt).toBeLessThan(2 * DAY);
});
