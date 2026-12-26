import { afterEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import type { Doc } from "../convex/_generated/dataModel";
import type { ActionCtx } from "../convex/_generated/server";

const mock = vi.hoisted(() => ({ get: vi.fn(), sessions: vi.fn(), readPdf: vi.fn() }));
vi.mock("../convex/lib/coursePdf", () => ({ readCoursePdf: mock.readPdf }));
vi.mock("../convex/credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../convex/credentials")>()),
  getCanvasClient: async (ctx: ActionCtx, userId: string) => {
    mock.sessions(userId);
    const credential = await ctx.runQuery(internal.credentials.getForUser, { userId });
    return {
      client: { get: mock.get },
      identity: credential && { credentialId: credential._id, revision: credential.revision ?? 0 },
    };
  },
}));
const modules = import.meta.glob("../convex/**/*.{ts,js}");
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  mock.get.mockReset();
  mock.sessions.mockReset();
  mock.readPdf.mockReset();
});

type Convex = ReturnType<typeof convexTest>;

async function addUser(t: Convex, userId: string, file: Partial<Doc<"files">> | null = {}) {
  await t.run(async (ctx) => {
    await ctx.db.insert("canvasCredentials", {
      userId, instance: "canvas.wisc.edu", kind: "manual", accessTokenEncrypted: "unused", status: "active",
    });
    if (file === null) return;
    await ctx.db.insert("files", {
      userId, courseCanvasId: 1, canvasId: 10, displayName: "Lecture", filename: "lecture.pdf",
      contentType: "application/pdf", size: 20, url: "https://example.com/file", updatedAt: 1000, syncedAt: 0, ...file,
    });
  });
}

function canvasFile(size = 20, updatedAt = "1970-01-01T00:00:01Z") {
  mock.get.mockResolvedValue({
    id: 10, url: "https://example.com/file", "content-type": "application/pdf",
    size, filename: "lecture.pdf", display_name: "Lecture", updated_at: updatedAt,
  });
}

async function setup() {
  const t = convexTest(schema, modules);
  await addUser(t, "student");
  canvasFile();
  return t;
}

function stubPdf(body = "%PDF-1.7\ncontent") {
  const fetch = vi.fn(async () => new Response(body, { headers: { "Content-Disposition": "attachment" } }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

async function view(t: Convex, subject: string) {
  const result = await t.withIdentity({ subject }).action(api.filePreview.pdf, { fileCanvasId: 10 });
  if (result.status !== "ready") throw new Error(result.status);
  return result.url;
}

const entries = (t: Convex) => t.run((ctx) => ctx.db.query("pdfPreviews").collect());
const blobs = (t: Convex) => t.run((ctx) => ctx.db.system.query("_storage").collect());

it("shares cached PDFs across authorized users and denies stranger, locked, and anonymous access", async () => {
  const t = await setup();
  await addUser(t, "classmate");
  await addUser(t, "stranger", null);
  await addUser(t, "locked", { lockedForUser: true });
  const fetch = stubPdf();

  const url = await view(t, "student");
  expect(await view(t, "classmate")).toBe(url);
  expect(fetch).toHaveBeenCalledTimes(1);

  const pdfUrl = (subject: string) => t.withIdentity({ subject }).query(api.pdfCache.pdfUrl, { fileCanvasId: 10 });
  expect(await pdfUrl("student")).toEqual({ url, size: 20, updatedAt: 1000 });
  expect(await t.query(api.pdfCache.pdfUrl, { fileCanvasId: 10 })).toBeNull();
  expect(await pdfUrl("stranger")).toBeNull();
  expect(await pdfUrl("locked")).toBeNull();
});

it("rejects login HTML and refuses caching bytes read before a reconnect to another instance", async () => {
  const t = await setup();
  stubPdf("<html>Login</html>");
  await expect(view(t, "student")).rejects.toThrow("not a PDF");
  expect(await entries(t)).toHaveLength(0);

  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      const row = (await t.query(internal.credentials.getForUser, { userId: "student" }))!;
      await t.run((ctx) => ctx.db.patch(row._id, { instance: "evil.example", revision: 1 }));
      return new Response("%PDF-1.7\nold host");
    }),
  );
  await expect(view(t, "student")).rejects.toThrow("connection changed");
  expect(await entries(t)).toHaveLength(0);
  expect(await blobs(t)).toHaveLength(0);
});

it("replaces older versions, deduplicates concurrent stores, and evicts expired previews without leaking blobs", async () => {
  vi.useFakeTimers();
  const t = await setup();
  stubPdf();
  const first = await view(t, "student");
  const row = (await t.query(internal.credentials.getForUser, { userId: "student" }))!;
  const duplicateStorageId = await t.run((ctx) => ctx.storage.store(new Blob(["%PDF-1.7\n"])));
  expect(
    await t.mutation(internal.pdfCache.record, {
      userId: "student", credential: { credentialId: row._id, revision: 0 },
      fileCanvasId: 10, size: 20, updatedAt: 1000, storageId: duplicateStorageId,
    }),
  ).toBe(first);
  expect(await blobs(t)).toHaveLength(1);

  const [old] = await entries(t);
  canvasFile(30, "1970-01-01T00:00:02Z");
  stubPdf("%PDF-1.7\nnew content");
  await view(t, "student");
  expect(await entries(t)).toMatchObject([{ size: 30, updatedAt: 2000 }]);
  expect(await t.run((ctx) => ctx.db.system.get(old.storageId))).toBeNull();

  vi.advanceTimersByTime(46 * 24 * 60 * 60 * 1000);
  await t.mutation(internal.pdfCache.evict, {});
  expect(await entries(t)).toHaveLength(0);
  expect(await blobs(t)).toHaveLength(0);
});

it("parses a staff PDF once per file version, and retries one it could not read", async () => {
  const t = convexTest(schema, modules);
  await addUser(t, "student", { displayName: "Course Info.pdf" });
  const staffText = () => t.action(internal.filePreview.staffText, { userId: "student", courseCanvasId: 1 });

  mock.readPdf.mockRejectedValueOnce(new Error("unreadable"));
  expect(await staffText()).toBe("");
  mock.readPdf.mockResolvedValue({ text: "Instructor: Ada Lovelace", pages: 1 });
  expect(await staffText()).toBe("Instructor: Ada Lovelace");
  expect(await staffText()).toBe("Instructor: Ada Lovelace");
  expect(mock.readPdf).toHaveBeenCalledTimes(2);

  await t.run(async (ctx) => {
    const file = (await ctx.db.query("files").first())!;
    await ctx.db.patch(file._id, { updatedAt: 2000 });
  });
  mock.readPdf.mockResolvedValue({ text: "Instructor: Grace Hopper", pages: 1 });
  expect(await staffText()).toBe("Instructor: Grace Hopper");
  expect(mock.readPdf).toHaveBeenCalledTimes(3);
});
