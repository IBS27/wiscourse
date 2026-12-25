import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import { getFunctionName } from "convex/server";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import crons from "../convex/crons";
import { syncPool } from "../convex/sync";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const start = Date.UTC(2026, 8, 12, 17);

let t: ReturnType<typeof convexTest<typeof schema.tables>>;
let probes: { userId: string; at: number }[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  t = convexTest(schema, modules);
  probes = [];
  vi.spyOn(syncPool, "enqueueAction").mockImplementation(async (_ctx, fn, args) => {
    if (getFunctionName(fn) === "sync:tripwireUser") {
      probes.push({ userId: (args as { userId: string }).userId, at: Date.now() });
    }
    return "job" as never;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const connect = (userId: string) => t.mutation(internal.credentials.save, {
  userId, instance: "canvas.example", canvasUserId: 1, canvasUserName: "Student", accessTokenEncrypted: "x",
});
const beat = (userId: string) => t.withIdentity({ subject: userId }).mutation(api.syncSchedule.heartbeat, {});
const dispatch = () => t.mutation(internal.sync.dispatchTripwire, {});
const wakes = () => t.run(async (ctx) => {
  const jobs = await ctx.db.system.query("_scheduled_functions").collect();
  const tripwires = jobs.filter((job) => job.name.startsWith("sync") && job.name.endsWith("dispatchTripwire"));
  const pending = tripwires.filter((job) => job.state.kind === "pending").map((job) => job.scheduledTime);
  return { pending, ran: tripwires.length - pending.length };
});
/** Rows and credentials as they were before wakes existed: due, but unscheduled. */
const insertWithoutWake = (userIds: string[]) => t.run(async (ctx) => {
  for (const userId of userIds) {
    await ctx.db.insert("canvasCredentials", {
      userId, instance: "canvas.example", kind: "manual", canvasUserId: 1, canvasUserName: "Student",
      accessTokenEncrypted: "x", status: "active",
    });
    await ctx.db.insert("syncSchedule", { userId, dueAt: Date.now() });
  }
});

const cronJob = crons.crons["canvas tripwire"]!.schedule;
if (cronJob.type !== "cron") throw new Error("the safety cron must run at fixed minutes");
const cronMinutes = cronJob.cron.split(" ")[0]!.split(",").map(Number);

/**
 * Moves time forward one minute at a time and returns how often the safety
 * cron ran. Wakes re-arm for as long as a user is connected, so
 * finishAllScheduledFunctions would never return.
 */
async function advance(ms: number, options: { cron?: boolean; everyMinute?: () => Promise<unknown> } = {}) {
  let cronRuns = 0;
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const boundary = (Math.floor(Date.now() / MINUTE) + 1) * MINUTE;
    await vi.advanceTimersByTimeAsync(Math.min(boundary, end) - Date.now());
    await t.finishInProgressScheduledFunctions();
    if (Date.now() !== boundary) continue;
    if (options.cron && cronMinutes.includes(new Date().getUTCMinutes())) {
      await dispatch();
      cronRuns += 1;
    }
    await options.everyMinute?.();
  }
  return cronRuns;
}
/** Minutes between consecutive probes of one user. */
const gaps = (userId: string) => {
  const times = probes.filter((probe) => probe.userId === userId).map((probe) => probe.at);
  return times.slice(1).map((at, i) => (at - times[i]!) / MINUTE);
};
const beatEvery5Minutes = (userId: string) => async () => {
  if (new Date().getUTCMinutes() % 5 === 0) await beat(userId);
};

it("probes an idle user every 14 minutes and an active one every 2, without the cron", async () => {
  await connect("idle");
  await connect("active");
  await beat("active");
  await advance(60 * MINUTE, { everyMinute: beatEvery5Minutes("active") });
  expect(gaps("idle")).toEqual([14, 14, 14, 14]);
  expect(new Set(gaps("active"))).toEqual(new Set([2]));
  expect(gaps("active").length).toBeGreaterThanOrEqual(27);
});

it("probes within a tick of a return from idle, with one extra wake", async () => {
  await connect("student");
  await advance(10.5 * MINUTE);
  expect(probes).toHaveLength(1);
  const returned = Date.now();
  await beat("student");
  await beat("student");
  expect((await wakes()).pending).toHaveLength(2);
  await advance(2 * MINUTE);
  expect(probes).toHaveLength(2);
  expect(probes[1]!.at - returned).toBeLessThanOrEqual(2 * MINUTE);
  // The wake left over from the idle cadence finds nothing and dies out.
  await advance(30 * MINUTE);
  expect((await wakes()).pending).toHaveLength(1);
});

it("adds no wake when a promoted probe stays on its tick", async () => {
  await connect("student");
  await advance(17 * MINUTE + 10_000);
  const [pending] = (await wakes()).pending;
  expect(pending! - Date.now()).toBeLessThan(2 * MINUTE);
  await beat("student");
  expect((await wakes()).pending).toEqual([pending]);
});

it("serves users due on the same tick with one wake", async () => {
  await advance(10_000);
  await connect("a");
  await advance(40_000);
  await connect("b");
  await advance(5 * MINUTE);
  expect(probes.map((probe) => probe.userId).sort()).toEqual(["a", "b"]);
  expect(probes[0]!.at).toBe(probes[1]!.at);
  expect((await wakes()).pending).toHaveLength(1);
});

it("dispatches a user once however many wakes land on the tick", async () => {
  await connect("student");
  const [tick] = (await wakes()).pending;
  await t.run(async (ctx) => {
    for (let i = 0; i < 3; i += 1) await ctx.scheduler.runAt(tick!, internal.sync.dispatchTripwire, {});
  });
  await advance(tick! - Date.now());
  expect((await wakes()).ran).toBe(4);
  expect(probes).toHaveLength(1);
  expect((await wakes()).pending).toHaveLength(1);
});

it("lets the wake of a disconnected user run out", async () => {
  await connect("student");
  await t.withIdentity({ subject: "student" }).mutation(api.credentials.disconnect, {});
  await advance(10 * MINUTE);
  expect(probes).toEqual([]);
  expect(await wakes()).toEqual({ pending: [], ran: 1 });
});

it("dispatches more than one batch, and wakes do not multiply across ticks", async () => {
  const users = Array.from({ length: 250 }, (_, i) => `student${i}`);
  await insertWithoutWake(users);
  await dispatch();
  await advance(MINUTE);
  expect(new Set(probes.map((probe) => probe.userId)).size).toBe(250);
  expect(probes).toHaveLength(250);
  for (let round = 2; round <= 4; round += 1) {
    await advance(14 * MINUTE);
    expect(probes).toHaveLength(250 * round);
    expect((await wakes()).pending).toHaveLength(3);
  }
});

it("schedules one wake per transaction for the nightly sync and the backfill", async () => {
  await insertWithoutWake(["a", "b", "c"]);
  const clear = () => t.run(async (ctx) => {
    for (const row of await ctx.db.query("syncSchedule").collect()) await ctx.db.delete(row._id);
  });
  await clear();
  await t.mutation(internal.sync.dispatchFullSync, {});
  expect((await wakes()).pending).toHaveLength(1);
  await clear();
  expect(await t.mutation(internal.syncSchedule.backfill, {})).toBe(3);
  expect((await wakes()).pending).toHaveLength(2);
  expect(await t.mutation(internal.syncSchedule.backfill, {})).toBe(0);
  expect((await wakes()).pending).toHaveLength(2);
});

it("resumes from the safety cron after the kill switch was on", async () => {
  await connect("student");
  vi.stubEnv("WISCOURSE_BACKGROUND_SYNC", "false");
  await advance(60 * MINUTE, { cron: true });
  expect(probes).toEqual([]);
  expect((await wakes()).pending).toEqual([]);
  vi.unstubAllEnvs();
  await advance(16 * MINUTE, { cron: true });
  expect(probes).toHaveLength(1);
  await advance(28 * MINUTE);
  expect(gaps("student")).toEqual([14, 14]);
});

it("recovers a row that has no wake, from an earlier deploy or a failed run", async () => {
  await insertWithoutWake(["student"]);
  await advance(10 * MINUTE);
  expect(probes).toEqual([]);
  await advance(6 * MINUTE, { cron: true });
  expect(probes).toHaveLength(1);

  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(syncPool.enqueueAction).mockRejectedValueOnce(new Error("failed run"));
  await advance(14 * MINUTE);
  expect(probes).toHaveLength(1);
  expect((await wakes()).pending).toEqual([]);
  await advance(16 * MINUTE, { cron: true });
  expect(probes.length).toBeGreaterThanOrEqual(2);
  expect((await wakes()).pending).toHaveLength(1);
});

// A fixed 2-minute cron ran the dispatcher 720 times a day in every case.
it.each([
  { who: "nobody", expected: 96 },
  { who: "one idle user", expected: 199 },
  // No saving here: the user is due on every tick, and the cron comes on top.
  { who: "one user active all day", expected: 817 },
])("runs the dispatcher $expected times a day for $who", async ({ who, expected }) => {
  if (who !== "nobody") await connect("student");
  const everyMinute = who.includes("active") ? beatEvery5Minutes("student") : undefined;
  if (everyMinute) await beat("student");
  const cronRuns = await advance(DAY, { cron: true, everyMinute });
  expect(cronRuns + (await wakes()).ran).toBe(expected);
  expect(probes.length).toBe(who === "nobody" ? 0 : everyMinute ? 720 : 103);
});
