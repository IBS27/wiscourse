// @vitest-environment jsdom
// Long lists render their first rows and grow as the reader scrolls; the
// window must survive new data and always include a deep-linked row.
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { useListWindow } from "../src/lib/list-window";

/** Stands in for the browser: `near()` is the end of the rendered rows scrolling into range. */
const observers = new Set<{ notify: (entries: { isIntersecting: boolean }[]) => void }>();
class FakeObserver {
  notify: (entries: { isIntersecting: boolean }[]) => void;
  constructor(notify: FakeObserver["notify"]) { this.notify = notify; }
  observe() { observers.add(this); }
  disconnect() { observers.delete(this); }
}
const near = () => act(() => { for (const o of [...observers]) o.notify([{ isIntersecting: true }]); });

const renders = new Map<number, number>();
function Row({ id }: { id: number }) {
  renders.set(id, (renders.get(id) ?? 0) + 1);
  return <li>{id}</li>;
}
function List({ ids, filter = "", open = 0 }: { ids: number[]; filter?: string; open?: number }) {
  const { limit, sentinel } = useListWindow(ids.length, { resetKey: filter, mustShow: open });
  return <ul>{ids.slice(0, limit).map((id) => <Row key={id} id={id} />)}{sentinel}</ul>;
}
const ids = (n: number) => Array.from({ length: n }, (_, i) => i);
const rows = () => document.querySelectorAll("li").length;

afterEach(() => {
  cleanup();
  observers.clear();
  renders.clear();
  vi.unstubAllGlobals();
});

it("renders the first rows, grows on scroll, and keeps its window across new data", () => {
  vi.stubGlobal("IntersectionObserver", FakeObserver);
  const view = render(<List ids={ids(1000)} />);
  expect(rows()).toBe(60);
  expect(new Set(renders.values())).toEqual(new Set([1])); // no row rendered twice on mount

  near();
  expect(rows()).toBe(180);
  near();
  expect(rows()).toBe(300);

  // A reconnect re-delivers the list: the window stays where it was.
  const first = document.querySelector("li");
  view.rerender(<List ids={ids(1000)} />);
  expect(rows()).toBe(300);

  // A cached snapshot gives way to live data with 200 newer rows on top:
  // every row already rendered stays mounted.
  view.rerender(<List ids={[...ids(200).map((id) => -1 - id), ...ids(1000)]} />);
  expect(rows()).toBe(500);
  expect(document.contains(first)).toBe(true);

  // A deep-linked row far down is rendered at once, and stays once it is.
  view.rerender(<List ids={ids(1200)} open={900} />);
  expect(rows()).toBe(900);
  view.rerender(<List ids={ids(1200)} />);
  expect(rows()).toBe(900);

  // A different filter is a different list: back to its first rows.
  view.rerender(<List ids={ids(1200)} filter="unread" />);
  expect(rows()).toBe(60);

  // Short lists render whole and stop observing.
  view.rerender(<List ids={ids(40)} filter="unread" />);
  expect(rows()).toBe(40);
  expect(observers.size).toBe(0);
});

it("renders everything where IntersectionObserver is missing", () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  render(<List ids={ids(1000)} />);
  expect(rows()).toBe(1000);
});
