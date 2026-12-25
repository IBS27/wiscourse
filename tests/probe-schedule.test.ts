import { afterEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import { syncPool } from "../convex/sync";
import {
  ACTIVE_WINDOW_MS, DISPATCH_TICK_MS, SYNC_DELAYED_MS, isSyncOverdue, nextTripwireAt,
} from "../convex/lib/syncCadence";
import { isSyncDelayed, toSyncInfo } from "../src/lib/sync-info";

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

/** Adds another connected user, active in the app and already due for a probe. */
async function addDueActiveUser(t: Awaited<ReturnType<typeof setup>>["t"], other: string, dueAt: number) {
  await t.run(async (ctx) => {
    await ctx.db.insert("canvasCredentials", {
      userId: other, instance: "canvas.wisc.edu", kind: "manual", accessTokenEncrypted: "x", status: "active",
    });
    await ctx.db.insert("syncSchedule", {
      userId: other, dueAt, activeUntil: now + ACTIVE_WINDOW_MS, lastDispatchedAt: dueAt - MINUTE_MS,
    });
  });
  return () =>
    t.run((ctx) => ctx.db.query("syncSchedule").withIndex("by_user", (q) => q.eq("userId", other)).unique());
}

it("probes only the returning user, leaving another due user to the cron", async () => {
  const { t, student, probes, settle } = await setup(idle);
  // Due 30 s ago: the whole dispatcher would probe this user too.
  const other = await addDueActiveUser(t, "other", now - 30_000);
  const before = await other();
  await student.mutation(api.syncSchedule.heartbeat, {});
  await settle();
  expect(probes.mock.calls.map((call) => call[2])).toEqual([{ userId }]);
  expect(await other()).toEqual(before);
  // The cron still picks the other user up on its own tick.
  await t.mutation(internal.sync.dispatchTripwire, {});
  expect(probes.mock.calls.map((call) => call[2])).toEqual([{ userId }, { userId: "other" }]);
});

it("keeps an active user at one probe per cron tick while other users return", async () => {
  // Cron ticks at 0, 2 and 4 min; two other users return from idle at 1.2
  // and 2.5 min. The active user is probed by the three ticks only. When the
  // kick ran the whole dispatcher, the 1.2 and 2.5 min kicks probed them too
  // and pushed the 2 min tick's probe out: four probes, off the cron's phase.
  const { t, probes, settle } = await setup({
    dueAt: now, activeUntil: now + 2 * ACTIVE_WINDOW_MS, lastDispatchedAt: now - 2 * MINUTE_MS,
  });
  for (const returning of ["back1", "back2"]) {
    await t.run(async (ctx) => {
      await ctx.db.insert("canvasCredentials", {
        userId: returning, instance: "canvas.wisc.edu", kind: "manual", accessTokenEncrypted: "x", status: "active",
      });
      await ctx.db.insert("syncSchedule", { userId: returning, ...idle });
    });
  }
  const cron = () => t.mutation(internal.sync.dispatchTripwire, {});
  const comeBack = async (who: string) => {
    await t.withIdentity({ subject: who }).mutation(api.syncSchedule.heartbeat, {});
    await settle();
  };
  await cron();
  vi.setSystemTime(now + 1.2 * MINUTE_MS);
  await comeBack("back1");
  vi.setSystemTime(now + 2 * MINUTE_MS);
  await cron();
  vi.setSystemTime(now + 2.5 * MINUTE_MS);
  await comeBack("back2");
  vi.setSystemTime(now + 4 * MINUTE_MS);
  await cron();
  const probed = (who: string) => probes.mock.calls.filter((call) => (call[2] as { userId: string }).userId === who).length;
  expect(probed(userId)).toBe(3);
});

const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Runs every cron tick of one day and counts the probes dispatched for the user. */
async function probesPerDay(lastActiveAgo: number | undefined, createdAgo = 0) {
  vi.useFakeTimers();
  vi.setSystemTime(now - createdAgo);
  const probes = vi.spyOn(syncPool, "enqueueAction").mockResolvedValue("job" as never);
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("canvasCredentials", {
      userId, instance: "canvas.wisc.edu", kind: "manual", accessTokenEncrypted: "x", status: "active",
    });
    await ctx.db.insert("syncSchedule", {
      userId, dueAt: now, activeUntil: lastActiveAgo === undefined ? undefined : now - lastActiveAgo,
    });
  });
  for (let elapsed = 0; elapsed < DAY_MS; elapsed += DISPATCH_TICK_MS) {
    vi.setSystemTime(now + elapsed);
    await t.mutation(internal.sync.dispatchTripwire, {});
  }
  const count = probes.mock.calls.length;
  vi.restoreAllMocks();
  return count;
}

it("probes a user who has stopped opening the app less often, and never stops", async () => {
  const perDay = {
    // Stays inside the first day of idleness for the whole simulated day.
    activeWindowJustLapsed: await probesPerDay(0),
    idleTwoDays: await probesPerDay(2 * DAY_MS),
    idleEightDays: await probesPerDay(8 * DAY_MS),
    // Backfilled rows have no activeUntil: the row's age stands in for it.
    backfilledToday: await probesPerDay(undefined, MINUTE_MS),
    backfilledLastMonth: await probesPerDay(undefined, 30 * DAY_MS),
  };
  expect(perDay).toEqual({
    activeWindowJustLapsed: 103,
    idleTwoDays: 24,
    idleEightDays: 4,
    backfilledToday: 103,
    backfilledLastMonth: 4,
  });
});

it("brings a long-idle user straight back to the two-minute tier", async () => {
  const { t, student, probes, settle, row } = await setup({
    dueAt: now + 5 * HOUR_MS, activeUntil: now - 8 * DAY_MS, lastDispatchedAt: now - HOUR_MS,
  });
  await student.mutation(api.syncSchedule.heartbeat, {});
  await settle();
  expect(probes).toHaveBeenCalledTimes(1);
  expect((await row())?.dueAt).toBe(now + MINUTE_MS);
  for (let elapsed = DISPATCH_TICK_MS; elapsed <= 6 * MINUTE_MS; elapsed += DISPATCH_TICK_MS) {
    vi.setSystemTime(now + elapsed);
    await t.mutation(internal.sync.dispatchTripwire, {});
  }
  expect(probes).toHaveBeenCalledTimes(4);
});

it("picks the probe period from how long ago the user was last active", () => {
  const period = (idleFor: number) => nextTripwireAt(now, now - idleFor) - now + DISPATCH_TICK_MS / 2;
  expect(period(-MINUTE_MS)).toBe(2 * MINUTE_MS);
  // Idle probes land on the last tick inside fifteen minutes.
  expect(period(0)).toBe(14 * MINUTE_MS);
  expect(period(DAY_MS)).toBe(14 * MINUTE_MS);
  expect(period(DAY_MS + 1)).toBe(HOUR_MS);
  expect(period(7 * DAY_MS)).toBe(HOUR_MS);
  expect(period(7 * DAY_MS + 1)).toBe(6 * HOUR_MS);
  expect(period(365 * DAY_MS)).toBe(6 * HOUR_MS);
});

// "Sync delayed" on the status line, as the client derives it.

/** A probe landing: what tripwireUser records when Canvas answers. */
const landProbe = (t: Awaited<ReturnType<typeof setup>>["t"]) =>
  t.mutation(internal.syncStore.recordSyncResult, { userId, kind: "tripwire" });

/** What the status line shows for the user at the current fake time. */
async function delayed(student: Awaited<ReturnType<typeof setup>>["student"]) {
  const info = toSyncInfo(await student.query(api.credentials.status, {}));
  return isSyncDelayed(info!, Date.now());
}

/**
 * A tab left open and untouched: every cron tick runs for `duration` and each
 * dispatched probe lands. Returns how many ticks showed "Sync delayed", and
 * how many would have under the single 20-minute threshold.
 */
async function delayedTicks(lastActiveAgo: number, duration: number) {
  const { t, student, probes } = await setup({ dueAt: now, activeUntil: now - lastActiveAgo });
  let lastSyncedAt = 0;
  const ticks = { total: 0, delayed: 0, delayedAtTwentyMinutes: 0 };
  for (let elapsed = 0; elapsed < duration; elapsed += DISPATCH_TICK_MS) {
    vi.setSystemTime(now + elapsed);
    // Judged just before the tick's probe lands, when the last sync is oldest.
    if (elapsed > 0) {
      ticks.total += 1;
      if (await delayed(student)) ticks.delayed += 1;
      if (Date.now() - lastSyncedAt > SYNC_DELAYED_MS) ticks.delayedAtTwentyMinutes += 1;
    }
    const before = probes.mock.calls.length;
    await t.mutation(internal.sync.dispatchTripwire, {});
    if (probes.mock.calls.length > before) {
      await landProbe(t);
      lastSyncedAt = Date.now();
    }
  }
  vi.restoreAllMocks();
  return ticks;
}

it("does not call sync delayed for an untouched tab probed on a dormant tier", async () => {
  expect(await delayedTicks(2 * DAY_MS, DAY_MS)).toEqual({ total: 719, delayed: 0, delayedAtTwentyMinutes: 479 });
  expect(await delayedTicks(8 * DAY_MS, DAY_MS)).toEqual({ total: 719, delayed: 0, delayedAtTwentyMinutes: 679 });
  // The fifteen-minute tier never was flagged.
  expect(await delayedTicks(HOUR_MS, 6 * HOUR_MS)).toEqual({ total: 179, delayed: 0, delayedAtTwentyMinutes: 0 });
});

it("calls sync delayed once a probe is overdue for its tier", async () => {
  const overdueAfter = async (lastActiveAgo: number) => {
    const { t, student } = await setup({ dueAt: now, activeUntil: now - lastActiveAgo });
    await t.mutation(internal.sync.dispatchTripwire, {});
    await landProbe(t);
    // No probe lands from here on. Find the first minute it is reported.
    for (let minutes = 1; ; minutes += 1) {
      vi.setSystemTime(now + minutes * MINUTE_MS);
      if (await delayed(student)) {
        vi.restoreAllMocks();
        return minutes - 1;
      }
    }
  };
  expect({
    active: await overdueAfter(-5 * MINUTE_MS),
    idle: await overdueAfter(HOUR_MS),
    idleTwoDays: await overdueAfter(2 * DAY_MS),
    idleEightDays: await overdueAfter(8 * DAY_MS),
  }).toEqual({ active: 20, idle: 20, idleTwoDays: 65, idleEightDays: 6 * 60 + 5 });
});

it("does not call sync delayed for a user back from a dormant tier while the probe is in flight", async () => {
  const { t, student, settle } = await setup({
    dueAt: now + 3 * HOUR_MS, activeUntil: now - 8 * DAY_MS, lastDispatchedAt: now - 3 * HOUR_MS,
  });
  await t.run(async (ctx) => {
    await ctx.db.insert("syncState", {
      userId, status: "idle", lastTripwireAt: now - 3 * HOUR_MS, scheduleActiveUntil: now - 8 * DAY_MS,
    });
  });
  // Three hours old on a six-hour tier: on time.
  expect(await delayed(student)).toBe(false);
  await student.mutation(api.syncSchedule.heartbeat, {});
  // The row is back on the active tier and the last sync is still 3 h old.
  expect(await delayed(student)).toBe(false);
  await settle();
  expect(await delayed(student)).toBe(false);
  // The kicked probe never lands: reported on the active threshold, counted
  // from the return.
  vi.setSystemTime(now + SYNC_DELAYED_MS);
  expect(await delayed(student)).toBe(false);
  vi.setSystemTime(now + SYNC_DELAYED_MS + 1);
  expect(await delayed(student)).toBe(true);
  await landProbe(t);
  expect(await delayed(student)).toBe(false);
});

it("leaves the delayed threshold of active and fifteen-minute users alone", async () => {
  const state = () => t.run((ctx) => ctx.db.query("syncState").first());
  const { t, student, settle } = await setup(idle);
  await t.mutation(internal.sync.dispatchTripwire, {});
  await t.run(async (ctx) => {
    await ctx.db.insert("syncState", { userId, status: "idle", lastTripwireAt: now - SYNC_DELAYED_MS - 1 });
  });
  // A stuck sync stays reported when a user returns from the fifteen-minute
  // tier, and that heartbeat does not write syncState: no status re-run.
  expect(await delayed(student)).toBe(true);
  const before = await state();
  await student.mutation(api.syncSchedule.heartbeat, {});
  await settle();
  expect(await state()).toEqual(before);
  expect(await delayed(student)).toBe(true);
  // Probed while active: delayed after the same 20 minutes as before.
  await landProbe(t);
  expect((await state())?.scheduleActiveUntil).toBe(now + ACTIVE_WINDOW_MS);
  vi.setSystemTime(now + SYNC_DELAYED_MS);
  expect(await delayed(student)).toBe(false);
  vi.setSystemTime(now + SYNC_DELAYED_MS + 1);
  expect(await delayed(student)).toBe(true);
});

it("judges overdue by the tier's period plus the same slack", () => {
  const last = now - 10 * DAY_MS;
  const threshold = (activeUntil: number | undefined, at: number) =>
    [isSyncOverdue(at + 21 * MINUTE_MS - MINUTE_MS, at, activeUntil), isSyncOverdue(at + 20 * MINUTE_MS + 1, at, activeUntil)];
  // No copy yet (no probe since deploy): the old threshold.
  expect(threshold(undefined, last)).toEqual([false, true]);
  expect(threshold(last + MINUTE_MS, last)).toEqual([false, true]);
  expect(threshold(last - HOUR_MS, last)).toEqual([false, true]);
  expect(isSyncOverdue(now, now - 65 * MINUTE_MS, now - 2 * DAY_MS)).toBe(false);
  expect(isSyncOverdue(now, now - 65 * MINUTE_MS - 1, now - 2 * DAY_MS)).toBe(true);
  expect(isSyncOverdue(now, now - 365 * MINUTE_MS, now - 8 * DAY_MS)).toBe(false);
  expect(isSyncOverdue(now, now - 365 * MINUTE_MS - 1, now - 8 * DAY_MS)).toBe(true);
});
