// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useListTime } from "../src/lib/list-queries";

const HOUR_MS = 60 * 60_000;

beforeEach(() => {
  vi.useFakeTimers();
  // Mid-bucket on purpose, so the 24 h span crosses the most boundaries.
  vi.setSystemTime(new Date("2026-01-15T10:07:00Z"));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// `todos.list` and `inbox.feed` are subscribed app-wide with this value as
// their `now` arg, so every distinct value is one more re-subscription (a
// server re-run plus a full re-download of both lists) per open tab.
it("re-subscribes the app-wide list queries at most 5 times per 24 h", () => {
  const { result } = renderHook(() => useListTime());
  const seen = new Set<number>([result.current]);

  for (let minute = 0; minute < 24 * 60; minute++) {
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    seen.add(result.current);
  }

  console.info(`distinct list \`now\` values over 24 h: ${seen.size}`);
  expect(seen.size).toBeLessThanOrEqual(5);
  // Floor-aligned to whole hours, and never ahead of the real clock.
  for (const value of seen) {
    expect(value % HOUR_MS).toBe(0);
    expect(value).toBeLessThanOrEqual(Date.now());
  }
});
