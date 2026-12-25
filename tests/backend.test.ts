import { afterEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import type { FunctionReturnType } from "convex/server";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";
const course = {
  canvasId: 1,
  name: "Course",
  courseCode: "CS",
  enrollmentState: "active" as const,
};
const assignment = {
  canvasId: 10,
  name: "Homework",
  htmlUrl: "https://canvas.wisc.edu/a/10",
  submissionTypes: [],
};

async function setup() {
  const t = convexTest(schema, modules);
  await t.mutation(internal.syncStore.upsertCourses, { userId, courses: [course] });
  return { t, student: t.withIdentity({ subject: userId }) };
}

afterEach(() => vi.useRealTimers());

it("search excludes bodies and unposted grades, updates grades on delta, and prunes deleted entries", async () => {
  const { t, student } = await setup();
  await t.mutation(internal.syncStore.upsertAssignments, {
    userId,
    courseCanvasId: 1,
    logChanges: false,
    assignments: [{
      ...assignment,
      description: "private body".repeat(1000),
      submission: { workflowState: "graded", score: 80 },
    }],
  });
  const read = () => student.query(api.search.index, { paginationOpts: { cursor: null, numItems: 200 } });
  const initial = (await read()).page.find((row) => row.kind === "assignment");
  expect(initial?.score).toBeUndefined();
  expect(initial).not.toHaveProperty("description");

  await t.mutation(internal.syncStore.applySubmissionUpdates, {
    userId,
    updates: [{ assignmentCanvasId: 10, submission: { workflowState: "graded", score: 80, postedAt: Date.now() } }],
  });
  expect((await read()).page.find((row) => row.kind === "assignment")?.score).toBe(80);
  await t.mutation(internal.syncStore.applySubmissionUpdates, {
    userId,
    updates: [{ assignmentCanvasId: 10, submission: { workflowState: "graded", score: 80 } }],
  });
  expect((await read()).page.find((row) => row.kind === "assignment")?.score).toBeUndefined();

  await t.mutation(internal.syncStore.upsertAssignments, { userId, courseCanvasId: 1, assignments: [], logChanges: false, prune: true });
  expect((await read()).page.map((row) => row.kind)).toEqual(["course"]);
});

it("search scopes to the current dated term and isolates users", async () => {
  const { t, student } = await setup();
  const now = Date.now();
  const day = 86_400_000;
  await t.mutation(internal.syncStore.upsertCourses, {
    userId,
    courses: [
      { ...course, canvasId: 1, termId: 1, termStartAt: now - 180 * day, termEndAt: now - 60 * day },
      { ...course, canvasId: 2 },
      { ...course, canvasId: 3, termId: 3, termStartAt: now - day, termEndAt: now + 90 * day },
      { ...course, canvasId: 4, termId: 4, termStartAt: now + 120 * day, termEndAt: now + 210 * day },
    ],
  });
  await t.mutation(internal.syncStore.upsertCourses, { userId: "other", courses: [{ ...course, canvasId: 3 }] });
  for (const courseCanvasId of [1, 2, 3, 4]) {
    await t.mutation(internal.syncStore.upsertAssignments, {
      userId, courseCanvasId, logChanges: false, assignments: [{ ...assignment, canvasId: 10 + courseCanvasId }],
    });
  }
  const rows = [];
  let cursor: string | null = null;
  for (;;) {
    const result: FunctionReturnType<typeof api.search.index> = await student.query(api.search.index, {
      paginationOpts: { cursor, numItems: 1 },
    });
    rows.push(...result.page);
    if (result.isDone) break;
    cursor = result.continueCursor;
  }
  expect(rows.map((row) => [row.kind, row.courseCanvasId])).toEqual([
    ["course", 3],
    ["assignment", 3],
  ]);
  expect((await t.query(api.search.index, { paginationOpts: { cursor: null, numItems: 200 } })).page).toEqual([]);
});

it("scopes front pages to the signed-in user and clears content after access is denied", async () => {
  const { t, student } = await setup();
  await t.mutation(internal.storeContent.upsertPages, {
    userId, courseCanvasId: 1, prune: false,
    rows: [{
      canvasId: 901, url: "home", title: "Home", body: "Original course content",
      isFrontPage: true, published: true, htmlUrl: "https://canvas.wisc.edu/courses/1/pages/home",
    }],
  });
  expect((await student.query(api.pages.front, { courseCanvasId: 1 }))?.body).toBe("Original course content");
  expect(await t.withIdentity({ subject: "other" }).query(api.pages.front, { courseCanvasId: 1 })).toBeNull();
  expect(await t.query(api.pages.front, { courseCanvasId: 1 })).toBeNull();
  await t.mutation(internal.storeContent.markPageUnavailable, { userId, courseCanvasId: 1, url: "home" });
  expect(await student.query(api.pages.get, { courseCanvasId: 1, url: "home" })).toMatchObject({ body: "", contentUnavailable: true });
});

it("serializes one sync lease per user and recovers expired leases without letting an old job release the new one", async () => {
  vi.useFakeTimers();
  const { t } = await setup();
  const first = await t.mutation(internal.syncStore.claimSync, { userId, full: false });
  expect(first).not.toBeNull();
  expect(await t.mutation(internal.syncStore.claimSync, { userId, full: true })).toBeNull();
  expect((await t.query(internal.syncStore.getSyncState, { userId }))?.syncFullRequested).toBe(true);

  vi.setSystemTime(Date.now() + 16 * 60_000);
  const current = await t.mutation(internal.syncStore.claimSync, { userId, full: true });
  expect(current).not.toBe(first);
  await t.mutation(internal.syncStore.releaseSync, { userId, lease: first! });
  expect((await t.query(internal.syncStore.getSyncState, { userId }))?.syncLeaseStartedAt).toBe(current);
});

it("releases the lease in the same write as an unchanged tripwire probe, and keeps it for a changed one", async () => {
  const { t } = await setup();
  const state = () => t.query(internal.syncStore.getSyncState, { userId });
  const probe = async (tripwireSnapshot: string) => {
    const lease = (await t.mutation(internal.syncStore.claimSync, { userId, full: false }))!;
    const result = await t.mutation(internal.syncStore.recordTripwire, { userId, lease, tripwireSnapshot });
    return { lease, result };
  };

  // Changed: the delta sync still needs the lease, so the caller releases it.
  const changed = await probe("[1]");
  expect(changed.result).toEqual({ changed: true, released: false });
  expect(await state()).toMatchObject({ status: "syncing", syncLeaseStartedAt: changed.lease, tripwireSnapshot: "[1]" });
  await t.mutation(internal.syncStore.releaseSync, { userId, lease: changed.lease });

  // Unchanged: bookkeeping and release happen together.
  const unchanged = await probe("[1]");
  expect(unchanged.result).toEqual({ changed: false, released: true });
  const after = await state();
  expect(after).toMatchObject({ status: "idle", tripwireSnapshot: "[1]" });
  expect(after?.syncLeaseStartedAt).toBeUndefined();

  // A probe whose lease was taken over must not release the new holder's lease.
  const current = (await t.mutation(internal.syncStore.claimSync, { userId, full: false }))!;
  const stale = await t.mutation(internal.syncStore.recordTripwire, { userId, lease: current - 1, tripwireSnapshot: "[1]" });
  expect(stale).toEqual({ changed: false, released: false });
  expect((await state())?.syncLeaseStartedAt).toBe(current);
});
