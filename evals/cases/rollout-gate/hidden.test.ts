import { expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";

it("lists every quiz while summaries are incomplete, and after the reader switches over", async () => {
  const t = convexTest(schema, modules);
  const student = t.withIdentity({ subject: userId });
  const now = Date.now();
  const quiz = (canvasId: number, title: string) =>
    t.run((ctx) => ctx.db.insert("quizzes", { userId, courseCanvasId: 1, canvasId, title, description: "<p>long body</p>", quizType: "assignment", dueAt: now + canvasId, htmlUrl: "u", syncedAt: now }));
  const migrate = async () => {
    for (let batch = 0; batch < 500; batch++) {
      if ((await t.mutation(internal.listMigration.advance, { table: "quizzes" })).stage === "ready") return;
    }
    throw new Error("migration did not finish");
  };
  const titles = async () => {
    const rows: { title: string; description?: string }[] = await student.query(api.quizzes.listByCourse, { courseCanvasId: 1 });
    for (const row of rows) expect(row.description, "the description must not be shipped").toBeUndefined();
    return rows.map((r) => r.title);
  };

  // Summaries exist for the first quiz only, and the reader has not been switched to them.
  await quiz(10, "First");
  await migrate();
  await quiz(11, "Second");
  expect(await titles(), "summaries are not the source of truth until compact lists are enabled").toEqual(["First", "Second"]);

  // Once the migration is complete and the reader is switched, the list still has everything.
  await t.run(async (ctx) => {
    for (const row of await ctx.db.query("quizSummaries").collect()) await ctx.db.delete(row._id);
    for (const row of await ctx.db.query("listMigrations").collect()) await ctx.db.delete(row._id);
  });
  for (const table of ["courses", "assignments", "quizzes", "discussions"] as const) {
    for (let batch = 0; batch < 500; batch++) {
      if ((await t.mutation(internal.listMigration.advance, { table })).stage === "ready") break;
    }
  }
  await t.mutation(internal.listMigration.setReaderMode, { compact: true });
  expect(await titles()).toEqual(["First", "Second"]);
});
