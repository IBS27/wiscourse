// @vitest-environment jsdom
// The real app and routes over saved data, before Clerk or Convex answer.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { api } from "../convex/_generated/api";
import { AuthProvider } from "../src/components/app/auth-provider";
import { RouteError } from "../src/components/app/route-error";
import { OwnerConvexClient } from "../src/lib/convex-client";
import { QuerySnapshotStore, snapshotKeyFor } from "../src/lib/query-snapshots";
import { routeTree } from "../src/routeTree.gen";
import { anonymousFrames, createAuthServer, tokenFor } from "./helpers/auth-server";

const clerk = vi.hoisted(() => {
  // Read on import. Wide, so Home shows the feed next to the agenda.
  window.matchMedia = ((media: string) => ({ matches: media.includes("min-width"), media, addEventListener() {}, removeEventListener() {} })) as never;
  return { getToken: vi.fn(), signOut: vi.fn() } as Record<string, unknown>;
});
vi.mock("@clerk/clerk-react", () => ({
  useAuth: () => ({ ...clerk }), useClerk: () => clerk, useSession: () => ({ session: null }), useUser: () => ({ user: null }),
  SignInButton: ({ children }: { children: ReactNode }) => children, RedirectToTasks: () => null,
}));

const HOUR = 3_600_000;
const SNAPSHOT = "wiscourse:qcache:v1:user-A";
let server: ReturnType<typeof createAuthServer>;
const clients: OwnerConvexClient[] = [];
const createClient = (url: string) => {
  const client = new OwnerConvexClient(url, { webSocketConstructor: server.WebSocket, logger: false, unsavedChangesWarning: false });
  clients.push(client);
  return client;
};
const task = (title: string, dueAt: number, canvasId = 1) => ({
  key: `assignment:${canvasId}`, kind: "assignment", canvasId, courseCanvasId: 1, title, dueAt, submission: "unsubmitted", subtasks: [], htmlUrl: "x",
});
const courses = [{ _id: "a", canvasId: 1, name: "CS 577", courseCode: "CS 577", hidden: false }];
function save(lists: { todos?: unknown; feed?: unknown; courses?: unknown }) {
  const store = new QuerySnapshotStore("user-A");
  store.set(snapshotKeyFor(api.todos.list, { now: 1 })!, lists.todos ?? [task("Saved task", Date.now() + 40 * HOUR)]);
  store.set(snapshotKeyFor(api.inbox.feed, { now: 1 })!, lists.feed ?? []);
  store.set(snapshotKeyFor(api.courses.list, {})!, lists.courses ?? courses);
  store.flushNow();
  store.dispose();
}
async function open(path = "/") {
  const router = createRouter({ routeTree, defaultErrorComponent: RouteError, history: createMemoryHistory({ initialEntries: [path] }) });
  await router.load();
  const app = () => <AuthProvider url="https://test.convex.cloud" createClient={createClient}><RouterProvider router={router as never} /></AuthProvider>;
  const view = render(app());
  await advance(50);
  return async () => {
    Object.assign(clerk, { status: "ready", isLoaded: true, isSignedIn: true, userId: "user-A", sessionId: "s", sessionClaims: { aud: "convex" } });
    view.rerender(app());
    await advance(500);
  };
}
async function advance(ms: number) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
const page = () => document.body.textContent;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: Date.UTC(2026, 9, 14, 15) });
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  window.scrollTo = () => {};
  localStorage.clear();
  Object.assign(clerk, { status: "loading", isLoaded: false, isSignedIn: undefined, userId: undefined, sessionId: undefined, sessionClaims: undefined });
  clerk.getToken = async () => tokenFor("user-A");
  server = createAuthServer();
  server.results.set("courses:list", courses).set("todos:list", [task("Live task", Date.now() + 40 * HOUR)]).set("inbox:feed", []);
});
afterEach(async () => {
  cleanup();
  await Promise.all(clients.splice(0).map(client => client.close()));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("shows a 23-hour-old snapshot at once, then live data", async () => {
  save({ todos: [task("Saved task", Date.now() + 40 * HOUR)] });
  vi.setSystemTime(Date.now() + 23 * HOUR);
  const signIn = await open();
  expect(page()).toContain("Saved task");
  await signIn();
  expect(page()).toContain("Live task");
  expect(page()).not.toContain("Saved task");
  expect(anonymousFrames(server.sockets)).toEqual([]);
});

// Valid JSON an older or newer deploy could have saved.
const WRONG: [string, unknown][] = [
  ["an object", {}], ["a string", "x"], ["a number", 7], ["null items", [null]], ["empty items", [{}]],
  ["items of other types", [{ key: 1, kind: {}, type: [], canvasId: "x", title: { a: 1 }, name: 5, dueAt: "soon", at: "soon", subtasks: null, courseCode: [] }]],
];
it.each((["todos", "feed", "courses"] as const).flatMap(list => WRONG.map(([name, value]) => [list, name, value] as const)))(
  "opens with live data when the saved %s list is %s", async (list, _, value) => {
    save({ [list]: value });
    const signIn = await open();
    // Shown if it can be; otherwise gone from the screen and from storage.
    expect(screen.queryByRole("alert")).toBeNull();
    if (page() === "Loading…") expect(localStorage.getItem(SNAPSHOT)).toBeNull();
    await signIn();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(page()).toContain("Live task");
    expect(anonymousFrames(server.sockets)).toEqual([]);
  });

it("drops saved data that cannot be shown once, and leaves a failure on live data on screen", async () => {
  save({ courses: {} });
  const signIn = await open();
  expect(page()).toBe("Loading…");
  server.results.set("todos:list", [null]);
  await signIn();
  expect(screen.getByRole("alert").textContent).toContain("Something went wrong");
});

it("offers no submission before the session is confirmed", async () => {
  save({});
  await open("/todo/assignment:1");
  expect(localStorage.getItem(SNAPSHOT)).not.toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: /submit/i })).toBeNull();
  expect(document.querySelector("main textarea, main input")).toBeNull();
});
