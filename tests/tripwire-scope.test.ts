import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { internal } from "../convex/_generated/api";
import { encryptSecret } from "../convex/lib/crypto";
import { tripwireScope } from "../convex/lib/tripwireScope";
import { createMockCanvas, MOCK_INSTANCE, type MockCanvas } from "./helpers/mock-canvas";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";
const now = Date.UTC(2026, 9, 14, 17);
const courses = [1, 2, 3];
// Per course: submitted_since, graded_since, discussion_topics, modules.
const FULL_DELTA = 1 + courses.length * 4 + 1;

let canvas: MockCanvas;
const counts: Record<string, number> = {};
const summary = () => Object.entries(counts).map(([type, count]) => ({ type, count, unread_count: 0 }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.stubEnv("CANVAS_ENCRYPTION_KEY", btoa(String.fromCharCode(...new Uint8Array(32).fill(7))));
  canvas = createMockCanvas();
  vi.stubGlobal("fetch", canvas.fetch);
  for (const type of Object.keys(counts)) delete counts[type];
  Object.assign(counts, { Announcement: 4, Conversation: 2, DiscussionTopic: 3, Message: 9, Submission: 5 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function setup() {
  const t = convexTest(schema, modules);
  await t.mutation(internal.credentials.save, {
    userId, instance: MOCK_INSTANCE, canvasUserId: 1, canvasUserName: userId, accessTokenEncrypted: await encryptSecret("mock-token"),
  });
  await t.mutation(internal.syncStore.upsertCourses, {
    userId, courses: courses.map((canvasId) => ({ canvasId, name: `Course ${canvasId}`, courseCode: "CS", enrollmentState: "active" as const })),
  });
  const state = () => t.run((ctx) => ctx.db.query("syncState").withIndex("by_user", (q) => q.eq("userId", userId)).unique());
  /** One probe; returns the Canvas requests it made, by operation. */
  const probe = async (moved: string[] = []) => {
    vi.setSystemTime(Date.now() + 120_000);
    for (const type of moved) counts[type] = (counts[type] ?? 0) + 1;
    canvas.setActivitySummary(summary());
    canvas.log.length = 0;
    const error = await t.action(internal.sync.tripwireUser, { userId }).then(() => undefined, (e: Error) => e);
    return { requests: canvas.log.length, operations: [...new Set(canvas.log.map((r) => r.operation))], error, state: await state() };
  };
  return { t, probe, state };
}

it("runs only the slice the changed activity types call for", async () => {
  const { probe } = await setup();
  // No stored snapshot yet: everything.
  expect((await probe()).requests).toBe(FULL_DELTA);
  expect((await probe()).requests).toBe(1);

  // Canvas mail is not mirrored: the probe alone, and the snapshot advances.
  const mail = await probe(["Conversation"]);
  expect(mail.requests).toBe(1);
  expect(mail.state?.tripwireSnapshot).toBe(JSON.stringify(summary()));
  expect((await probe()).requests).toBe(1);

  const announced = await probe(["Announcement", "Conversation"]);
  expect(announced.operations).toEqual(["tripwire", "announcements"]);
  expect(announced.requests).toBe(2);

  // Anything else, alone or mixed in, is the whole delta.
  for (const moved of [["Submission"], ["DiscussionTopic"], ["Message"], ["Announcement", "Submission"], ["Collaboration"]]) {
    expect((await probe(moved)).requests, moved.join("+")).toBe(FULL_DELTA);
  }
  delete counts.Collaboration; // a type vanishing is as unknown as one appearing
  expect((await probe(["Conversation"])).requests).toBe(FULL_DELTA);
  expect((await probe()).requests).toBe(1);
});

it("keeps the per-course window open across an announcements-only probe", async () => {
  const { probe } = await setup();
  const first = await probe();
  const announced = await probe(["Announcement"]);
  expect(announced.state?.lastDeltaSyncAt).toBe(first.state?.lastDeltaSyncAt);
  const graded = await probe(["Submission"]);
  expect(graded.state?.lastDeltaSyncAt).toBeGreaterThan(first.state!.lastDeltaSyncAt!);
});

it("does not advance the snapshot past a slice that failed", async () => {
  const { probe } = await setup();
  await probe();
  const settled = JSON.stringify(summary());

  canvas.fail("announcements", "tooManyRequests");
  const throttled = await probe(["Announcement"]);
  expect(throttled.error).toBeDefined();
  expect(throttled.state?.tripwireSnapshot).toBe(settled);
  // The next probe sees the same change and retries the slice.
  const retried = await probe(["Conversation"]);
  expect(retried.operations).toEqual(["tripwire", "announcements"]);
  expect(retried.state?.tripwireSnapshot).toBe(JSON.stringify(summary()));

  const before = retried.state!;
  canvas.fail("modules", "ok");
  canvas.fail("modules", "rateLimit");
  const half = await probe(["Submission"]);
  expect(half.error).toBeDefined();
  expect(half.state?.tripwireSnapshot).toBe(before.tripwireSnapshot);
  expect(half.state?.lastDeltaSyncAt).toBe(before.lastDeltaSyncAt);
  const again = await probe();
  expect(again.requests).toBe(FULL_DELTA);
  expect(again.state?.tripwireSnapshot).toBe(JSON.stringify(summary()));
  expect((await probe()).requests).toBe(1);
});

it("runs the full delta for any change once the last one is six hours old", async () => {
  const { probe } = await setup();
  await probe();
  vi.setSystemTime(Date.now() + 7 * 3_600_000);
  expect((await probe()).requests).toBe(1); // nothing changed: still only the probe
  expect((await probe(["Conversation"])).requests).toBe(FULL_DELTA);
  expect((await probe(["Conversation"])).requests).toBe(1);
});

it("pauses between tries when the delta keeps failing, then recovers", async () => {
  const { probe } = await setup();
  await probe();
  canvas.fail("modules", "rateLimit", 3);
  for (let i = 0; i < 3; i++) expect((await probe(i === 0 ? ["Submission"] : [])).error).toBeDefined();
  const settled = (await probe()).state!;
  for (let i = 0; i < 5; i++) expect((await probe(["Submission"])).requests).toBe(1);
  expect((await probe()).state?.tripwireSnapshot).toBe(settled.tripwireSnapshot);
  vi.setSystemTime(Date.now() + 15 * 60_000);
  const recovered = await probe();
  expect(recovered.requests).toBe(FULL_DELTA);
  expect(recovered.state?.tripwireSnapshot).toBe(JSON.stringify(summary()));
  expect(recovered.state?.deltaFailures).toBeUndefined();
});

it("falls back to the full delta whenever the comparison is not certain", () => {
  const row = (type: string, count: number, more = {}) => ({ type, count, unread_count: 0, ...more });
  const base = [row("Announcement", 1), row("Conversation", 1), row("Message", 1, { notification_category: "Due Date" })];
  const from = (rows: unknown) => tripwireScope(JSON.stringify(base), JSON.stringify(rows));

  expect(from(base)).toBe("none");
  expect(from([base[1], base[0], base[2]])).toBe("none");
  expect(from([base[0], row("Conversation", 2), base[2]])).toBe("none");
  expect(from([base[0], base[2]])).toBe("none"); // the mail row aged out
  expect(from([row("Announcement", 2), row("Conversation", 2), base[2]])).toBe("announcements");

  expect(tripwireScope(undefined, JSON.stringify(base))).toBe("full");
  expect(tripwireScope("not json", JSON.stringify(base))).toBe("full");
  expect(tripwireScope(JSON.stringify({ rows: base }), JSON.stringify(base))).toBe("full");
  expect(tripwireScope(JSON.stringify(["Announcement"]), JSON.stringify(base))).toBe("full");
  expect(from([base[1], base[2]])).toBe("full"); // Announcement row gone
  expect(from([...base, row("Announcement", 1, { notification_category: "x" })])).toBe("announcements");
  expect(from([base[0], base[1], row("Message", 1, { notification_category: "Grading" })])).toBe("full");
  expect(from([base[0], base[1], base[2], row("Message", 1, { notification_category: "Grading" })])).toBe("full");
  expect(from([])).toBe("full");
});
