import { afterEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import { enableCompactLists } from "./list-migration";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";
const now = Date.UTC(2026, 8, 12, 17);
const course = { canvasId: 1, name: "Course", courseCode: "CS", enrollmentState: "active" as const };
const assignment = { canvasId: 10, name: "Homework", submissionTypes: ["online_upload"], htmlUrl: "/assignment" };

async function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const t = convexTest(schema, modules);
  await t.mutation(internal.syncStore.upsertCourses, { userId, courses: [course] });
  const upsert = (
    rows: Array<
      typeof assignment & {
        dueAt?: number;
        description?: string;
        canvasCreatedAt?: number;
        submission?: {
          workflowState: string;
          score?: number;
          postedAt?: number;
          submittedAt?: number;
          comments?: { authorName: string; comment: string; createdAt: number }[];
        };
      }
    >,
  ) => t.mutation(internal.syncStore.upsertAssignments, { userId, courseCanvasId: 1, assignments: rows, logChanges: true });
  return { t, student: t.withIdentity({ subject: userId }), upsert };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("skips writes on unchanged sync replay", async () => {
  const { t, upsert } = await setup();
  await upsert([{ ...assignment, dueAt: now }]);
  vi.setSystemTime(now + 60_000);
  const metrics = await t.mutation(async (ctx) => {
    await ctx.runMutation(internal.syncStore.upsertAssignments, {
      userId, courseCanvasId: 1, assignments: [{ ...assignment, dueAt: now }], logChanges: true,
    });
    return ctx.meta.getTransactionMetrics();
  });
  expect(metrics.documentsWritten.used).toBe(0);
});

it("preserves omitted comments, clears withdrawn grades, and skips repeated submission updates", async () => {
  const { t, upsert, student } = await setup();
  const comments = [{ authorName: "Teacher", comment: "Full feedback", createdAt: now }];
  await upsert([{ ...assignment, submission: { workflowState: "graded", score: 9, postedAt: now, comments } }]);
  await enableCompactLists(t);
  const update = { assignmentCanvasId: 10, submission: { workflowState: "submitted", submittedAt: now } };
  await t.mutation(internal.syncStore.applySubmissionUpdates, { userId, updates: [update] });
  const row = await t.run((ctx) => ctx.db.query("assignments").first());
  expect(row?.submission?.comments).toEqual(comments);
  expect(row?.submission?.score).toBeUndefined();
  expect(row?.submission?.postedAt).toBeUndefined();
  expect((await student.query(api.inbox.gradeDetail, { assignmentCanvasId: 10 }))?.comments).toEqual([]);

  const metrics = await t.mutation(async (ctx) => {
    await ctx.runMutation(internal.syncStore.applySubmissionUpdates, { userId, updates: [update] });
    return ctx.meta.getTransactionMetrics();
  });
  expect(metrics.documentsWritten.used).toBe(0);
});

it("keeps list reads small when descriptions, comments, and syllabi grow", async () => {
  const { t, student, upsert } = await setup();
  const submission = { workflowState: "graded", score: 8, postedAt: now };
  await upsert([{ ...assignment, dueAt: now, canvasCreatedAt: now, submission }]);
  await enableCompactLists(t);
  const read = () => student.query(async (ctx) => {
    await ctx.runQuery(api.inbox.feed, { now });
    await ctx.runQuery(api.todos.list, { now });
    await ctx.runQuery(api.courses.list, {});
    return ctx.meta.getTransactionMetrics();
  });
  const before = await read();
  await upsert([{
    ...assignment,
    dueAt: now,
    canvasCreatedAt: now,
    description: "x".repeat(400_000),
    submission: { ...submission, comments: [{ authorName: "Teacher", createdAt: now, comment: "c".repeat(200_000) }] },
  }]);
  await t.mutation(internal.syncStore.upsertCourses, { userId, courses: [{ ...course, syllabusBody: "y".repeat(400_000) }] });
  expect((await read()).bytesRead.used).toBe(before.bytesRead.used);
});
