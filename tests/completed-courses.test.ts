import { afterEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { internal } from "../convex/_generated/api";
import { encryptSecret } from "../convex/lib/crypto";
import { skipsNightly } from "../convex/sync";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("refetches a long-finished course one night a week, and never skips one it may not have stored", async () => {
  const day = 86_400_000;
  const now = Date.UTC(2026, 11, 24, 9);
  const finished = { id: 501, endAt: now - 60 * day, synced: true };
  const week = Array.from({ length: 7 }, (_, i) => skipsNightly(finished, now + i * day));
  expect(week.filter((skipped) => !skipped)).toHaveLength(1);
  for (let i = 0; i < 7; i++) {
    const at = now + i * day;
    expect(skipsNightly({ ...finished, synced: false }, at)).toBe(false);
    expect(skipsNightly({ ...finished, endAt: undefined }, at)).toBe(false);
    expect(skipsNightly({ ...finished, endAt: at - 29 * day }, at)).toBe(false);
  }
});

it("nightly sync skips finished courses that manual sync still fetches", async () => {
  vi.useFakeTimers();
  const now = Date.UTC(2026, 11, 24, 9);
  vi.setSystemTime(now - 86_400_000);
  vi.stubEnv("CANVAS_ENCRYPTION_KEY", btoa(String.fromCharCode(...new Uint8Array(32).fill(7))));
  const t = convexTest(schema, modules);
  await t.mutation(internal.credentials.save, {
    userId, instance: "canvas.wisc.edu", canvasUserId: 1, canvasUserName: "Student",
    accessTokenEncrypted: await encryptSecret("test-token"),
  });
  // Each id is due one night in seven, so at least one of two neighbours is not due tonight.
  const id = [501, 502].find((c) => skipsNightly({ id: c, endAt: 0, synced: true }, now))!;
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    vi.setSystemTime(Date.now() + 1); // requests take time, so rows predate the sync's end
    const url = new URL(input);
    calls.push(url.pathname.replace("/api/v1", ""));
    const completed = url.pathname.endsWith("/courses") && url.searchParams.get("enrollment_state") === "completed";
    return Response.json(completed ? [{ id, name: "Old", end_at: "2026-05-10T00:00:00Z" }] : []);
  }));
  const fetched = async (args: { nightly?: boolean }) => {
    calls.length = 0;
    await t.action(internal.sync.fullSyncUser, { userId, ...args });
    return calls.includes(`/courses/${id}/assignments`);
  };
  expect(await fetched({ nightly: true })).toBe(true); // first sight of the course
  vi.setSystemTime(now);
  expect(await fetched({ nightly: true })).toBe(false);
  expect(await fetched({})).toBe(true);
});
