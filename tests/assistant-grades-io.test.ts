import { expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { internal } from "../convex/_generated/api";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";
const now = Date.UTC(2026, 8, 12, 17);
const ASSIGNMENTS = 60;

it("assistant grades reads the grade projections, with the same output as the assignment scan", async () => {
  const t = convexTest(schema, modules);
  const course = (canvasId: number, extra: object = {}) => ({
    canvasId, name: `Course ${canvasId}`, courseCode: `CS ${canvasId}`, enrollmentState: "active" as const,
    currentScore: 91.5, currentGrade: "A-", applyAssignmentGroupWeights: true, ...extra,
  });
  // Course 2 hides its totals; course 1 has unposted, excused, submitted and missing work.
  await t.mutation(internal.syncStore.upsertCourses, { userId, courses: [course(1), course(2, { hideFinalGrades: true })] });
  for (const courseCanvasId of [1, 2]) {
    await t.mutation(internal.storeCourseMeta.upsertAssignmentGroups, {
      userId, courseCanvasId,
      groups: [{ canvasId: courseCanvasId * 10, name: "Homework", position: 1, groupWeight: 60, dropLowest: 1 }],
    });
    await t.mutation(internal.syncStore.upsertAssignments, {
      userId, courseCanvasId, logChanges: false,
      assignments: Array.from({ length: ASSIGNMENTS }, (_, i) => ({
        canvasId: courseCanvasId * 1000 + i, name: `HW ${i}`, htmlUrl: "/a", submissionTypes: ["online_upload"],
        pointsPossible: 10, dueAt: now + i * 3_600_000,
        // The last few belong to no known group and land in the catch-all one.
        assignmentGroupCanvasId: i < ASSIGNMENTS - 3 ? courseCanvasId * 10 : undefined,
        submission:
          i === 0 ? { workflowState: "graded", score: 3, grade: "3", submittedAt: now } // graded, not posted
          : i === 1 ? { workflowState: "graded", grade: "EX", excused: true, postedAt: now }
          : i === 2 ? { workflowState: "submitted", submittedAt: now }
          : i === 3 ? { workflowState: "unsubmitted", missing: true }
          : i % 2 === 0 ? { workflowState: "graded", score: 8, grade: "8", postedAt: now, submittedAt: now }
          : undefined,
      })),
    });
  }

  const call = (courseCanvasId?: number) =>
    t.query(async (ctx) => {
      const result = await ctx.runQuery(internal.assistantData.grades, { userId, courseCanvasId });
      return { result, read: (await ctx.meta.getTransactionMetrics()).documentsRead.used };
    });
  const [overview, one, hidden] = [await call(), await call(1), await call(2)];

  // Bounded by courses, not assignments: 2 course rows + 2 summaries (+ rollout flag),
  // and 1 gradebook + the course rows for a single course.
  expect(overview.read).toBeLessThanOrEqual(6);
  expect(one.read).toBeLessThanOrEqual(6);

  // Posted grades only, and no total for a course that hides it.
  const rows = (one.result.courses[0] as { assignments: Array<{ title: string; score?: unknown; status?: string; median?: unknown }> }).assignments;
  const row = (title: string) => rows.find((r) => r.title === title);
  expect(row("HW 0")).toMatchObject({ status: "submitted, not posted" });
  expect(row("HW 0")?.score).toBeUndefined();
  expect(row("HW 1")?.score).toBe("excused");
  expect(row("HW 3")?.status).toBe("missing");
  expect(overview.result.courses.map((c) => c.current)).toEqual(["A-", "hidden by instructor"]);
  expect(hidden.result.courses[0].current).toBe("hidden by instructor");
  expect(JSON.stringify([overview.result, hidden.result])).not.toContain("91.5");

  // With no projection rows (an account from before they existed) the tool
  // scans assignments as it always did, and must say exactly the same thing.
  await t.run(async (ctx) => {
    for (const table of ["courseGradeSummaries", "courseGradebooks"] as const) {
      for await (const doc of ctx.db.query(table)) await ctx.db.delete(doc._id);
    }
  });
  const [scanOverview, scanOne, scanHidden] = [await call(), await call(1), await call(2)];
  expect(scanOverview.read).toBeGreaterThan(2 * ASSIGNMENTS);
  expect(overview.result).toEqual(scanOverview.result);
  expect(one.result).toEqual(scanOne.result);
  expect(hidden.result).toEqual(scanHidden.result);
});
