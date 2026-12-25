// @vitest-environment jsdom
// Long lists paint their first rows, then add the rest by themselves until the
// page holds every row, without ever dropping or remounting one on the way.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { memo, StrictMode } from "react";
import { firstRows, useGradualRows } from "../src/lib/gradual-rows";

/** Stands in for the browser's idle time: `idle()` runs what is waiting for it. */
const waiting = new Map<number, () => void>();
let nextId = 0;
const idle = () => act(() => { const [[id, step]] = waiting; waiting.delete(id); step(); });

const renders = new Map<number, number>();
const Row = memo(function Row({ id }: { id: number }) {
  renders.set(id, (renders.get(id) ?? 0) + 1);
  return <li>{id}</li>;
});
function List({ ids, open = 0 }: { ids: number[]; open?: number }) {
  const half = Math.ceil(ids.length / 2);
  const groups = [{ name: "a", items: ids.slice(0, half) }, { name: "b", items: ids.slice(half) }];
  return firstRows(groups, useGradualRows(ids.length, open)).map((group) => (
    <ul key={group.name} aria-label={`${group.items.length}`}>{group.rows.map((id) => <Row key={id} id={id} />)}</ul>
  ));
}
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
const nodes = () => [...document.querySelectorAll("li")];
const shown = () => nodes().map((node) => Number(node.textContent));

beforeEach(() => {
  vi.stubGlobal("requestIdleCallback", (step: () => void) => { waiting.set(++nextId, step); return nextId; });
  vi.stubGlobal("cancelIdleCallback", (id: number) => waiting.delete(id));
});
afterEach(() => {
  cleanup();
  waiting.clear();
  renders.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("paints the first rows, then fills in the rest by itself, rendering each row once", () => {
  render(<List ids={range(0, 500)} />);
  expect(shown()).toEqual(range(0, 60));
  const first = nodes();
  const sizes = [];
  while (waiting.size > 0) {
    expect(waiting.size).toBe(1);
    idle();
    sizes.push(nodes().length);
  }
  expect(sizes).toEqual([180, 300, 420, 500]);
  expect(shown()).toEqual(range(0, 500));
  expect(nodes().slice(0, 60)).toEqual(first);
  expect(new Set(renders.values())).toEqual(new Set([1]));
  expect([...document.querySelectorAll("ul")].map((ul) => ul.ariaLabel)).toEqual(["250", "250"]);
});

it("carries on through new results, filter changes and deep links", () => {
  const view = render(<List ids={range(0, 1000)} />);
  idle();
  const kept = nodes();
  expect(kept).toHaveLength(180);

  // The same result again, then a live one with 200 newer rows on top.
  view.rerender(<List ids={range(0, 1000)} />);
  view.rerender(<List ids={range(-200, 1000)} />);
  expect(nodes().slice(200, 380)).toEqual(kept);

  // A narrower filter keeps the rows both lists share.
  view.rerender(<List ids={range(-200, 1000).filter((id) => id % 2 === 0)} />);
  expect(shown()).toHaveLength(380);
  expect(kept.filter((node) => node.isConnected)).toHaveLength(90);

  // A deep-linked row renders at once, and stays when it is closed.
  view.rerender(<List ids={range(-200, 1000)} open={900} />);
  expect(shown()).toHaveLength(980);
  view.rerender(<List ids={range(-200, 1000)} />);
  expect(shown()).toHaveLength(980);

  // Once whole, it is a plain list: later rows and other filters render at once.
  while (waiting.size > 0) idle();
  view.rerender(<List ids={range(0, 10)} />);
  view.rerender(<List ids={range(-300, 2000)} />);
  expect(shown()).toEqual(range(-300, 2000));
  expect(waiting.size).toBe(0);
});

it("starts from the first rows when a loading list arrives, and stops on unmount", () => {
  const view = render(<StrictMode><List ids={[]} /></StrictMode>);
  expect(waiting.size).toBe(0);
  view.rerender(<StrictMode><List ids={range(0, 1000)} /></StrictMode>);
  expect(shown()).toHaveLength(60);
  expect(waiting.size).toBe(1);
  view.unmount();
  expect(waiting.size).toBe(0);
});

it("fills on a timer where the browser has no idle callback", () => {
  vi.unstubAllGlobals();
  expect("requestIdleCallback" in window).toBe(false);
  vi.useFakeTimers();
  render(<List ids={range(0, 300)} />);
  expect(shown()).toHaveLength(60);
  for (let i = 0; i < 2; i++) act(() => vi.advanceTimersByTime(16));
  expect(shown()).toHaveLength(300);
  expect(vi.getTimerCount()).toBe(0);
});
