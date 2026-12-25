// @vitest-environment jsdom
// ⌘K reads "last viewed" only in the course-scoped desktop preview pane, so
// only that palette may subscribe to the per-kind seen lists.

import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { getFunctionName, type FunctionReference } from "convex/server";
import { ConvexQueryCacheProvider } from "../src/lib/convex-query";
import { Palette } from "../src/components/search/palette";
import type { SearchIndex } from "../src/lib/search";

type Query = FunctionReference<"query">;
const convex = vi.hoisted(() => ({
  // Subscriptions the query cache opens, and what the live hook was asked for.
  watched: [] as Array<{ query: unknown; args: Record<string, unknown> }>,
  live: [] as Array<{ query: unknown; args: unknown }>,
  seenRows: undefined as Array<{ canvasId: number; seenAt: number }> | undefined,
}));
const seenList = (query: unknown) => getFunctionName(query as Query) === "seenState:list";

vi.mock("convex/react", () => ({
  useConvex: () => ({
    watchQuery: (query: unknown, args: Record<string, unknown>) => {
      convex.watched.push({ query, args });
      return { onUpdate: () => () => {} };
    },
  }),
  useQuery: (query: unknown, args: unknown) => {
    convex.live.push({ query, args });
    return args !== "skip" && seenList(query) ? convex.seenRows : undefined;
  },
  useMutation: () => {
    const fn = vi.fn();
    return Object.assign(fn, { withOptimisticUpdate: () => fn });
  },
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../src/lib/quick-add-context", () => ({ useQuickAdd: () => ({ open: vi.fn() }) }));
vi.mock("../src/lib/theme", () => ({ setTheme: vi.fn() }));
vi.mock("../src/lib/sync-info", () => ({ useSyncInfo: () => undefined }));
vi.mock("../src/lib/hooks", async (original) => ({
  ...(await original<typeof import("../src/lib/hooks")>()),
  useCourses: () => ({
    current: [], visible: [], byId: new Map(),
    label: () => "CS 101", color: () => ({}),
  }),
}));

// jsdom has no layout: the palette scrolls its highlighted row into view.
Element.prototype.scrollIntoView = () => {};

afterEach(() => {
  cleanup();
  convex.watched.length = 0;
  convex.live.length = 0;
  convex.seenRows = undefined;
});

const index = [
  { kind: "file", canvasId: 7, courseCanvasId: 1, title: "Week 1 notes.pdf", size: 10 },
] as unknown as SearchIndex;

function open(props: { mobile: boolean; scope: number | undefined }) {
  render(
    <ConvexQueryCacheProvider>
      <Palette {...props} index={index} recents={undefined} onScope={() => {}} onClose={() => {}} />
    </ConvexQueryCacheProvider>,
  );
  const kinds = (calls: Array<{ query: unknown; args: unknown }>) =>
    [...new Set(calls.filter((c) => seenList(c.query) && c.args !== "skip").map((c) => (c.args as { kind: string }).kind))].sort();
  return { subscriptions: kinds(convex.watched), live: kinds(convex.live) };
}

it("opens no seen subscriptions for an unscoped palette", () => {
  expect(open({ mobile: false, scope: undefined })).toEqual({ subscriptions: [], live: [] });
});

it("opens no seen subscriptions for a mobile palette, scoped or not", () => {
  expect(open({ mobile: true, scope: 1 })).toEqual({ subscriptions: [], live: [] });
});

const kinds = ["assignment", "discussion", "file", "page"];

it("still subscribes for the course-scoped desktop preview and shows when an item was viewed", () => {
  convex.seenRows = [];
  expect(open({ mobile: false, scope: 1 })).toEqual({ subscriptions: kinds, live: kinds });
  expect(screen.getByText("Size")).toBeTruthy();
  expect(screen.getByText("Viewed")).toBeTruthy();
  expect(screen.getByText("Never")).toBeTruthy();
});

it("shows no viewed row, rather than a wrong one, while the seen lists load", () => {
  expect(open({ mobile: false, scope: 1 })).toEqual({ subscriptions: kinds, live: kinds });
  expect(screen.getByText("Size")).toBeTruthy();
  expect(screen.queryByText("Viewed")).toBeNull();
});
