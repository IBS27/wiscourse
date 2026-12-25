import { expect, it } from "vitest";
import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { internal } from "../convex/_generated/api";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";

it("upcoming quizzes come only from courses the student is still taking", async () => {
  const t = convexTest(schema, modules);
  const student = t.withIdentity({ subject: userId });
  const now = Date.UTC(2026, 9, 1);
  await t.mutation(internal.syncStore.upsertCourses, {
    userId,
    courses: [
      { canvasId: 1, name: "CS 537", courseCode: "CS 537", enrollmentState: "active" },
      { canvasId: 2, name: "CS 400", courseCode: "CS 400", enrollmentState: "completed" },
    ],
  });
  await t.run(async (ctx) => {
    const quiz = (courseCanvasId: number, canvasId: number, title: string, dueAt: number) =>
      ctx.db.insert("quizzes", { userId, courseCanvasId, canvasId, title, quizType: "assignment", dueAt, htmlUrl: "u", syncedAt: now });
    await quiz(1, 10, "Current soon", now + 2 * 86_400_000);
    await quiz(1, 11, "Current later", now + 30 * 86_400_000);
    await quiz(2, 20, "Finished course", now + 86_400_000);
  });
  const rows: { title: string }[] = await student.query(anyApi.quizzes.upcoming, { now });
  const titles = rows.map((r) => r.title);
  expect(titles).toContain("Current soon");
  expect(titles).not.toContain("Current later");
  expect(titles, "a completed course must not surface on Home").not.toContain("Finished course");
});
