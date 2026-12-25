// @vitest-environment jsdom
import { describe, expect, it, beforeEach } from "vitest";
import { api } from "../convex/_generated/api";
import {
  forgetQuerySnapshots,
  resumeSnapshots,
  wipeForSignOut,
  QuerySnapshotStore,
  snapshotKeyFor,
} from "../src/lib/query-snapshots";

describe("query snapshot cache isolation", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("isolates snapshots per owner and wipes on sign-out or user switch", () => {
    const key = snapshotKeyFor(api.courses.list, {})!;
    expect(key).not.toBeNull();

    const storeA = new QuerySnapshotStore("user-A");
    storeA.set(key, [{ canvasId: 101, name: "CS 577" }]);
    storeA.flushNow();
    storeA.dispose();

    // Switching to user-B purges user-A's snapshot immediately.
    forgetQuerySnapshots("user-B");
    const storeB = new QuerySnapshotStore("user-B");
    expect(storeB.get(key)).toBeUndefined();
    storeB.set(key, [{ canvasId: 202, name: "MATH 340" }]);
    storeB.flushNow();

    // Disposed store cannot write stale values back after sign-out.
    storeB.dispose();
    forgetQuerySnapshots(null);
    storeB.set(key, [{ canvasId: 999, name: "LEAK" }]);
    storeB.flushNow();

    const afterSignOut = new QuerySnapshotStore("user-B");
    expect(afterSignOut.get(key)).toBeUndefined();
    afterSignOut.dispose();
  });

  it("keeps what a submission starts from out of saved data", () => {
    expect(snapshotKeyFor(api.todos.get, { ref: "x" })).toBeNull();
    expect(snapshotKeyFor(api.submissions.panel, { assignmentCanvasId: 1 })).toBeNull();
  });

  it("writes nothing back while a sign-out is in flight, and saves again if it fails", () => {
    const store = new QuerySnapshotStore("user-A");
    store.set(snapshotKeyFor(api.courses.list, {})!, [{ canvasId: 1 }]);
    wipeForSignOut();
    // Signing out navigates away while the app is still mounted.
    window.dispatchEvent(new Event("pagehide"));
    expect(window.localStorage.length).toBe(0);
    resumeSnapshots();
    window.dispatchEvent(new Event("pagehide"));
    expect(window.localStorage.length).toBe(1);
    store.dispose();
  });

  it("normalizes time-bucketed now args so reloads hit cached lists", () => {
    const k1 = snapshotKeyFor(api.todos.list, { now: 1_700_000_000_000 });
    const k2 = snapshotKeyFor(api.todos.list, { now: 1_700_009_000_000 });
    expect(k1).toBe(k2);
    expect(snapshotKeyFor(api.inbox.feed, { now: 1 })).toBe(
      snapshotKeyFor(api.inbox.feed, { now: 2 }),
    );
    // Queries outside the allowlist are never persisted.
    expect(snapshotKeyFor(api.credentials.status, {})).toBeNull();
  });
});
