import { expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";

it("excused shows once posted, on the projection path and on the per-course fallback", async () => {
  const t = convexTest(schema, modules);
  const student = t.withIdentity({ subject: userId });
  const now = Date.now();
  const dueAt = now + 86_400_000;
  const posted = { workflowState: "graded", excused: true, grade: "EX", postedAt: now - 1000 };
  const unposted = { workflowState: "graded", excused: true, grade: "EX" };
  await t.run(async (ctx) => {
    for (const canvasId of [1, 2]) {
      await ctx.db.insert("courses", { userId, canvasId, name: `Course ${canvasId}`, courseCode: `CS ${canvasId}`, enrollmentState: "active", syncedAt: now });
    }
  });
  // Course 1 arrives through sync, which materializes its todo projection.
  await t.mutation(internal.syncStore.upsertAssignments, {
    userId,
    courseCanvasId: 1,
    logChanges: false,
    assignments: [
      { canvasId: 10, name: "Projected posted", htmlUrl: "u", submissionTypes: ["online_upload"], pointsPossible: 10, dueAt, submission: posted },
      { canvasId: 11, name: "Projected unposted", htmlUrl: "u", submissionTypes: ["online_upload"], pointsPossible: 10, dueAt, submission: unposted },
    ],
  });
  // Course 2 has rows that predate projections, so reads fall back to the source tables.
  await t.run(async (ctx) => {
    for (const [canvasId, name, submission] of [[20, "Fallback posted", posted], [21, "Fallback unposted", unposted]] as const) {
      await ctx.db.insert("assignments", {
        userId, courseCanvasId: 2, canvasId, name, dueAt, pointsPossible: 10, htmlUrl: "u",
        submissionTypes: ["online_upload"], submission, canvasCreatedAt: now - 5000, syncedAt: now,
      });
    }
  });

  const items: { title: string; submission: string }[] = await student.query(api.todos.list, { now });
  const state = (title: string) => items.find((i) => i.title === title)?.submission;
  expect(state("Projected posted"), "projection path").toBe("excused");
  expect(state("Fallback posted"), "per-course fallback path").toBe("excused");
  expect(state("Projected unposted"), "an unposted excusal must not show (projection path)").not.toBe("excused");
  expect(state("Fallback unposted"), "an unposted excusal must not show (fallback path)").not.toBe("excused");
});
