import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { encryptSecret } from "../convex/lib/crypto";
import { BUSY_RETRY_MS } from "../convex/submissions";
import { createMockCanvas, MOCK_INSTANCE, MOCK_UPLOAD_HOST, type MockCanvas } from "./helpers/mock-canvas";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";
const course = 501;
const essay = 7001; // text or URL
const report = 7002; // files, pdf only
const reflection = 7003; // text

let canvas: MockCanvas;
const realSetTimeout = globalThis.setTimeout;

async function until(condition: () => Promise<boolean>) {
  for (let i = 0; i < 400; i++) {
    if (await condition()) return;
    await vi.advanceTimersByTimeAsync(0);
    await new Promise((resolve) => realSetTimeout(resolve, 5));
  }
  throw new Error("condition not reached");
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 8, 30, 15));
  vi.stubEnv("CANVAS_ENCRYPTION_KEY", btoa(String.fromCharCode(...new Uint8Array(32).fill(7))));
  canvas = createMockCanvas();
  vi.stubGlobal("fetch", canvas.fetch);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function setup() {
  const t = convexTest(schema, modules);
  let tokens = 0;
  const connectAs = async (user: string) => t.mutation(internal.credentials.save, {
    userId: user, instance: MOCK_INSTANCE, canvasUserId: 1, canvasUserName: user,
    accessTokenEncrypted: await encryptSecret(`mock-token-${user}-${++tokens}`),
  });
  const seed = (user: string) => t.run(async (ctx) => {
    const base = { userId: user, courseCanvasId: course, syncedAt: 0, htmlUrl: `https://${MOCK_INSTANCE}/a`, dueAt: Date.now() + 86_400_000 };
    await ctx.db.insert("assignments", { ...base, canvasId: essay, name: "Essay", submissionTypes: ["online_text_entry", "online_url"] });
    await ctx.db.insert("assignments", { ...base, canvasId: report, name: "Report", submissionTypes: ["online_upload"], allowedExtensions: ["pdf"] });
    await ctx.db.insert("assignments", { ...base, canvasId: reflection, name: "Reflection", submissionTypes: ["online_text_entry"] });
  });
  await connectAs(userId);
  await seed(userId);
  const student = t.withIdentity({ subject: userId });
  const row = (id: Id<"submissionOutbox">) => t.run((ctx) => ctx.db.get(id));
  const drain = async () => {
    for (let i = 0; i < 100; i++) {
      await t.finishInProgressScheduledFunctions();
      if (vi.getTimerCount() === 0) return;
      vi.advanceTimersToNextTimer();
      await vi.advanceTimersByTimeAsync(0);
    }
    throw new Error("scheduled work did not settle");
  };
  const text = (clientKey: string, assignmentCanvasId = essay, as = student) =>
    as.mutation(api.submissions.submit, { clientKey, assignmentCanvasId, content: { kind: "text", text: "My essay\n\nSecond paragraph" }, confirmed: true });
  const post = (as: Pick<typeof student, "fetch"> | typeof t, blob: Blob) =>
    as.fetch("/submissions/upload", { method: "POST", headers: { "Content-Type": blob.type || "application/octet-stream" }, body: blob });
  const upload = async (as: typeof student, blob: Blob) => {
    const response = await post(as, blob);
    expect(response.status).toBe(200);
    return ((await response.json()) as { storageId: Id<"_storage"> }).storageId;
  };
  const credential = () => t.run((ctx) => ctx.db.query("canvasCredentials").withIndex("by_user", (q) => q.eq("userId", userId)).unique());
  return { t, student, row, drain, text, upload, post, seed, credential, connect: () => connectAs(userId), connectAs };
}

const posts = () => canvas.log.filter((r) => r.operation === "post");

it("queues a confirmed submission once and delivers it once", async () => {
  const { t, student, row, drain, text } = await setup();
  const id = await text("dialog-1");
  expect(await text("dialog-1")).toBe(id);
  await expect(text("dialog-2")).rejects.toThrow("already in progress");
  expect((await row(id))?.status).toBe("queued");

  await drain();
  expect(canvas.attempts(essay)).toHaveLength(1);
  expect(canvas.attempts(essay)[0].body).toBe("<p>My essay</p><p>Second paragraph</p>");
  expect(canvas.log.map((r) => r.operation)).toEqual(["check", "post"]);
  const done = await row(id);
  expect(done).toMatchObject({ status: "submitted", canvasAttempt: 1 });
  expect((await student.query(api.submissions.panel, { assignmentCanvasId: essay }))?.submittedAt).toBe(done?.canvasSubmittedAt);
  expect(await t.run((ctx) => ctx.db.query("todos").first())).toMatchObject({ canvasId: essay, doneBySubmission: true });

  await text("dialog-2");
  await drain();
  expect(canvas.attempts(essay)).toHaveLength(2);
});

it("refuses invalid, disallowed, or locked submissions before queuing", async () => {
  const { t, student, text, upload } = await setup();
  const submit = (content: Parameters<typeof student.mutation<typeof api.submissions.submit>>[1]["content"], assignmentCanvasId = essay) =>
    student.mutation(api.submissions.submit, { clientKey: crypto.randomUUID(), assignmentCanvasId, content, confirmed: true });
  await expect(submit({ kind: "url", url: "javascript:alert(1)" })).rejects.toThrow("http");
  await expect(submit({ kind: "text", text: "   " })).rejects.toThrow("Write something");
  await expect(submit({ kind: "text", text: "x" }, report)).rejects.toThrow("does not take");
  const storageId = await upload(student, new Blob(["x"]));
  await expect(submit({ kind: "file", files: [{ storageId, name: "notes.docx" }] }, report)).rejects.toThrow("does not accept");

  await t.run(async (ctx) => {
    const a = await ctx.db.query("assignments").withIndex("by_user_canvasId", (q) => q.eq("userId", userId).eq("canvasId", essay)).unique();
    await ctx.db.patch(a!._id, { lockAt: Date.now() - 1 });
  });
  await expect(text("late")).rejects.toThrow("closed");
  expect(await t.run((ctx) => ctx.db.query("submissionOutbox").collect())).toHaveLength(0);
});

it("accepts only files uploaded by the caller and frees storage after confirmation", async () => {
  const { t, student, row, drain, upload, post, seed, connectAs } = await setup();
  await connectAs("other");
  await seed("other");
  const other = t.withIdentity({ subject: "other" });
  const bytes = "%PDF-1 A's report";
  const attach = (as: typeof student, storageId: Id<"_storage">, clientKey: string) => as.mutation(api.submissions.submit, {
    clientKey, assignmentCanvasId: report, confirmed: true, content: { kind: "file", files: [{ storageId, name: "report.pdf" }] },
  });

  expect((await post(t, new Blob([bytes]))).status).toBe(401);
  const stray = await t.run((ctx) => ctx.storage.store(new Blob([bytes], { type: "application/pdf" })));
  const mine = await upload(student, new Blob([bytes], { type: "application/pdf" }));

  await expect(attach(other, stray, "b1")).rejects.toThrow("could not be verified");
  await expect(attach(other, mine, "b2")).rejects.toThrow("could not be verified");
  await expect(attach(student, stray, "a0")).rejects.toThrow("could not be verified");
  expect(canvas.log).toHaveLength(0);

  const id = await attach(student, mine, "a");
  await drain();
  expect((await row(id))?.status).toBe("submitted");
  expect(await t.run((ctx) => ctx.db.system.get(mine))).toBeNull();
  expect(await t.run((ctx) => ctx.db.system.get(stray))).not.toBeNull();
});

it("checks Canvas instead of resending when a reply is lost, retries throttling, and never auto-resends on timeout", async () => {
  const { student, row, drain, text } = await setup();
  canvas.fail("check", "serverError");
  canvas.fail("post", "rateLimit");
  canvas.fail("post", "acceptThenTimeout");
  const first = await text("lost-accepted");
  await drain();
  expect((await row(first))?.status).toBe("submitted");
  expect(posts()).toHaveLength(2);
  expect(canvas.attempts(essay)).toHaveLength(1);

  canvas.fail("post", "timeout");
  const second = await text("lost-unaccepted", reflection);
  await drain();
  expect(await row(second)).toMatchObject({ status: "unconfirmed", errorKind: "exhausted" });
  expect(canvas.attempts(reflection)).toHaveLength(0);

  await student.mutation(api.submissions.sendAgain, { id: second, confirmed: true });
  await expect(student.mutation(api.submissions.sendAgain, { id: second, confirmed: true })).rejects.toThrow("not waiting");
  await drain();
  expect((await row(second))?.status).toBe("submitted");
  expect(canvas.attempts(reflection)).toHaveLength(1);
});

it("requires confirmed Send again before replacing a conflicting Canvas attempt", async () => {
  const { student, row, drain, text } = await setup();
  canvas.fail("post", "rateLimit");
  const id = await text("conflict");
  await until(async () => (await row(id))?.status === "queued" && posts().length === 1);
  canvas.seed(essay, { submission_type: "online_text_entry", body: "<p>Typed straight into Canvas</p>", url: null, attachments: [] });
  await drain();
  expect(await row(id)).toMatchObject({ status: "unconfirmed", errorKind: "conflict" });

  await student.mutation(api.submissions.resume, { id });
  await drain();
  expect(await row(id)).toMatchObject({ status: "unconfirmed", errorKind: "conflict" });

  await student.mutation(api.submissions.sendAgain, { id, confirmed: true });
  await drain();
  expect(await row(id)).toMatchObject({ status: "submitted", canvasAttempt: 2 });
  expect(canvas.attempts(essay).map((a) => a.body)).toEqual(["<p>Typed straight into Canvas</p>", "<p>My essay</p><p>Second paragraph</p>"]);
});

it("invalidates the credential on 401 and ignores a late 401 from a replaced token", async () => {
  const { student, row, drain, text, connect, credential } = await setup();
  const held = canvas.gate("check");
  const first = await text("k1");
  await vi.advanceTimersByTimeAsync(0);
  await held.reached;
  await connect();
  canvas.fail("check", "unauthenticated");
  held.open();
  await drain();
  expect(await credential()).toMatchObject({ status: "active", revision: 2 });
  expect((await row(first))?.status).toBe("submitted");

  canvas.fail("check", "unauthenticated");
  const second = await text("k2");
  await drain();
  expect(await row(second)).toMatchObject({ status: "failed", errorKind: "reconnect" });
  expect((await credential())?.status).toBe("invalid");
  await expect(student.mutation(api.submissions.sendAgain, { id: second, confirmed: true })).rejects.toThrow("Reconnect");
});

it("recovers a dead attempt with a check, and ignores the dead action", async () => {
  const { t, row, drain, text } = await setup();
  canvas.fail("post", "acceptThenStall");
  const id = await text("k");
  vi.advanceTimersToNextTimer();
  while (posts().length === 0) await vi.advanceTimersByTimeAsync(0);
  expect((await row(id))?.status).toBe("sending");

  await t.mutation(internal.submissions.recover, { id, attempt: 1 });
  expect(await row(id)).toMatchObject({ status: "queued", checkOnly: true });
  canvas.releaseStalls();
  await drain();
  expect(await row(id)).toMatchObject({ status: "submitted", attempt: 2 });
  expect(posts()).toHaveLength(1);
  expect(canvas.attempts(essay)).toHaveLength(1);
});

it("keeps one Canvas request in flight per user across submissions and sync", async () => {
  const { t, row, drain, text, seed, connectAs } = await setup();
  await connectAs("other");
  await seed("other");
  const other = t.withIdentity({ subject: "other" });
  await t.run(async (ctx) => {
    const state = await ctx.db.query("syncState").withIndex("by_user", (q) => q.eq("userId", userId)).unique();
    await ctx.db.patch(state!._id, { tripwireSnapshot: "[]" });
  });

  const syncHeld = canvas.gate("tripwire");
  const sync = t.action(internal.sync.tripwireUser, { userId });
  await syncHeld.reached;
  const first = await text("first");
  await until(async () => (await row(first))?.nextAttemptAt !== undefined);
  expect(await row(first)).toMatchObject({ status: "queued", attempt: 0 });
  syncHeld.open();
  await sync;

  const checkHeld = canvas.gate("check");
  await vi.advanceTimersByTimeAsync(BUSY_RETRY_MS);
  await checkHeld.reached;
  const second = await text("second", reflection);
  await until(async () => (await row(second))?.nextAttemptAt !== undefined);
  const theirs = await text("theirs", essay, other);
  await until(async () => (await row(theirs))?.status === "submitted");

  checkHeld.open();
  await drain();
  expect((await row(first))?.status).toBe("submitted");
  expect((await row(second))?.status).toBe("submitted");
  expect(Math.max(...canvas.peakInFlightPerToken())).toBe(1);
  expect(canvas.peakInFlight()).toBe(2);
});

it("sends waiting submissions as soon as a sync releases Canvas, and keeps retry delays", async () => {
  const { t, row, drain, text } = await setup();
  const lease = (await t.mutation(internal.syncStore.claimSync, { userId, full: false }))!;
  const started = Date.now();
  const first = await text("first");
  const second = await text("second", reflection);
  await until(async () => (await row(second))?.nextAttemptAt !== undefined && (await row(first))?.nextAttemptAt !== undefined);
  // Dismissed while it waits: the release must leave it alone.
  await t.run((ctx) => ctx.db.patch(second, { dismissed: true }));
  await t.mutation(internal.syncStore.releaseSync, { userId, lease });
  await until(async () => {
    await vi.advanceTimersByTimeAsync(1);
    return (await row(first))?.status === "submitted";
  });
  expect(Date.now() - started).toBeLessThan(BUSY_RETRY_MS);
  expect(await row(second)).toMatchObject({ status: "queued", attempt: 0 });
  await drain();
  expect(posts()).toHaveLength(1);
});

it("waits its full retry delay after taking over a lease whose holder died", async () => {
  const { t, row, text } = await setup();
  await t.mutation(internal.syncStore.claimSync, { userId, full: false });
  const id = await text("k");
  await until(async () => (await row(id))?.nextAttemptAt !== undefined);
  const syncState = () => t.run((ctx) => ctx.db.query("syncState").withIndex("by_user", (q) => q.eq("userId", userId)).unique());
  expect((await syncState())?.leaseWaiters).toEqual([id]);
  await t.run(async (ctx) => {
    const state = await ctx.db.query("syncState").withIndex("by_user", (q) => q.eq("userId", userId)).unique();
    await ctx.db.patch(state!._id, { syncLeaseStartedAt: 0 });
  });
  canvas.fail("check", "serverError");
  await vi.advanceTimersByTimeAsync(BUSY_RETRY_MS);
  await until(async () => (await row(id))?.attempt === 1 && (await row(id))?.status === "queued");
  expect((await syncState())?.leaseWaiters).toBeUndefined();
  expect((await row(id))!.nextAttemptAt).toBeGreaterThan(Date.now());
});

it("uploads files without leaking the Canvas token to the upload host and confirms only on Canvas", async () => {
  const { t, student, row, drain, upload, credential } = await setup();
  const a = await upload(student, new Blob(["%PDF-1 a"], { type: "application/pdf" }));
  canvas.fail("upload", "tooManyRequests");
  const id = await student.mutation(api.submissions.submit, {
    clientKey: "files", assignmentCanvasId: report, confirmed: true,
    content: { kind: "file", files: [{ storageId: a, name: "part1.pdf" }] },
  });
  await drain();
  expect((await row(id))?.status).toBe("submitted");
  expect(canvas.log.filter((r) => r.host === MOCK_UPLOAD_HOST).every((r) => !r.authorized)).toBe(true);
  expect(canvas.log.find((r) => r.operation === "confirm")).toMatchObject({ host: MOCK_INSTANCE, authorized: true });
  expect(await t.run((ctx) => ctx.db.system.get(a))).toBeNull();

  // An upload-host 403 fails the submission without invalidating the Canvas token.
  const b = await upload(student, new Blob(["%PDF-1 b"], { type: "application/pdf" }));
  canvas.fail("upload", "forbidden");
  const denied = await student.mutation(api.submissions.submit, {
    clientKey: "denied", assignmentCanvasId: report, confirmed: true,
    content: { kind: "file", files: [{ storageId: b, name: "part2.pdf" }] },
  });
  await drain();
  expect(await row(denied)).toMatchObject({ status: "failed", errorKind: "rejected" });
  expect((await credential())?.status).toBe("active");
});
