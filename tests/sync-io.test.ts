import { afterEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import { enableCompactLists } from "./list-migration";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";
const now = Date.UTC(2026, 8, 12, 17);
const course = { canvasId: 1, name: "Course", courseCode: "CS", enrollmentState: "active" as const };
const assignment = { canvasId: 10, name: "Homework", submissionTypes: ["online_upload"], htmlUrl: "/assignment" };

async function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const t = convexTest(schema, modules);
  await t.mutation(internal.syncStore.upsertCourses, { userId, courses: [course] });
  const upsert = (
    rows: Array<
      typeof assignment & {
        dueAt?: number;
        description?: string;
        canvasCreatedAt?: number;
        submission?: {
          workflowState: string;
          score?: number;
          postedAt?: number;
          submittedAt?: number;
          comments?: { authorName: string; comment: string; createdAt: number }[];
        };
      }
    >,
  ) => t.mutation(internal.syncStore.upsertAssignments, { userId, courseCanvasId: 1, assignments: rows, logChanges: true });
  return { t, student: t.withIdentity({ subject: userId }), upsert };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("skips writes on unchanged sync replay", async () => {
  const { t, upsert } = await setup();
  await upsert([{ ...assignment, dueAt: now }]);
  vi.setSystemTime(now + 60_000);
  const metrics = await t.mutation(async (ctx) => {
    await ctx.runMutation(internal.syncStore.upsertAssignments, {
      userId, courseCanvasId: 1, assignments: [{ ...assignment, dueAt: now }], logChanges: true,
    });
    return ctx.meta.getTransactionMetrics();
  });
  expect(metrics.documentsWritten.used).toBe(0);
});

it("preserves omitted comments, clears withdrawn grades, and skips repeated submission updates", async () => {
  const { t, upsert, student } = await setup();
  const comments = [{ authorName: "Teacher", comment: "Full feedback", createdAt: now }];
  await upsert([{ ...assignment, submission: { workflowState: "graded", score: 9, postedAt: now, comments } }]);
  await enableCompactLists(t);
  const update = { assignmentCanvasId: 10, submission: { workflowState: "submitted", submittedAt: now } };
  await t.mutation(internal.syncStore.applySubmissionUpdates, { userId, updates: [update] });
  const row = await t.run((ctx) => ctx.db.query("assignments").first());
  expect(row?.submission?.comments).toEqual(comments);
  expect(row?.submission?.score).toBeUndefined();
  expect(row?.submission?.postedAt).toBeUndefined();
  expect((await student.query(api.inbox.gradeDetail, { assignmentCanvasId: 10 }))?.comments).toEqual([]);

  const metrics = await t.mutation(async (ctx) => {
    await ctx.runMutation(internal.syncStore.applySubmissionUpdates, { userId, updates: [update] });
    return ctx.meta.getTransactionMetrics();
  });
  expect(metrics.documentsWritten.used).toBe(0);
});

it("keeps list reads small when descriptions, comments, and syllabi grow", async () => {
  const { t, student, upsert } = await setup();
  const submission = { workflowState: "graded", score: 8, postedAt: now };
  await upsert([{ ...assignment, dueAt: now, canvasCreatedAt: now, submission }]);
  await enableCompactLists(t);
  const read = () => student.query(async (ctx) => {
    await ctx.runQuery(api.inbox.feed, { now });
    await ctx.runQuery(api.todos.list, { now });
    await ctx.runQuery(api.courses.list, {});
    return ctx.meta.getTransactionMetrics();
  });
  const before = await read();
  await upsert([{
    ...assignment,
    dueAt: now,
    canvasCreatedAt: now,
    description: "x".repeat(400_000),
    submission: { ...submission, comments: [{ authorName: "Teacher", createdAt: now, comment: "c".repeat(200_000) }] },
  }]);
  await t.mutation(internal.syncStore.upsertCourses, { userId, courses: [{ ...course, syllabusBody: "y".repeat(400_000) }] });
  expect((await read()).bytesRead.used).toBe(before.bytesRead.used);
});

const pageRows = (count: number, bodySize: number) => Array.from({ length: count }, (_, i) => ({
  canvasId: 100 + i, url: `p${i}`, title: `Page ${i}`, body: "x".repeat(bodySize),
  isFrontPage: false, published: true, contentUnavailable: false, htmlUrl: `/p${i}`,
}));

/** Pages stored before manifests and page summaries existed. */
async function legacyPages(count: number, bodySize: number) {
  const { t, student } = await setup();
  const rows = pageRows(count, bodySize);
  await t.run(async (ctx) => {
    for (const row of rows) await ctx.db.insert("pages", { ...row, userId, courseCanvasId: 1, syncedAt: now });
  });
  const upsert = (batch: typeof rows) => t.mutation(async (ctx) => {
    await ctx.runMutation(internal.storeContent.upsertPages, { userId, courseCanvasId: 1, rows: batch, prune: false });
    return ctx.meta.getTransactionMetrics();
  });
  const prune = (keep: typeof rows) => t.mutation(async (ctx) => {
    await ctx.runMutation(internal.storeContent.prunePages, {
      userId, courseCanvasId: 1, keepCanvasIds: keep.map((row) => row.canvasId),
    });
    return ctx.meta.getTransactionMetrics();
  });
  /** One nightly page sync: batches of 10, then the prune. */
  const night = async (current: typeof rows) => {
    const steps = [];
    for (let i = 0; i < current.length; i += 10) steps.push(await upsert(current.slice(i, i + 10)));
    steps.push(await prune(current));
    return steps.map((m) => ({ read: m.bytesRead.used, written: m.documentsWritten.used }));
  };
  const ready = () => t.run(async (ctx) =>
    (await ctx.db.query("courseHubMeta").first())?.pageSummariesReady === true);
  return { t, student, rows, upsert, prune, night, ready };
}

it("reads an unchanged legacy course's page bodies once, not once per batch every night", async () => {
  const bodySize = 50_000;
  const { t, student, rows, upsert, night, ready } = await legacyPages(25, bodySize);

  const [seed, ...later] = await night(rows);
  expect(seed.written).toBe(1);
  const prune = later.pop()!;
  for (const step of later) {
    expect(step.read).toBeLessThan(bodySize);
    expect(step.written).toBe(0);
  }
  expect(prune.read).toBeLessThan(26 * bodySize);
  expect(await ready()).toBe(true);
  expect(await student.query(api.pages.listByCourse, { courseCanvasId: 1 })).toHaveLength(25);

  for (const step of await night(rows)) {
    expect(step.read).toBeLessThan(bodySize);
    expect(step.written).toBe(0);
  }

  // The seeded hashes describe the stored rows: real edits and removals still land.
  const edited = rows.slice(1).map((row, i) => (i === 20 ? { ...row, title: "Edited", body: "new" } : row));
  await night(edited);
  const stored = await t.run((ctx) => ctx.db.query("pages").collect());
  expect(stored).toHaveLength(24);
  expect(stored.find((page) => page.canvasId === 121)).toMatchObject({ title: "Edited", body: "new" });
  const listed = await student.query(api.pages.listByCourse, { courseCanvasId: 1 });
  expect(listed).toHaveLength(24);
  expect(listed.some((page) => page.title === "Edited")).toBe(true);
  expect((await upsert(edited)).documentsWritten.used).toBe(0);
});

it("spreads missing page summaries over several prunes when bodies are huge", async () => {
  const { student, rows, upsert, prune, ready } = await legacyPages(14, 900_000);
  await upsert(rows.slice(0, 10));
  expect((await prune(rows)).bytesRead.used).toBeLessThan(12 * 1024 * 1024);
  expect(await ready()).toBe(false);
  // Until every summary exists the list still comes from the full pages.
  expect(await student.query(api.pages.listByCourse, { courseCanvasId: 1 })).toHaveLength(14);
  await prune(rows);
  expect(await ready()).toBe(true);
  expect(await student.query(api.pages.listByCourse, { courseCanvasId: 1 })).toHaveLength(14);
});

it("seeds a manifest from the rows left after an unchanged or pruning replay, but not for an empty course", async () => {
  const { t } = await setup();
  const rows = Array.from({ length: 4 }, (_, i) => ({ ...assignment, canvasId: 10 + i }));
  await t.run(async (ctx) => {
    for (const row of rows) await ctx.db.insert("assignments", { ...row, userId, courseCanvasId: 1, syncedAt: now });
  });
  const sync = (courseCanvasId: number, assignments: typeof rows) => t.mutation(async (ctx) => {
    await ctx.runMutation(internal.syncStore.upsertAssignments, {
      userId, courseCanvasId, assignments, logChanges: true, prune: true,
    });
    return (await ctx.meta.getTransactionMetrics()).documentsWritten.used;
  });
  expect(await sync(2, [])).toBe(0);
  expect(await sync(1, rows)).toBe(1);
  expect(await sync(1, rows)).toBe(0);
  const renamed = rows.slice(1).map((row) => (row.canvasId === 12 ? { ...row, name: "Renamed" } : row));
  await sync(1, renamed);
  const stored = await t.run((ctx) => ctx.db.query("assignments").collect());
  expect(stored.map((row) => row.name)).toEqual(["Homework", "Renamed", "Homework"]);
  expect(await sync(1, renamed)).toBe(0);
});
