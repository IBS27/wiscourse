import { expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";
const now = Date.UTC(2026, 8, 12, 17);
const course = { canvasId: 1, name: "Course", courseCode: "CS", enrollmentState: "active" as const };
const topic = {
  courseCanvasId: 1,
  canvasId: 500,
  title: "Week 3 discussion",
  message: "<p>Introduce yourself to the class.</p>",
  isAnnouncement: false,
  postedAt: now,
  lastReplyAt: now,
  dueAt: now + 7 * 86_400_000,
  unreadCount: 2,
  readState: "read",
  htmlUrl: "https://canvas.wisc.edu/courses/1/discussion_topics/500",
};
const replied = { ...topic, lastReplyAt: now + 60_000, unreadCount: 3, readState: "unread" };

type Rows = Array<typeof topic>;

async function setup() {
  const t = convexTest(schema, modules);
  const student = t.withIdentity({ subject: userId });
  await t.mutation(internal.syncStore.upsertCourses, { userId, courses: [course] });
  await t.mutation(internal.syncStore.upsertAssignments, {
    userId,
    courseCanvasId: 1,
    logChanges: true,
    assignments: Array.from({ length: 30 }, (_, i) => ({
      canvasId: 100 + i,
      name: `Homework ${i + 1}`,
      description: `<p>${"Solve the problem set. ".repeat(40)}</p>`,
      submissionTypes: ["online_upload"],
      htmlUrl: `https://canvas.wisc.edu/courses/1/assignments/${100 + i}`,
      dueAt: now + i * 86_400_000,
      pointsPossible: 10,
    })),
  });
  await student.mutation(api.prefs.regenerateIcs, {});
  /** Replays the sync mutation and reports what that one transaction cost. */
  const sync = async (discussions: Rows, pruneCourseCanvasId?: number) => {
    const before = await icsRevision();
    const metrics = await t.mutation(async (ctx) => {
      await ctx.runMutation(internal.storeCourseMeta.upsertDiscussions, {
        userId, discussions, pruneCourseCanvasId,
      });
      return ctx.meta.getTransactionMetrics();
    });
    return {
      bytesRead: metrics.bytesRead.used,
      documentsRead: metrics.documentsRead.used,
      documentsWritten: metrics.documentsWritten.used,
      icsBumped: (await icsRevision()) !== before,
    };
  };
  const icsRevision = () =>
    t.run(async (ctx) => (await ctx.db.query("userPrefs").first())?.icsRevision ?? 0);
  const stored = () => t.run((ctx) => ctx.db.query("discussions").first());
  const todoTitles = () =>
    t.run(async (ctx) =>
      (await ctx.db.query("courseTodoSnapshots").first())?.items
        .filter((item) => item.kind === "discussion")
        .map((item) => item.title),
    );
  return { sync, stored, todoTitles };
}

for (const [label, prune] of [["incremental", undefined], ["full-sync prune", 1]] as const) {
  it(`stores reply counters without rebuilding projections (${label})`, async () => {
    const { sync, stored, todoTitles } = await setup();
    expect((await sync([topic], prune)).icsBumped).toBe(true); // insert is material
    expect(await todoTitles()).toEqual([topic.title]);

    const cost = await sync([replied], prune);
    expect(await stored()).toMatchObject({ unreadCount: 3, readState: "unread", lastReplyAt: now + 60_000 });
    expect(cost.icsBumped).toBe(false);
    // Source row + its list summary + the sync manifest; no snapshot work.
    expect(cost.documentsWritten).toBeLessThanOrEqual(3);
    expect(cost.documentsRead).toBeLessThan(10);
  });
}

it("still rebuilds and bumps on material changes, inserts and deletes", async () => {
  const { sync, todoTitles } = await setup();
  await sync([topic], 1);

  expect((await sync([{ ...topic, title: "Renamed" }])).icsBumped).toBe(true);
  expect(await todoTitles()).toEqual(["Renamed"]);

  // A reply landing in the same batch as a material change must not hide it.
  expect((await sync([{ ...replied, title: "Renamed", dueAt: now }])).icsBumped).toBe(true);

  const second = { ...topic, canvasId: 501, title: "Week 4 discussion" };
  expect((await sync([{ ...replied, title: "Renamed", dueAt: now }, second])).icsBumped).toBe(true);
  expect(await todoTitles()).toEqual(["Renamed", "Week 4 discussion"]);

  expect((await sync([second], 1)).icsBumped).toBe(true); // prune drops topic 500
  expect(await todoTitles()).toEqual(["Week 4 discussion"]);
});
