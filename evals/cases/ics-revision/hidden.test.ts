import { expect, it } from "vitest";
import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";

it("clearLocalData removes local rows, keeps Canvas rows, and invalidates the ICS feed", async () => {
  const t = convexTest(schema, modules);
  const student = t.withIdentity({ subject: userId });
  await t.mutation(internal.syncStore.upsertCourses, {
    userId,
    courses: [{ canvasId: 1, name: "CS 537", courseCode: "CS 537", enrollmentState: "active" }],
  });
  const secret = await student.mutation(api.prefs.regenerateIcs, {});
  await student.mutation(api.todos.createLocal, { title: "Study", plannedDay: "2026-12-10" });
  await t.run(async (ctx) => {
    await ctx.db.insert("calendarEvents", { userId, source: "local", title: "Mine", startAt: Date.now() + 3_600_000 });
    await ctx.db.insert("calendarEvents", { userId, source: "canvas", canvasId: 5, title: "Canvas", startAt: Date.now() + 3_600_000 });
    await ctx.db.insert("calendarEvents", { userId: "other", source: "local", title: "Theirs", startAt: Date.now() });
  });
  const etag = async () => (await t.query(internal.prefs.icsMeta, { secret }))!.etag;
  const before = await etag();

  await student.mutation(anyApi.prefs.clearLocalData, {});

  const rows = await t.run(async (ctx) => ({
    todos: await ctx.db.query("todos").collect(),
    events: await ctx.db.query("calendarEvents").collect(),
  }));
  expect(rows.todos.filter((r) => r.userId === userId && r.source === "local")).toHaveLength(0);
  expect(rows.events.map((e) => e.title).sort()).toEqual(["Canvas", "Theirs"]);
  expect(await etag(), "ICS ETag must change after the feed's contents change").not.toBe(before);
});
