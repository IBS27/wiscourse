import { afterEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import { syncPool } from "../convex/sync";
import { ACTIVE_WINDOW_MS, DISPATCH_TICK_MS } from "../convex/lib/syncCadence";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";
const now = Date.UTC(2026, 8, 12, 17);
const MINUTE_MS = 60_000;

type Schedule = { dueAt: number; activeUntil?: number; lastDispatchedAt?: number };

/** A connected user, optionally already in the tripwire queue. Probes are counted, not run. */
async function setup(schedule?: Schedule) {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const probes = vi.spyOn(syncPool, "enqueueAction").mockResolvedValue("job" as never);
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("canvasCredentials", {
      userId, instance: "canvas.wisc.edu", kind: "manual", accessTokenEncrypted: "x", status: "active",
    });
    if (schedule) await ctx.db.insert("syncSchedule", { userId, ...schedule });
  });
  const student = t.withIdentity({ subject: userId });
  const scheduled = () => t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
  /** Runs what the scheduler holds for this instant. The cron is never run. */
  const settle = async () => {
    vi.advanceTimersByTime(0);
    await t.finishInProgressScheduledFunctions();
  };
  const row = () => t.run((ctx) => ctx.db.query("syncSchedule").first());
  return { t, student, probes, scheduled, settle, row };
}

/** Idle for an hour: next probe is some minutes out, last one a few minutes back. */
const idle: Schedule = {
  dueAt: now + 9 * MINUTE_MS,
  activeUntil: now - 60 * MINUTE_MS,
  lastDispatchedAt: now - 5 * MINUTE_MS,
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("probes a user back from idle at once, without waiting for the cron tick", async () => {
  const { student, probes, scheduled, settle, row } = await setup(idle);
  await student.mutation(api.syncSchedule.heartbeat, {});
  const jobs = await scheduled();
  // Without this job the probe waits for the cron: up to DISPATCH_TICK_MS.
  expect(DISPATCH_TICK_MS).toBe(120_000);
  expect(jobs.map((job) => job.scheduledTime - now)).toEqual([0]);
  await settle();
  expect(probes).toHaveBeenCalledTimes(1);
  expect(probes.mock.calls[0][2]).toEqual({ userId });
  // Back on the two-minute tier.
  expect(await row()).toMatchObject({ lastDispatchedAt: now, dueAt: now + MINUTE_MS, activeUntil: now + ACTIVE_WINDOW_MS });
});

it("probes at once on the first heartbeat of an account missing from the queue", async () => {
  const { student, probes, scheduled, settle } = await setup();
  await student.mutation(api.syncSchedule.heartbeat, {});
  expect((await scheduled()).map((job) => job.scheduledTime - now)).toEqual([0]);
  await settle();
  expect(probes).toHaveBeenCalledTimes(1);
});

it("schedules nothing for a heartbeat from a user who is already active", async () => {
  const { student, probes, scheduled, settle } = await setup({
    dueAt: now + MINUTE_MS, activeUntil: now + 3 * MINUTE_MS, lastDispatchedAt: now - MINUTE_MS,
  });
  await student.mutation(api.syncSchedule.heartbeat, {});
  expect(await scheduled()).toEqual([]);
  await settle();
  expect(probes).not.toHaveBeenCalled();
});

it("schedules nothing when the user was probed within the last minute", async () => {
  const { student, probes, scheduled, row } = await setup({ ...idle, lastDispatchedAt: now - 30_000 });
  await student.mutation(api.syncSchedule.heartbeat, {});
  expect(await scheduled()).toEqual([]);
  expect(probes).not.toHaveBeenCalled();
  expect((await row())?.dueAt).toBe(now + 30_000);
});

it("kicks once per lapse of the active window, however often the client beats", async () => {
  const { student, probes, scheduled, settle } = await setup(idle);
  for (let i = 0; i < 5; i += 1) await student.mutation(api.syncSchedule.heartbeat, {});
  expect(await scheduled()).toHaveLength(1);
  await settle();
  for (let elapsed = MINUTE_MS; elapsed < ACTIVE_WINDOW_MS; elapsed += MINUTE_MS) {
    vi.setSystemTime(now + elapsed);
    await student.mutation(api.syncSchedule.heartbeat, {});
  }
  expect(await scheduled()).toHaveLength(1);
  expect(probes).toHaveBeenCalledTimes(1);
});

it("enqueues one probe when the cron tick and the kick land together", async () => {
  const kickFirst = await setup(idle);
  await kickFirst.student.mutation(api.syncSchedule.heartbeat, {});
  await kickFirst.settle();
  await kickFirst.t.mutation(internal.sync.dispatchTripwire, {});
  expect(kickFirst.probes).toHaveBeenCalledTimes(1);
  vi.restoreAllMocks();

  const cronFirst = await setup(idle);
  await cronFirst.student.mutation(api.syncSchedule.heartbeat, {});
  await cronFirst.t.mutation(internal.sync.dispatchTripwire, {});
  await cronFirst.settle();
  expect(cronFirst.probes).toHaveBeenCalledTimes(1);
});

it("respects the background sync kill switch", async () => {
  vi.stubEnv("WISCOURSE_BACKGROUND_SYNC", "false");
  const { student, probes, settle } = await setup(idle);
  await student.mutation(api.syncSchedule.heartbeat, {});
  await settle();
  expect(probes).not.toHaveBeenCalled();
});
