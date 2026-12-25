import { afterEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { internal } from "../convex/_generated/api";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";

afterEach(() => {
  vi.useRealTimers();
});

it("ends the lease with an unchanged tripwire probe, keeps it for a changed one, and still runs a queued full sync", async () => {
  const t = convexTest(schema, modules);
  const claim = async () => (await t.mutation(internal.syncStore.claimSync, { userId, full: false }))!;
  const finish = (lease: number, snapshot: string) =>
    t.mutation(internal.syncStore.finishTripwire, { userId, lease, snapshot });
  const state = () => t.query(internal.syncStore.getSyncState, { userId });

  const first = await claim();
  expect(await finish(first, "a")).toBe(true);
  expect(await state()).toMatchObject({ status: "syncing", syncLeaseStartedAt: first, tripwireSnapshot: "a" });
  await t.mutation(internal.syncStore.releaseSync, { userId, lease: first });

  const second = await claim();
  expect(await finish(second, "a")).toBe(false);
  const ended = await state();
  expect(ended?.status).toBe("idle");
  expect(ended?.syncLeaseStartedAt).toBeUndefined();

  vi.useFakeTimers(); // keep the scheduled full sync from running
  const third = await claim();
  await t.mutation(internal.syncStore.claimSync, { userId, full: true });
  expect(await finish(third, "a")).toBe(false);
  expect((await state())?.syncFullRequested).toBeUndefined();
  const jobs = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
  expect(jobs.map((job) => job.name)).toEqual(["sync:enqueueFullSync"]);
});
