import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import { courseContentLinks } from "../convex/canvas/syncContent";
import { courseText } from "../convex/lib/courseSource";
import { identifyInstructors } from "../convex/lib/instructorEvidence";
import { parseSyllabusFacts } from "../convex/lib/syllabusFacts";
import { buildSearchItems, rankItems } from "../src/lib/search";
import { splitMarkdownBlocks } from "../src/components/ask/markdown-blocks";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";

describe("projection rollout and limit invariants", () => {
  it("falls back per course when only some active courses have materialized projections", async () => {
    const t = convexTest(schema, modules);
    const student = t.withIdentity({ subject: userId });
    const now = Date.now();

    // Seed two existing active courses directly (simulating pre-deploy DB rows without projections).
    await t.run(async (ctx) => {
      for (const id of [1, 2]) {
        await ctx.db.insert("courses", {
          userId,
          canvasId: id,
          name: `Course ${id}`,
          courseCode: `CS ${id}`,
          enrollmentState: "active",
          syncedAt: now,
        });
        await ctx.db.insert("assignments", {
          userId,
          courseCanvasId: id,
          canvasId: id * 100,
          name: `HW ${id}`,
          dueAt: now + 86_400_000,
          pointsPossible: 100,
          htmlUrl: `https://canvas.wisc.edu/courses/${id}/assignments/${id * 100}`,
          submissionTypes: ["online_upload"],
          submission: { workflowState: "graded", score: 90, postedAt: now - 1000 },
          canvasCreatedAt: now - 1000,
          syncedAt: now,
        });
      }
      // Canvas plan row without courseCanvasId (legacy row shape).
      await ctx.db.insert("todos", {
        userId,
        source: "canvas",
        canvasKind: "assignment",
        canvasId: 100,
        plannedDay: "2026-12-10",
        subtasks: [],
      });
    });

    // Updating only course 1 builds projections for course 1 only; course 2 must NOT disappear.
    await t.mutation(internal.syncStore.applySubmissionUpdates, {
      userId,
      updates: [
        {
          assignmentCanvasId: 100,
          submission: { workflowState: "graded", score: 95, postedAt: now },
        },
      ],
    });

    const gradesIndex = await student.query(api.grades.index, {});
    expect(gradesIndex.map((r) => r.courseCanvasId).sort()).toEqual([1, 2]);

    const feed = await student.query(api.inbox.feed, { now });
    expect([...new Set(feed.map((i) => i.courseCanvasId))].sort()).toEqual([1, 2]);

    const todosBefore = await student.query(api.todos.list, { now });
    expect(todosBefore.map((t) => t.courseCanvasId).sort()).toEqual([1, 2]);
    expect(todosBefore.find((t) => t.canvasId === 100)?.plannedDay).toBe("2026-12-10");

    // Backfill course 2 and confirm unattributed canvas plan rows still survive the all-snapshot fast path.
    await t.mutation(internal.listMigration.backfillCourseProjections, { userId, courseCanvasId: 2 });
    const todosAfter = await student.query(api.todos.list, { now });
    expect(todosAfter.map((t) => t.courseCanvasId).sort()).toEqual([1, 2]);
    expect(todosAfter.find((t) => t.canvasId === 100)?.plannedDay).toBe("2026-12-10");
  });

  it("gates pageSummaries on per-course completeness and honors compactListsEnabled rollback", async () => {
    const t = convexTest(schema, modules);
    const student = t.withIdentity({ subject: userId });
    const now = Date.now();

    await t.run(async (ctx) => {
      await ctx.db.insert("courses", {
        userId,
        canvasId: 1,
        name: "CS 101",
        courseCode: "CS 101",
        enrollmentState: "active",
        syncedAt: now,
      });
      await ctx.db.insert("pages", {
        userId,
        courseCanvasId: 1,
        canvasId: 10,
        url: "syllabus",
        title: "Syllabus",
        body: "<p>Old</p>",
        isFrontPage: true,
        published: true,
        htmlUrl: "https://canvas.wisc.edu/courses/1/pages/syllabus",
        syncedAt: now,
      });
      await ctx.db.insert("pages", {
        userId,
        courseCanvasId: 1,
        canvasId: 11,
        url: "resources",
        title: "Resources",
        body: "<p>Links</p>",
        isFrontPage: false,
        published: true,
        htmlUrl: "https://canvas.wisc.edu/courses/1/pages/resources",
        syncedAt: now,
      });
      // Two announcements in source table, only ONE in discussionSummaries while compactListsEnabled is false.
      const d1 = await ctx.db.insert("discussions", {
        userId,
        courseCanvasId: 1,
        canvasId: 20,
        title: "Ann 1",
        message: "<p>One</p>",
        isAnnouncement: true,
        postedAt: now - 2000,
        htmlUrl: "https://canvas.wisc.edu/courses/1/discussion_topics/20",
        syncedAt: now,
      });
      await ctx.db.insert("discussions", {
        userId,
        courseCanvasId: 1,
        canvasId: 21,
        title: "Ann 2",
        message: "<p>Two</p>",
        isAnnouncement: true,
        postedAt: now - 1000,
        htmlUrl: "https://canvas.wisc.edu/courses/1/discussion_topics/21",
        syncedAt: now,
      });
      await ctx.db.insert("discussionSummaries", {
        userId,
        courseCanvasId: 1,
        canvasId: 20,
        title: "Ann 1",
        excerpt: "One",
        isAnnouncement: true,
        postedAt: now - 2000,
        htmlUrl: "https://canvas.wisc.edu/courses/1/discussion_topics/20",
        sourceId: d1,
        sourceCreatedAt: now,
      });
    });

    // Updating 1 page creates 1 pageSummaries row, but pageSummariesReady is not set yet -> must return BOTH pages.
    await t.mutation(internal.storeContent.upsertPages, {
      userId,
      courseCanvasId: 1,
      prune: false,
      rows: [
        {
          canvasId: 10,
          url: "syllabus",
          title: "Syllabus",
          body: "<p>Updated</p>",
          isFrontPage: true,
          published: true,
          htmlUrl: "https://canvas.wisc.edu/courses/1/pages/syllabus",
        },
      ],
    });
    const pagesBefore = await student.query(api.pages.listByCourse, { courseCanvasId: 1 });
    expect(pagesBefore.map((p) => p.url)).toEqual(["syllabus", "resources"]);

    // Announcements and discussions must ignore partial discussionSummaries when compact-v1 is off.
    const anns = await student.query(api.discussions.announcements, { courseCanvasId: 1 });
    expect(anns.map((a) => a.canvasId).sort()).toEqual([20, 21]);
    const topics = await student.query(api.discussions.listByCourse, { courseCanvasId: 1 });
    expect(topics.map((d) => d.canvasId).sort()).toEqual([20, 21]);

    // After page backfill, pageSummariesReady is marked true and both pages remain intact.
    const step = await t.mutation(internal.listMigration.backfillCoursePages, {
      userId,
      courseCanvasId: 1,
      cursor: null,
    });
    expect(step.done).toBe(true);
    const pagesAfter = await student.query(api.pages.listByCourse, { courseCanvasId: 1 });
    expect(pagesAfter.map((p) => p.url)).toEqual(["syllabus", "resources"]);
  });

  it("handles >1024 manifest rows without hitting Convex's 1024-key object limit", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.syncStore.upsertCourses, {
      userId,
      courses: [{ canvasId: 1, name: "Big Course", courseCode: "BIG", enrollmentState: "active" }],
    });
    const files = Array.from({ length: 1100 }, (_, i) => ({
      canvasId: 10_000 + i,
      displayName: `file-${i}.pdf`,
      filename: `file-${i}.pdf`,
      contentType: "application/pdf",
      size: 100,
      url: `https://canvas.wisc.edu/files/${10_000 + i}`,
    }));
    await t.mutation(internal.storeContent.upsertFiles, {
      userId,
      courseCanvasId: 1,
      rows: files,
      prune: true,
    });
    // Replaying the exact same 1100 rows hits the sharded manifest fast path cleanly.
    await t.mutation(internal.storeContent.upsertFiles, {
      userId,
      courseCanvasId: 1,
      rows: files,
      prune: true,
    });
    const count = await t.run(async (ctx) =>
      (
        await ctx.db
          .query("files")
          .withIndex("by_user_course", (q) => q.eq("userId", userId).eq("courseCanvasId", 1))
          .collect()
      ).length,
    );
    expect(count).toBe(1100);
  });

  it("invalidates ICS ETag on todo edits, course pref changes, and Canvas calendar event syncs", async () => {
    const t = convexTest(schema, modules);
    const student = t.withIdentity({ subject: userId });
    await t.mutation(internal.syncStore.upsertCourses, {
      userId,
      courses: [{ canvasId: 1, name: "CS 537", courseCode: "CS 537", enrollmentState: "active" }],
    });
    const secret = await student.mutation(api.prefs.regenerateIcs, {});
    const etag = async () => (await t.query(internal.prefs.icsMeta, { secret }))!.etag;

    const e0 = await etag();
    const todoId = await student.mutation(api.todos.createLocal, { title: "Study", plannedDay: "2026-12-10" });
    const e1 = await etag();
    expect(e1).not.toBe(e0);

    await student.mutation(api.todos.setDone, { ref: { kind: "local", todoId }, done: true });
    const e2 = await etag();
    expect(e2).not.toBe(e1);

    await student.mutation(api.courses.setPrefs, { courseCanvasId: 1, nickname: "OS" });
    const e3 = await etag();
    expect(e3).not.toBe(e2);

    await t.mutation(internal.syncStore.upsertCalendarEvents, {
      userId,
      events: [{ canvasId: 77, title: "Review", startAt: Date.now() + 3600_000 }],
    });
    const e4 = await etag();
    expect(e4).not.toBe(e3);
  });
});

describe("parser, markdown, link, and search edge cases", () => {
  it("keeps loose lists and indented continuations intact when splitting assistant markdown", () => {
    const md = "1. **Setup**\n\n    Install:\n\n    - run bun\n\n2. **Verify**\n\nDone.";
    expect(splitMarkdownBlocks(md)).toEqual([
      "1. **Setup**\n\n    Install:\n\n    - run bun\n\n2. **Verify**",
      "Done.",
    ]);
  });

  it("parses syllabus facts and instructors with leading &nbsp; and embedded newlines", () => {
    expect(parseSyllabusFacts("<p>&nbsp;Office Hours: Tue 2-4pm</p>")).toEqual({
      meets: undefined,
      location: undefined,
      officeHours: "Tue 2-4pm",
      textbook: undefined,
    });
    expect(parseSyllabusFacts("<p>Location: Room 1\nOffice hours: Tue 2-4pm</p>")).toEqual({
      meets: undefined,
      location: "Room 1",
      officeHours: "Tue 2-4pm",
      textbook: undefined,
    });
    const text = courseText("<p>&nbsp;Instructor: Bob Ray</p>", 1);
    expect(identifyInstructors(text, [{ name: "Bob Ray", role: "teacher" }])).toEqual([
      { name: "Bob Ray", role: "teacher" },
    ]);
  });

  it("decodes full HTML5 entities and preserves implicit-close separators in courseText", () => {
    expect(courseText("<p>Caf&eacute; &copy; 2026&hellip;</p>", 1)).toBe("Café © 2026…");
    expect(courseText("<ul><li>First<li>Second</ul>", 1)).toBe("First\nSecond");
    expect(courseText("<table><tr><td>A<td>B</table>", 1)).toBe("A | B |");
  });

  it("recognizes uppercase hosts and explicit :443 default ports in courseContentLinks", () => {
    const links = courseContentLinks(
      `<a href="HTTPS://CANVAS.WISC.EDU/courses/1/pages/intro">Intro</a>
       <a href="https://canvas.wisc.edu:443/courses/1/files/42/download">PDF</a>`,
      "https://canvas.wisc.edu/courses/1/pages/home",
      1,
    );
    expect([...links.pages]).toEqual(["intro"]);
    expect([...links.files]).toEqual([42]);
  });

  it("prefers higher per-term match over mid-word contiguous substring match", () => {
    const items = buildSearchItems([
      {
        kind: "page",
        canvasId: 1,
        courseCanvasId: 1,
        title: "Web Server Exam HW Syllabus",
        htmlUrl: "https://canvas.wisc.edu/courses/1/pages/1",
        folderPath: undefined,
      },
    ]);
    const hits = rankItems(items, "w s", Date.now());
    expect(hits).toHaveLength(1);
    expect(hits[0].score).toBe(2996);
  });
});
