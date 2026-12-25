import { expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";

it("the feed names a meeting kind first", async () => {
  const t = convexTest(schema, modules);
  const student = t.withIdentity({ subject: userId });
  await t.mutation(internal.syncStore.upsertCourses, {
    userId,
    courses: [{ canvasId: 1, name: "Operating Systems", courseCode: "CS 537", enrollmentState: "active", termStartAt: Date.now() - 30 * 86_400_000, termEndAt: Date.now() + 60 * 86_400_000 }],
  });
  await student.mutation(api.meetings.create, { courseCanvasId: 1, kind: "lecture", days: [1, 3, 5], startMinute: 595, endMinute: 645 });
  const secret = await student.mutation(api.prefs.regenerateIcs, {});
  const body = await (await t.fetch(`/ics/${secret}.ics`)).text();
  expect(body).toMatch(/SUMMARY:Lecture [-–] CS 537/);
});
