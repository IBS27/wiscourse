import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { internal } from "../convex/_generated/api";
import { encryptSecret } from "../convex/lib/crypto";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";
const at = "2026-09-12T17:00:00Z";
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const submission = { submitted_at: at, workflow_state: "submitted" };

beforeEach(() => {
  vi.stubEnv("CANVAS_ENCRYPTION_KEY", btoa(String.fromCharCode(...new Uint8Array(32).fill(7))));
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** A mock Canvas with two assignments per course and one completed course, 99. */
async function setup() {
  const t = convexTest(schema, modules);
  await t.mutation(internal.credentials.save, {
    userId, instance: "canvas.mock.invalid", canvasUserId: 1, canvasUserName: "S",
    accessTokenEncrypted: await encryptSecret("x"),
  });
  const canvas = {
    active: [1, 2, 3],
    requests: [] as string[],
    /** Replaces the response to a request. */
    override: (() => undefined) as (path: string, count: number) => Response | undefined,
    /** Runs before each request. */
    before: async (): Promise<void> => {},
  };
  vi.stubGlobal("fetch", async (input: string) => {
    await canvas.before();
    const url = new URL(input);
    const path = url.pathname.replace("/api/v1", "");
    canvas.requests.push(path);
    const override = canvas.override(path, canvas.requests.length);
    if (override) return override;
    const id = Number(path.match(/courses\/(\d+)/)?.[1]);
    const course = (courseId: number) => ({ id: courseId, name: `Course ${courseId}`, course_code: "CS" });
    if (path === "/courses") {
      return json((url.searchParams.get("enrollment_state") === "active" ? canvas.active : [99]).map(course));
    }
    if (/^\/courses\/\d+$/.test(path)) return json({ ...course(id), syllabus_body: "<p>Syllabus</p>" });
    if (path.endsWith("/assignments")) {
      const row = { html_url: "/a", submission_types: ["online_upload"], due_at: at };
      // Canvas leaves the second assignment's submission out of this list.
      return json([{ ...row, id: id * 10, name: "A", submission }, { ...row, id: id * 10 + 1, name: "B" }]);
    }
    if (path.endsWith("/students/submissions")) {
      const submission_comments = [{ author_name: "T", comment: "Nice", created_at: at }];
      return json([0, 1].map((i) => ({ ...submission, assignment_id: id * 10 + i, submission_comments })));
    }
    if (path.endsWith("/front_page")) return json({}, 404);
    return json([]);
  });
  const stored = () => t.run(async (ctx) => ({
    courses: await ctx.db.query("courses").collect(),
    assignments: await ctx.db.query("assignments").collect(),
    todos: await ctx.db.query("todos").collect(),
    changes: await ctx.db.query("assignmentChanges").collect(),
  }));
  const sync = async () => {
    canvas.requests = [];
    await t.action(internal.sync.fullSyncUser, { userId });
    return canvas.requests;
  };
  return { t, canvas, stored, sync };
}

it("stores courses after the two lists, then every active course's assignments, with no extra requests", async () => {
  const { canvas, stored, sync } = await setup();
  const seen: Array<{ courses: number; assignments: number }> = [];
  canvas.before = async () => {
    const { courses, assignments } = await stored();
    seen.push({ courses: courses.length, assignments: assignments.length });
  };
  const first = await sync();
  expect(seen[2]).toEqual({ courses: 4, assignments: 0 });
  expect(seen[5]).toEqual({ courses: 4, assignments: 6 });

  // The second write added the comments without inventing activity.
  const { assignments, courses, todos, changes } = await stored();
  expect(assignments.filter((row) => row.submission?.comments?.length === 1)).toHaveLength(6);
  expect(courses.filter((row) => row.syllabusBody !== undefined)).toHaveLength(3);
  expect(todos).toEqual([]);
  expect(changes).toEqual([]);

  // A later sync asks for the same things, details before assignments.
  const second = await sync();
  expect([...second].sort()).toEqual([...first].sort());
  expect(second[2]).toBe("/courses/1/tabs");
});

it("seeds only the new course of a synced account and keeps stored details", async () => {
  const { canvas, stored, sync } = await setup();
  await sync();
  const before = (await stored()).courses;
  canvas.active = [1, 2, 3, 4];
  canvas.override = (_path, count) => (count === 4 ? json({}, 503) : undefined);
  await expect(sync()).rejects.toThrow("503");
  expect(canvas.requests[2]).toBe("/courses/4/assignments");
  expect(canvas.requests[3]).toBe("/courses/1/tabs");
  const after = (await stored()).courses;
  expect(after.slice(0, 4)).toEqual(before);
  expect(after.map((row) => row.canvasId)).toEqual([1, 2, 3, 99, 4]);
});

it("keeps what it stored when a first sync fails, and the retry finishes assignments first", async () => {
  const { canvas, stored, sync } = await setup();
  canvas.override = (_path, count) =>
    count === 4 ? new Response("Rate Limit Exceeded", { status: 403 }) : undefined;
  await expect(sync()).rejects.toThrow("rate limit");
  expect((await stored()).courses).toHaveLength(4);
  expect((await stored()).assignments).toHaveLength(2);

  canvas.override = () => undefined;
  const retry = await sync();
  expect(retry.slice(2, 5)).toEqual([1, 2, 3].map((id) => `/courses/${id}/assignments`));
  const { assignments, todos, changes } = await stored();
  expect(assignments).toHaveLength(8);
  expect(todos).toEqual([]);
  expect(changes).toEqual([]);
});

it.each([401, 403, 404])("asks once for assignments hidden with a %i", async (status) => {
  const { canvas, stored, sync } = await setup();
  canvas.override = (path) => (path === "/courses/2/assignments" ? json({}, status) : undefined);
  const requests = await sync();
  expect(requests.filter((path) => path === "/courses/2/assignments")).toHaveLength(1);
  expect(new Set((await stored()).assignments.map((row) => row.courseCanvasId))).toEqual(new Set([1, 3, 99]));
});

it("stops fetching ahead once the held assignments get large", async () => {
  const { canvas, stored, sync } = await setup();
  const description = "x".repeat(900_000);
  canvas.override = (path) => path === "/courses/1/assignments"
    ? json(Array.from({ length: 9 }, (_, i) => ({ id: 10 + i, name: "Long", html_url: "/a", submission_types: [], description })))
    : undefined;
  const requests = await sync();
  expect(requests.slice(2, 4)).toEqual(["/courses/1/assignments", "/courses/1/tabs"]);
  expect(requests.filter((path) => path.endsWith("/assignments"))).toHaveLength(4);
  expect((await stored()).assignments).toHaveLength(9 + 3 * 2);
});
