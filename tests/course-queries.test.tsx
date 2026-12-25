// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { getFunctionName, type FunctionReference } from "convex/server";
import { MeetingsEditor } from "../src/components/calendar/meetings-editor";
import { ConvexQueryCacheProvider } from "../src/lib/convex-query";
import { DraftContext, DraftStore } from "../src/lib/drafts";
import { routeTree } from "../src/routeTree.gen";

// Real routes, sidebar and query cache over a fake Convex client that records
// every query asked for and answers from `answers`.
const backend = vi.hoisted(() => ({
  answers: {} as Record<string, unknown>,
  asked: new Set<string>(),
  watched: new Set<string>(),
  client: {} as { watchQuery?: unknown },
}));
// The theme module reads this while it loads.
vi.hoisted(() => {
  window.scrollTo = () => {};
  window.matchMedia = ((media: string) => ({
    media, matches: false, addEventListener: () => {}, removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
vi.mock("convex/react", async (original) => {
  const noopMutation = Object.assign(async () => null, { withOptimisticUpdate: () => noopMutation });
  return {
    ...(await original<typeof import("convex/react")>()),
    useConvex: () => backend.client,
    useMutation: () => noopMutation,
    useAction: () => async () => null,
    useQuery: (query: FunctionReference<"query">, args?: unknown) => {
      if (args === "skip") return undefined;
      const name = getFunctionName(query);
      backend.asked.add(name);
      return backend.answers[name];
    },
  };
});
vi.mock("@clerk/clerk-react", () => ({
  useAuth: () => ({}), useClerk: () => ({}), useUser: () => ({ user: null }),
}));

const ID = 1;
const FACTS = { meets: "MWF 9:55-10:45", location: "Test Hall 1" };
function course(fields: Record<string, unknown>) {
  return {
    _id: "c1", _creationTime: 0, userId: "u", canvasId: ID, name: "Test course", courseCode: "TEST 101",
    enrollmentState: "active", color: "blue", hidden: false, ...fields,
  };
}
function answer(courses: unknown[] | undefined) {
  backend.answers = { "courses:list": courses, "courses:facts": FACTS };
}
function open(path: string) {
  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [path] }) });
  const view = render(
    <DraftContext value={new DraftStore("u")}>
      <ConvexQueryCacheProvider><RouterProvider router={router} /></ConvexQueryCacheProvider>
    </DraftContext>,
  );
  return { router, view };
}
/** Just the two queries that depend on the course row. */
const optional = (names: Set<string>) =>
  ["courses:facts", "pages:front"].filter((name) => names.has(name));

beforeEach(() => {
  backend.asked.clear();
  backend.watched.clear();
  backend.client = {
    watchQuery: (query: FunctionReference<"query">) => {
      backend.watched.add(getFunctionName(query));
      return { onUpdate: () => () => {} };
    },
  };
});
afterEach(cleanup);

it.each([
  ["wiki, facts present", { defaultView: "wiki", syllabusFacts: FACTS }, ["pages:front"]],
  ["wiki, facts absent", { defaultView: "wiki" }, ["courses:facts", "pages:front"]],
  ["not wiki, facts present", { defaultView: "modules", syllabusFacts: FACTS }, []],
  ["not wiki, no facts found", { defaultView: "modules", syllabusFacts: {} }, []],
  ["not wiki, facts absent", { defaultView: "modules" }, ["courses:facts"]],
])("hover and overview ask for the same queries: %s", async (_name, fields, expected) => {
  answer([course(fields)]);
  const { router } = open("/tasks");
  const link = await screen.findByTitle("Test course");
  backend.asked.clear();
  backend.watched.clear();

  fireEvent.mouseEnter(link);
  expect(optional(backend.watched)).toEqual(expected);

  backend.asked.clear();
  await act(() => router.navigate({ to: "/courses/$courseId", params: { courseId: String(ID) } }));
  expect(backend.asked).toContain("courses:hub");
  expect(optional(backend.asked)).toEqual(expected);
  // Facts from the list row and from the fallback query reach the same header line.
  const found = !("syllabusFacts" in fields) || "meets" in fields.syllabusFacts;
  expect(screen.queryAllByText(/Test Hall 1/).length > 0).toBe(found);
});

it("a cold deep link asks for both without waiting for the course list", async () => {
  answer(undefined);
  open(`/courses/${ID}`);
  await screen.findAllByRole("heading", { level: 1 });
  expect(optional(backend.asked)).toEqual(["courses:facts", "pages:front"]);
});

it.each([
  ["present", { syllabusFacts: FACTS }, []],
  ["none found", { syllabusFacts: {} }, []],
  ["absent", {}, ["courses:facts"]],
])("syllabus and class times ask for facts only when the list lacks them: %s", async (_name, fields, expected) => {
  // A non-wiki course with no syllabus body still falls back to its front page.
  answer([course({ defaultView: "modules", ...fields })]);
  backend.answers["courses:get"] = null;
  const { view } = open(`/courses/${ID}/syllabus`);
  await screen.findAllByText("Test course");
  expect(optional(backend.asked)).toEqual([...expected, "pages:front"]);
  view.unmount();

  backend.asked.clear();
  render(
    <DraftContext value={new DraftStore("u")}>
      <MeetingsEditor open onOpenChange={() => {}} courseCanvasId={ID} />
    </DraftContext>,
  );
  expect(backend.asked).toContain("meetings:forCourse");
  expect(optional(backend.asked)).toEqual(expected);
});
