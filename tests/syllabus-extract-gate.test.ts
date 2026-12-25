// Syllabus PDF extraction is a Node action: a full sync may only schedule it
// when a syllabus file's text is missing or stale.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { internal } from "../convex/_generated/api";
import { encryptSecret } from "../convex/lib/crypto";
import { sourceFingerprint } from "../convex/lib/courseSource";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";
const INSTANCE = "canvas.mock.invalid";

function canvasFile(i: number, name = `Lecture ${i}.pdf`) {
  return {
    id: 100 + i, folder_id: 1, display_name: name, filename: name.toLowerCase(),
    "content-type": "application/pdf", size: 50_000 + i,
    url: `https://${INSTANCE}/files/${100 + i}/download`,
    updated_at: "2026-09-01T00:00:00Z", modified_at: "2026-09-01T00:00:00Z",
    locked_for_user: false, hidden: false,
  };
}
const lectures = Array.from({ length: 39 }, (_, i) => canvasFile(i + 1));
let courseFiles = [canvasFile(0, "Syllabus.pdf"), ...lectures];

beforeEach(() => {
  courseFiles = [canvasFile(0, "Syllabus.pdf"), ...lectures];
  vi.stubEnv("CANVAS_ENCRYPTION_KEY", btoa(String.fromCharCode(...new Uint8Array(32).fill(7))));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const url = new URL(input);
      const path = url.pathname.replace("/api/v1", "");
      const active = url.searchParams.get("enrollment_state") === "active";
      if (path === "/courses") {
        return Response.json(active ? [{ id: 1, name: "Course", course_code: "CS", tabs: [], syllabus_body: "<p>Hi</p>" }] : []);
      }
      if (path === "/courses/1/files") return Response.json(courseFiles);
      // Every other course tab is disabled; cross-course listings are empty.
      return path.startsWith("/courses/") ? new Response("{}", { status: 404 }) : Response.json([]);
    }),
  );
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function setup() {
  const t = convexTest(schema, modules);
  await t.mutation(internal.credentials.save, {
    userId, instance: INSTANCE, canvasUserId: 1, canvasUserName: userId,
    accessTokenEncrypted: await encryptSecret("mock-token"),
  });
  // Each full sync: how many extraction jobs it scheduled, after letting them run.
  let seen = 0;
  const fullSync = async () => {
    await t.action(internal.sync.fullSyncUser, { userId });
    const jobs = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    const total = jobs.filter((job) => job.name === "courseDocuments:extractSyllabi").length;
    const scheduled = total - seen;
    seen = total;
    await t.finishAllScheduledFunctions(() => {});
    return scheduled;
  };
  const cacheSyllabus = async () => {
    const file = await t.run((ctx) =>
      ctx.db.query("files").withIndex("by_user_canvasId", (q) => q.eq("userId", userId).eq("canvasId", 100)).unique(),
    );
    await t.mutation(internal.courseSources.storeDocument, {
      userId, courseCanvasId: 1, fileCanvasId: 100,
      fingerprint: sourceFingerprint("files", file!)!, text: "Syllabus text ".repeat(2000), pages: 4,
    });
  };
  const replayReads = async () => {
    const stored = await t.run((ctx) => ctx.db.query("files").collect());
    const rows = stored.map((file) => {
      const { _id, _creationTime, userId: _user, courseCanvasId, syncedAt, ...row } = file;
      void [_id, _creationTime, _user, courseCanvasId, syncedAt];
      return row;
    });
    const metrics = await t.mutation(async (ctx) => {
      await ctx.runMutation(internal.storeContent.upsertFiles, { userId, courseCanvasId: 1, rows, prune: true });
      return await ctx.meta.getTransactionMetrics();
    });
    return { documents: metrics.documentsRead.used, written: metrics.documentsWritten.used };
  };
  return { t, fullSync, cacheSyllabus, replayReads };
}

it("schedules no extraction when every syllabus PDF is already extracted", async () => {
  const { fullSync, cacheSyllabus, replayReads } = await setup();
  // The first sync finds the new syllabus; the stub serves no PDF, so it stays pending.
  expect(await fullSync()).toBe(1);
  expect(await fullSync()).toBe(1);
  await cacheSyllabus();
  expect(await fullSync()).toBe(0);
  // Unchanged replay: the manifest plus the one cached-syllabus lookup, no file documents.
  expect(await replayReads()).toEqual({ documents: 2, written: 0 });
});

it("reads only the manifest on replay when no file is a syllabus", async () => {
  courseFiles = lectures;
  const { fullSync, replayReads } = await setup();
  expect(await fullSync()).toBe(0);
  expect(await replayReads()).toEqual({ documents: 1, written: 0 });
});

it("schedules exactly one extraction when a syllabus file changes", async () => {
  const { fullSync, cacheSyllabus } = await setup();
  await fullSync();
  await cacheSyllabus();
  expect(await fullSync()).toBe(0);
  courseFiles = [{ ...canvasFile(0, "Syllabus.pdf"), size: 60_000, updated_at: "2026-09-20T00:00:00Z" }, ...lectures];
  expect(await fullSync()).toBe(1);
});
