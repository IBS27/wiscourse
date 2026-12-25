import { expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { internal } from "../convex/_generated/api";
import { syncPageSummary } from "../convex/lib/projections";
import { identifyInstructors } from "../convex/lib/instructorEvidence";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";
const courseCanvasId = 1;
const roster = [
  { name: "Bob Ray", role: "teacher" as const },
  { name: "Ann Lee", role: "ta" as const },
];
const filler = `<p>${"x".repeat(20_000)}</p>`;

/** 30 pages of ~20 KB; only #5 (title match) and #20 (front page) are staff sources. */
async function seed(ready: boolean, staffFiller = filler) {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    const pages = [];
    for (let i = 0; i < 30; i++) {
      const id = await ctx.db.insert("pages", {
        userId,
        courseCanvasId,
        canvasId: 100 + i,
        syncedAt: 0,
        url: i === 5 ? "instructor-contact" : i === 9 ? "syllabus-draft" : `week-${i}`,
        title: i === 5 ? "Instructor contact" : i === 12 ? "Teaching team" : `Week ${i}`,
        body:
          i === 5
            ? `<p>Instructor: Bob Ray</p>${staffFiller}`
            : i === 20
              ? `<p>TAs: Ann Lee</p>${staffFiller}`
              : `<p>Instructor: Nobody Here ${i}</p>${filler}`,
        isFrontPage: i === 20,
        published: i !== 9,
        lockedForUser: i === 12,
        htmlUrl: `/pages/${i}`,
      });
      pages.push((await ctx.db.get(id))!);
    }
    // Another course's matching page must never leak in.
    await ctx.db.insert("pages", {
      userId,
      courseCanvasId: 2,
      canvasId: 999,
      syncedAt: 0,
      url: "syllabus",
      title: "Syllabus",
      body: "<p>Instructor: Other Course</p>",
      isFrontPage: true,
      published: true,
      htmlUrl: "/pages/other",
    });
    // Summaries are written newest-first so their index order differs from `pages`.
    for (const page of pages.reverse()) await syncPageSummary(ctx, page);
    await ctx.db.insert("courseHubMeta", {
      userId,
      courseCanvasId,
      active: true,
      recentFiles: [],
      ...(ready ? { pageSummariesReady: true } : {}),
    });
  });
  return t;
}

async function drain(t: Awaited<ReturnType<typeof seed>>) {
  const texts: string[] = [];
  let bytesRead = 0;
  let documentsRead = 0;
  let calls = 0;
  let cursor: string | null = null;
  do {
    const result: { text: string; cursor: string; done: boolean; bytes: number; docs: number } =
      await t.query(async (ctx) => {
        const page: { text: string; cursor: string; done: boolean } = await ctx.runQuery(
          internal.courseStaff.sources,
          { userId, courseCanvasId, cursor },
        );
        const metrics = await ctx.meta.getTransactionMetrics();
        return { ...page, bytes: metrics.bytesRead.used, docs: metrics.documentsRead.used };
      });
    texts.push(result.text);
    bytesRead += result.bytes;
    documentsRead += result.docs;
    cursor = result.done ? null : result.cursor;
    if (++calls > 50) throw new Error("sources never finished");
  } while (cursor !== null);
  // Same concatenation `courseStaff.refresh` performs.
  return { text: texts.map((text) => "\n" + text).join(""), bytesRead, documentsRead, calls };
}

it("returns the same staff sources from summaries as from full pages, reading far less", async () => {
  const fallback = await drain(await seed(false));
  const summarized = await drain(await seed(true));
  console.log("courseStaff.sources metrics", {
    fallback: { bytesRead: fallback.bytesRead, documentsRead: fallback.documentsRead, calls: fallback.calls },
    summariesReady: {
      bytesRead: summarized.bytesRead,
      documentsRead: summarized.documentsRead,
      calls: summarized.calls,
    },
  });

  expect(fallback.text).toContain("Instructor: Bob Ray");
  expect(fallback.text).toContain("TAs: Ann Lee");
  expect(fallback.text.indexOf("Bob Ray")).toBeLessThan(fallback.text.indexOf("Ann Lee"));
  expect(fallback.text).not.toContain("Nobody Here");
  expect(fallback.text).not.toContain("Other Course");
  expect(summarized.text).toBe(fallback.text);

  const instructors = identifyInstructors(fallback.text, roster);
  expect(instructors).toEqual([roster[0]]);
  expect(identifyInstructors(summarized.text, roster)).toEqual(instructors);

  expect(summarized.calls).toBe(1);
  expect(summarized.bytesRead).toBeLessThan(fallback.bytesRead / 5);
});

it("pages through oversized staff sources and skips summaries whose page is gone", async () => {
  const big = `<p>${"y".repeat(1_000_000)}</p>`;
  const fallback = await drain(await seed(false, big));
  const t = await seed(true, big);
  const summarized = await drain(t);
  expect(summarized.calls).toBeGreaterThan(1);
  // Call boundaries differ between the paths, so compare the non-empty lines in order.
  const lines = (text: string) => text.split("\n").filter(Boolean);
  expect(lines(summarized.text).map((l) => l.slice(0, 40))).toEqual(
    lines(fallback.text).map((l) => l.slice(0, 40)),
  );
  expect(Math.abs(summarized.text.length - fallback.text.length)).toBeLessThan(5);
  expect(summarized.text.indexOf("Bob Ray")).toBeLessThan(summarized.text.indexOf("Ann Lee"));

  await t.run(async (ctx) => {
    const front = await ctx.db
      .query("pages")
      .withIndex("by_user_canvasId", (q) => q.eq("userId", userId).eq("canvasId", 120))
      .unique();
    await ctx.db.delete(front!._id);
  });
  const stale = await drain(t);
  expect(stale.text).toContain("Bob Ray");
  expect(stale.text).not.toContain("Ann Lee");
});
