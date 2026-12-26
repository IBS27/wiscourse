import { afterEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import { NIGHTLY_RETRY, syncPool } from "../convex/sync";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";

afterEach(() => {
  vi.restoreAllMocks();
});

it("spaces out nightly sync retries but keeps manual sync retries fast", async () => {
  const t = convexTest(schema, modules);
  const student = t.withIdentity({ subject: userId });
  const enqueue = vi.spyOn(syncPool, "enqueueAction").mockResolvedValue("work" as never);
  await t.run((ctx) => ctx.db.insert("canvasCredentials", {
    userId, instance: "canvas.wisc.edu", kind: "manual", accessTokenEncrypted: "x", status: "active",
  }));
  await t.mutation(internal.sync.dispatchFullSync, {});
  await student.mutation(api.sync.requestSync, {});
  expect(enqueue.mock.calls.map((call) => call[3])).toEqual([{ retry: NIGHTLY_RETRY }, undefined]);
});
