import { expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";

async function setup() {
  const t = convexTest(schema, modules);
  await t.mutation(internal.syncStore.upsertCourses, {
    userId,
    courses: [
      {
        canvasId: 1,
        name: "Operating Systems",
        courseCode: "CS 537",
        enrollmentState: "active" as const,
        termId: 7,
        termStartAt: Date.UTC(2026, 8, 2),
        termEndAt: Date.UTC(2026, 11, 20),
        applyAssignmentGroupWeights: true,
        hideFinalGrades: false,
        currentScore: 92.7,
        currentGrade: "AB",
      },
    ],
  });
  return { t, student: t.withIdentity({ subject: userId }) };
}

it("isolates meetings per user and keeps Canvas calendar events read-only", async () => {
  const { t, student } = await setup();
  const id = await student.mutation(api.meetings.create, {
    courseCanvasId: 1, kind: "lab", days: [2], startMinute: 600, endMinute: 700,
  });
  const other = t.withIdentity({ subject: "someone-else" });
  await expect(
    other.mutation(api.meetings.update, {
      id, courseCanvasId: 1, kind: "lab", days: [2], startMinute: 600, endMinute: 700,
    }),
  ).rejects.toThrow();
  expect(await other.query(api.meetings.list, {})).toEqual([]);

  const canvasId = await t.run((ctx) =>
    ctx.db.insert("calendarEvents", {
      userId, source: "canvas", canvasId: 99, contextCode: "course_1",
      title: "Exam 1", startAt: Date.UTC(2026, 8, 24, 18), syncedAt: 0,
    }),
  );
  await expect(student.mutation(api.calendar.deleteEvent, { id: canvasId })).rejects.toThrow(/read-only/);
});

it("serves the ICS feed over HTTP, invalidates rotated secrets, and 404s bad secrets", async () => {
  const { t, student } = await setup();
  await student.mutation(api.meetings.create, {
    courseCanvasId: 1, kind: "lecture", days: [1, 3, 5],
    startMinute: 9 * 60 + 55, endMinute: 10 * 60 + 45, location: "CS 1240",
  });
  const secret = await student.mutation(api.prefs.regenerateIcs, {});
  const ok = await t.fetch(`/ics/${secret}.ics`);
  expect(ok.status).toBe(200);
  expect(ok.headers.get("content-type")).toContain("text/calendar");
  const body = await ok.text();
  expect(body).toContain("SUMMARY:CS 537 Lecture");
  expect(body).toContain("END:VCALENDAR");

  // A calendar app polling again within the hour must not rewrite the prefs
  // row (every write re-runs prefs.get for each open tab); a new client does.
  const prefsRow = () =>
    t.run(async (ctx) => (await ctx.db.query("userPrefs").collect()).find((r) => r.icsSecret === secret)!);
  const first = await prefsRow();
  expect(first.icsLastFetchedAt).toBeTypeOf("number");
  await t.fetch(`/ics/${secret}.ics`);
  expect(await prefsRow()).toEqual(first);
  await t.fetch(`/ics/${secret}.ics`, { headers: { "User-Agent": "Google-Calendar-Importer" } });
  expect((await prefsRow()).icsLastFetchedBy).toBe("Google Calendar");

  const next = await student.mutation(api.prefs.regenerateIcs, {});
  expect(next).not.toBe(secret);
  expect((await t.fetch(`/ics/${secret}.ics`)).status).toBe(404);
  expect((await t.fetch("/ics/deadbeef.ics")).status).toBe(404);
  expect((await t.fetch(`/ics/${"0".repeat(64)}.ics`)).status).toBe(404);
});

it("withholds unposted scores and flags excused rows in the gradebook query", async () => {
  const { t, student } = await setup();
  await t.mutation(internal.syncStore.upsertAssignments, {
    userId,
    courseCanvasId: 1,
    logChanges: false,
    assignments: [
      {
        canvasId: 10, name: "Posted", htmlUrl: "u", submissionTypes: [], pointsPossible: 20,
        submission: { workflowState: "graded", score: 19, postedAt: 5 },
        scoreStatistics: { min: 1, max: 20, mean: 15, median: 17 },
      },
      {
        canvasId: 11, name: "Unposted", htmlUrl: "u", submissionTypes: [], pointsPossible: 20,
        submission: { workflowState: "graded", score: 3, submittedAt: 4 },
      },
      {
        canvasId: 12, name: "Excused", htmlUrl: "u", submissionTypes: [], pointsPossible: 20,
        submission: { workflowState: "graded", score: 0, grade: "EX", postedAt: 5 },
      },
    ],
  });
  const book = (await student.query(api.grades.course, { courseCanvasId: 1 }))!;
  const rows = book.groups.flatMap((g) => g.assignments);
  expect(rows.find((r) => r.name === "Posted")).toMatchObject({ score: 19, median: 17 });
  expect(rows.find((r) => r.name === "Unposted")?.score).toBeUndefined();
  const excused = rows.find((r) => r.name === "Excused")!;
  expect(excused.excused).toBe(true);
  expect(excused.score).toBeUndefined();
});
