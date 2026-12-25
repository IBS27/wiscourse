import { expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { internal } from "../convex/_generated/api";
import { syncPageSummary } from "../convex/lib/projections";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const scope = { userId: "student", courseCanvasId: 1 };

type PageOverrides = {
  title: string;
  body?: string;
  isFrontPage?: boolean;
  published?: boolean;
  lockedForUser?: boolean;
  contentUnavailable?: boolean;
};

/** Stores pages in the given order and their summaries in reverse. */
async function setup(overrides: PageOverrides[], ready = true) {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    const ids = [];
    for (const [i, page] of overrides.entries()) {
      ids.push(await ctx.db.insert("pages", {
        ...scope, canvasId: 100 + i, url: `p${i}`, htmlUrl: `/p${i}`, body: `<p>${page.title}</p>`,
        isFrontPage: false, published: true, contentUnavailable: false, syncedAt: 0, ...page,
      }));
    }
    for (const id of ids.reverse()) await syncPageSummary(ctx, (await ctx.db.get(id))!);
    await ctx.db.insert("courseHubMeta", {
      ...scope, active: true, recentFiles: [], ...(ready ? { pageSummariesReady: true } : {}),
    });
  });
  const setReady = (pageSummariesReady: boolean) => t.run(async (ctx) => {
    const meta = await ctx.db.query("courseHubMeta").first();
    await ctx.db.patch(meta!._id, { pageSummariesReady });
  });
  const next = (cursor: string | null) => t.query(async (ctx) => {
    const page = await ctx.runQuery(internal.courseStaff.sources, { ...scope, cursor });
    return { ...page, bytesRead: (await ctx.meta.getTransactionMetrics()).bytesRead.used };
  });
  /** Reads every batch, as `refresh` does. Blank lines between batches carry no evidence. */
  const read = async () => {
    const texts: string[] = [];
    let bytesRead = 0;
    let calls = 0;
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof next>> = await next(cursor);
      if (page.text) texts.push(page.text);
      bytesRead += page.bytesRead;
      calls++;
      cursor = page.done ? null : page.cursor;
    } while (cursor !== null);
    return { text: texts.join("\n"), bytesRead, calls };
  };
  return { t, setReady, next, read };
}

it("finds the staff pages of a large course without reading the other bodies", async () => {
  const { setReady, read } = await setup(
    Array.from({ length: 265 }, (_, i) => ({
      title: i === 200 ? "Syllabus" : `Lesson ${i}`,
      body: `<p>${"x".repeat(14_500)}</p>`,
    })),
  );
  const fast = await read();
  await setReady(false);
  const scan = await read();
  expect(fast.text).toBe(scan.text);
  expect(fast.calls).toBe(1);
  expect(scan.bytesRead).toBeGreaterThan(3_800_000);
  expect(fast.bytesRead).toBeLessThan(150_000);
});

it("returns the same text as the scan, in page creation order, over several batches", async () => {
  const { t, setReady, read } = await setup(
    Array.from({ length: 20 }, (_, i) => ({
      title: `Contact ${i}`,
      body: `<p>Instructor: Person ${String.fromCharCode(65 + i)}lice</p>`,
    })),
  );
  const [first] = await t.run((ctx) => ctx.db.query("pageSummaries").collect());
  expect(first.title).toBe("Contact 19");
  const fast = await read();
  await setReady(false);
  expect(fast.text).toBe((await read()).text);
  expect(fast.text.split("\n")).toHaveLength(20);
  expect(fast.calls).toBe(3);
});

it("scans the pages when the summaries are not complete", async () => {
  const { t, read } = await setup([{ title: "Syllabus" }, { title: "Teaching team" }], false);
  await t.run(async (ctx) => {
    await ctx.db.delete((await ctx.db.query("pageSummaries").first())!._id);
  });
  expect((await read()).text).toBe("Syllabus\nTeaching team");
});

it("includes the front page whatever its title and leaves out pages the student cannot open", async () => {
  const { setReady, read } = await setup([
    { title: "Welcome", isFrontPage: true },
    { title: "Lesson" },
    { title: "Syllabus locked", lockedForUser: true },
    { title: "Syllabus draft", published: false },
    { title: "Syllabus gone", contentUnavailable: true },
    { title: "Instructor" },
  ]);
  expect((await read()).text).toBe("Welcome\nInstructor");
  await setReady(false);
  expect((await read()).text).toBe("Welcome\nInstructor");
});

it("skips pages deleted or locked after their summary was read", async () => {
  const { t, next } = await setup(Array.from({ length: 11 }, (_, i) => ({ title: `Contact ${i}` })));
  const first = await next(null);
  expect(first.done).toBe(false);
  await t.run(async (ctx) => {
    const pages = await ctx.db.query("pages").collect();
    await ctx.db.delete(pages[8]._id);
    await ctx.db.patch(pages[9]._id, { lockedForUser: true });
  });
  expect(await next(first.cursor)).toMatchObject({ text: "Contact 10", done: true });
});
