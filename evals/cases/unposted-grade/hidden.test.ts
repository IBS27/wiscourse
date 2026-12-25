import { expect, it } from "vitest";
import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { internal } from "../convex/_generated/api";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";

it("lowScores never reveals a score the teacher has not posted", async () => {
  const t = convexTest(schema, modules);
  const student = t.withIdentity({ subject: userId });
  await t.mutation(internal.syncStore.upsertCourses, {
    userId,
    courses: [{ canvasId: 1, name: "CS 537", courseCode: "CS 537", enrollmentState: "active" }],
  });
  await t.mutation(internal.syncStore.upsertAssignments, {
    userId,
    courseCanvasId: 1,
    logChanges: false,
    assignments: [
      { canvasId: 10, name: "Posted low", htmlUrl: "u", submissionTypes: [], pointsPossible: 20, submission: { workflowState: "graded", score: 5, postedAt: 5 } },
      { canvasId: 11, name: "Unposted low", htmlUrl: "u", submissionTypes: [], pointsPossible: 20, submission: { workflowState: "graded", score: 3, submittedAt: 4 } },
      { canvasId: 12, name: "Posted high", htmlUrl: "u", submissionTypes: [], pointsPossible: 20, submission: { workflowState: "graded", score: 19, postedAt: 5 } },
    ],
  });
  const rows: { name: string }[] = await student.query(anyApi.insights.lowScores, {});
  const names = rows.map((r) => r.name);
  expect(names, "the posted low score must be listed").toContain("Posted low");
  expect(names, "a graded-but-unposted score must stay hidden").not.toContain("Unposted low");
  expect(names).not.toContain("Posted high");
});
