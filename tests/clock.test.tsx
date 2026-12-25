// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { useSharedClock } from "../src/lib/clock";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Spin for `ms` of wall time so `Date.now()` advances during a render. */
function burn(ms: number) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // busy wait
  }
}

function renderCounting(intervalMs: number, active: boolean, burnMs = 2) {
  const seen: number[] = [];
  function Probe({ on }: { on: boolean }) {
    seen.push(useSharedClock(intervalMs, on));
    if (burnMs > 0) burn(burnMs);
    return null;
  }
  let error: unknown;
  let view: ReturnType<typeof render> | undefined;
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    view = render(<Probe on={active} />);
  } catch (e) {
    error = e;
  }
  consoleError.mockRestore();
  return { seen, error, view, Probe };
}

it("an inactive clock renders once instead of looping on a moving snapshot", () => {
  const before = Date.now();
  const { seen, error } = renderCounting(60_000, false);
  expect(error).toBeUndefined();
  expect(seen.length).toBeLessThanOrEqual(2);
  // Still a real, recent timestamp (callers feed it to `isThreadRunning`).
  expect(seen.at(-1)).toBeGreaterThan(before - 60_000);
  expect(seen.at(-1)).toBeLessThanOrEqual(Date.now());
});

it("a disabled interval (0) is stable and never zero", () => {
  for (const active of [false, true]) {
    const before = Date.now();
    const { seen, error } = renderCounting(0, active);
    expect(error).toBeUndefined();
    expect(seen.length).toBeLessThanOrEqual(2);
    expect(seen.at(-1)).toBeGreaterThan(before - 60_000);
    cleanup();
  }
});

it("an inactive clock arms no timer and starts ticking once activated", () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000_500);
  const { seen, view, Probe } = renderCounting(5_000, false, 0); // fake timers freeze performance.now
  expect(vi.getTimerCount()).toBe(0);
  const inactiveRenders = seen.length;
  act(() => void vi.advanceTimersByTime(20_000));
  expect(seen.length).toBe(inactiveRenders);

  view!.rerender(<Probe on />);
  expect(vi.getTimerCount()).toBe(1);
  const activated = seen.at(-1)!;
  expect(activated % 5_000).toBe(0);
  expect(Date.now() - activated).toBeLessThan(5_000);
  act(() => void vi.advanceTimersByTime(5_000));
  expect(seen.at(-1)).toBe(activated + 5_000);
});
