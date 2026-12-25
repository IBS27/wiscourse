import { afterEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import agentTest from "@convex-dev/agent/test";
import { createThread } from "@convex-dev/agent";
import schema from "../convex/schema";
import { api, components, internal } from "../convex/_generated/api";
import { DAILY_TOKEN_LIMIT, usageDay } from "../convex/lib/assistant";
import { syncPageSummary } from "../convex/lib/projections";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";
const CHICAGO = "America/Chicago";
const turn = { promptMessageId: "prompt-1", timeZone: CHICAGO };

async function setup() {
  const t = convexTest(schema, modules);
  agentTest.register(t);
  const threadId = await t.run(async (ctx) => {
    const threadId = await createThread(ctx, components.agent, { userId });
    await ctx.db.insert("courses", {
      userId, canvasId: 1, name: "Operating Systems", courseCode: "CS 537",
      enrollmentState: "active", syncedAt: 0,
    });
    await ctx.db.insert("assignments", {
      userId, courseCanvasId: 1, canvasId: 10, syncedAt: 0, name: "P3: xv6 scheduler",
      htmlUrl: "https://canvas.wisc.edu/courses/1/assignments/10",
      submissionTypes: ["online_upload"], dueAt: Date.UTC(2026, 8, 26, 4, 59), pointsPossible: 100,
      submission: { workflowState: "graded", score: 91, postedAt: undefined },
    });
    await ctx.db.insert("assistantThreads", {
      userId, threadId, title: "Plans", titled: true, lastMessageAt: 0,
    });
    return threadId;
  });
  return { t, threadId, student: t.withIdentity({ subject: userId }), other: t.withIdentity({ subject: "other" }) };
}

afterEach(() => vi.useRealTimers());

it("holds deletes and over-cap batches for confirmation, and undo restores only changed fields", async () => {
  const { t, threadId, student } = await setup();
  const todoId = await t.run((ctx) =>
    ctx.db.insert("todos", { userId, source: "local", title: "Essay", notes: "outline", subtasks: [] }),
  );
  const edit = await t.mutation(internal.assistantChanges.record, {
    ...turn, userId, threadId, summary: "Plan essay",
    ops: [
      { type: "updateTask", ref: `local:${todoId}`, set: { plannedDay: "2026-09-24", addSubtasks: ["Draft"] } },
      { type: "createTask", title: "Review notes" },
    ],
  });
  expect(edit.status).toBe("applied");
  // A third auto-applied op in the same reply must require confirmation.
  const third = await t.mutation(internal.assistantChanges.record, {
    ...turn, userId, threadId, summary: "One more", ops: [{ type: "createTask", title: "C" }],
  });
  expect(third.status).toBe("proposed");

  // Student edits other fields before undoing; undo must not clobber them.
  await t.run(async (ctx) => {
    const todo = (await ctx.db.get(todoId))!;
    await ctx.db.patch(todoId, {
      notes: "outline + sources",
      subtasks: [...todo.subtasks, { id: "mine", title: "Cite", done: false }],
    });
  });
  await student.mutation(api.assistantChanges.undo, { changeId: edit.changeId });
  const todo = await t.run((ctx) => ctx.db.get(todoId));
  expect(todo?.plannedDay).toBeUndefined();
  expect(todo?.notes).toBe("outline + sources");
  expect(todo?.subtasks.map((sub) => sub.title)).toEqual(["Cite"]);

  const eventId = await t.run((ctx) =>
    ctx.db.insert("calendarEvents", { userId, source: "local", title: "Study group", startAt: 1_000, endAt: 2_000 }),
  );
  const del = await t.mutation(internal.assistantChanges.record, {
    ...turn, promptMessageId: "prompt-2", userId, threadId, summary: "Clear", ops: [{ type: "deleteEvent", eventId }],
  });
  expect(del.status).toBe("proposed");
  await student.mutation(api.assistantChanges.confirm, { changeId: del.changeId });
  expect(await t.run((ctx) => ctx.db.get(eventId))).toBeNull();
  await student.mutation(api.assistantChanges.undo, { changeId: del.changeId });
  expect(await t.run((ctx) => ctx.db.query("calendarEvents").collect())).toMatchObject([{ title: "Study group" }]);
});

it("keeps Canvas fields/events read-only and scopes changes and chats to their owner", async () => {
  const { t, threadId, other } = await setup();
  await expect(
    t.mutation(internal.assistantChanges.record, {
      ...turn, userId, threadId, summary: "Rename",
      ops: [{ type: "updateTask", ref: "assignment:10", set: { title: "Mine now" } }],
    }),
  ).rejects.toThrow(/Canvas items keep their title/);

  const canvasEvent = await t.run((ctx) =>
    ctx.db.insert("calendarEvents", { userId, source: "canvas", canvasId: 5, title: "Exam", startAt: 0 }),
  );
  await expect(
    t.mutation(internal.assistantChanges.record, {
      ...turn, userId, threadId, summary: "Move exam",
      ops: [{ type: "updateEvent", eventId: canvasEvent, set: { startAt: 10 } }],
    }),
  ).rejects.toThrow(/read-only/);

  const { changeId } = await t.mutation(internal.assistantChanges.record, {
    ...turn, userId, threadId, summary: "Add", ops: [{ type: "createTask", title: "Mine" }],
  });
  await expect(other.mutation(api.assistantChanges.undo, { changeId })).rejects.toThrow(/not found/);
  expect(await other.query(api.assistantChanges.forThread, { threadId })).toEqual([]);
  expect(await other.query(api.assistant.threads, {})).toEqual([]);
  await expect(other.mutation(api.assistant.setArchived, { threadId, archived: true })).rejects.toThrow(/Chat not found/);
});

it("never exposes an unposted score to the assistant", async () => {
  const { t } = await setup();
  const book = await t.query(internal.assistantData.grades, { userId, courseCanvasId: 1 });
  const row = book.courses[0] as { assignments: Array<{ score?: unknown }> };
  expect(row.assignments[0].score).toBeUndefined();
  const assignments = (await t.query(internal.assistantData.course, {
    userId, timeZone: CHICAGO, courseCanvasId: 1, part: "assignments",
  })) as { assignments: Array<{ score?: number; graded?: string }> };
  expect(assignments.assignments[0].graded).toBe("not posted yet");
  expect(assignments.assignments[0].score).toBeUndefined();
});

it("blocks concurrent sends while replying and enforces the daily token limit", async () => {
  vi.useFakeTimers();
  const { t, student } = await setup();
  const id = await student.mutation(api.assistant.send, { prompt: "What's due this week?", timeZone: CHICAGO });
  await expect(student.mutation(api.assistant.send, { threadId: id, prompt: "And next week?" })).rejects.toThrow(/still replying/);
  await t.run((ctx) => ctx.db.insert("assistantUsage", { userId, day: usageDay(Date.now()), tokens: DAILY_TOKEN_LIMIT }));
  await expect(student.mutation(api.assistant.send, { prompt: "Hi" })).rejects.toThrow(/today's Ask limit/);
});

it("lists pages from summaries in creation order without reading page bodies", async () => {
  const { t } = await setup();
  const page = { userId, courseCanvasId: 1, syncedAt: 0, isFrontPage: false, published: true, htmlUrl: "/page" };
  const hubMetaId = await t.run(async (ctx) => {
    const ids = [];
    for (const row of [
      { canvasId: 1, url: "week-2", title: "Week 2" },
      { canvasId: 2, url: "home", title: "Home", isFrontPage: true },
      { canvasId: 3, url: "draft", title: "Draft", published: false },
      { canvasId: 4, url: "locked", title: "Locked", lockedForUser: true },
      { canvasId: 5, url: "gone", title: "Gone", contentUnavailable: true },
      { canvasId: 6, url: "week-1", title: "Week 1", lockedForUser: false },
    ]) {
      ids.push(await ctx.db.insert("pages", { ...page, ...row, body: "<p>Short</p>" }));
    }
    for (const id of ids.reverse()) await syncPageSummary(ctx, (await ctx.db.get(id))!);
    return await ctx.db.insert("courseHubMeta", { userId, courseCanvasId: 1, active: true, recentFiles: [] });
  });
  const read = () =>
    t.query(async (ctx) => {
      const result = await ctx.runQuery(internal.assistantData.course, {
        userId, timeZone: CHICAGO, courseCanvasId: 1, part: "pages",
      });
      return { result, bytes: (await ctx.meta.getTransactionMetrics()).bytesRead.used };
    });

  const fallback = await read();
  expect(fallback.result).toEqual({
    course: "Operating Systems",
    pages: [
      { slug: "week-2", title: "Week 2" },
      { slug: "home", title: "Home", front: true },
      { slug: "gone", title: "Gone" },
      { slug: "week-1", title: "Week 1" },
    ],
  });

  await t.run((ctx) => ctx.db.patch(hubMetaId, { pageSummariesReady: true }));
  const ready = await read();
  expect(ready.result).toEqual(fallback.result);

  await t.run(async (ctx) => {
    for (const row of await ctx.db.query("pages").collect()) {
      await ctx.db.patch(row._id, { body: "x".repeat(20_000) });
    }
  });
  expect(await read()).toEqual(ready);
});
