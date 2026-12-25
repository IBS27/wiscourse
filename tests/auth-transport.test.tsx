// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode, useEffect, type ReactNode } from "react";
import { useQuery } from "convex/react";
import { api } from "../convex/_generated/api";
import { AuthProvider } from "../src/components/app/auth-provider";
import { OwnerConvexClient } from "../src/lib/convex-client";
import { useQuery as useSavedQuery } from "../src/lib/convex-query";
import { useDraft } from "../src/lib/drafts";
import { QuerySnapshotStore, snapshotKeyFor } from "../src/lib/query-snapshots";
import { useSignOut } from "../src/lib/sign-out";
import { useOwnerBoundUploads } from "../src/lib/submission-upload";
import { useWhatIf } from "../src/components/grades/what-if";
import { anonymousFrames, createAuthServer, subjectOf, tokenFor } from "./helpers/auth-server";

const clerk = vi.hoisted(() => ({
  status: "ready", isLoaded: true, isSignedIn: true, userId: "user-A" as string | null | undefined, sessionId: "session-A" as string | null | undefined,
  sessionClaims: { aud: "convex" } as { aud: string } | null | undefined, orgId: null, orgRole: null,
  loaded: true, user: undefined as { id: string } | null | undefined,
  getToken: vi.fn<() => Promise<string | null>>(), signOut: vi.fn(),
}));
vi.mock("@clerk/clerk-react", () => ({
  useAuth: () => clerk, useClerk: () => clerk, useSession: () => ({ session: { status: "active" } }),
  SignInButton: ({ children }: { children: ReactNode }) => children, RedirectToTasks: () => null,
}));

let server: ReturnType<typeof createAuthServer>;
let client: OwnerConvexClient;
const clients: OwnerConvexClient[] = [];
function createClient(url: string) {
  client = new OwnerConvexClient(url, { webSocketConstructor: server.WebSocket, logger: false, unsavedChangesWarning: false });
  clients.push(client);
  return client;
}
function Draft() {
  const [value, setValue] = useDraft("message", "");
  return <input aria-label="Draft" value={value} onChange={event => setValue(event.target.value)} />;
}
function Listed() {
  useQuery(api.todos.list, {});
  return <Draft />;
}
function ListedApp() {
  return <AuthProvider url="https://test.convex.cloud" createClient={createClient}><Listed /></AuthProvider>;
}
async function flush() { await act(async () => { await Promise.resolve(); }); }
async function advance(ms: number) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
async function elapse(seconds: number) { for (let n = 0; n < seconds; n++) await advance(1_000); }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  Object.assign(clerk, { status: "ready", isLoaded: true, isSignedIn: true, userId: "user-A", sessionId: "session-A", sessionClaims: { aud: "convex" }, loaded: true, user: undefined });
  localStorage.clear();
  clerk.getToken.mockReset().mockImplementation(async () => (clerk.userId ? tokenFor(clerk.userId) : null));
  server = createAuthServer();
  clients.length = 0;
});
afterEach(async () => {
  cleanup();
  await Promise.all(clients.map(client => client.close()));
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("unmounts queries and opens no anonymous socket while auth is lost, then replays queued writes as the owner", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  render(<ListedApp />);
  await flush();
  let result = "pending";
  void client.mutation(api.todos.createLocal, { title: "Queued by the owner" })
    .then(() => { result = "success"; }, (error: unknown) => { result = String(error); });
  await flush();
  expect(server.mutationOwners).toEqual(["user-A"]);

  server.setConfirmAuth(false);
  for (let n = 0; n < 4; n++) {
    act(() => server.latest().rejectSession(n > 0));
    await advance(100);
  }
  expect(screen.queryByRole("textbox")).toBeNull();
  clerk.getToken.mockReturnValue(new Promise<string>(() => {}));
  const opened = server.sockets.length;
  await elapse(60);
  expect(server.sockets).toHaveLength(opened);
  expect(anonymousFrames(server.sockets)).toEqual([]);

  server.setConfirmAuth(true);
  clerk.getToken.mockImplementation(async () => tokenFor("user-A"));
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await elapse(5);
  expect(screen.getByRole("textbox")).toBeTruthy();
  expect(anonymousFrames(server.sockets)).toEqual([]);
  expect(new Set(server.mutationOwners)).toEqual(new Set(["user-A"]));
  expect(result).not.toContain("Not signed in");
});

it("never sends a previous user's queued mutation or gives an old client a new user's token on account switch", async () => {
  const view = render(<ListedApp />);
  await flush();
  const wrongToken = tokenFor("user-B");
  clerk.getToken.mockResolvedValue(wrongToken);
  act(() => server.latest().rejectSession());
  await advance(2_000);
  expect(server.messages.some(m => m.type === "Authenticate" && m.value === wrongToken)).toBe(false);

  act(() => server.latest().close());
  await flush();
  void client.mutation(api.todos.createLocal, { title: "Private draft from user A" });
  clerk.userId = "user-B";
  clerk.sessionId = "session-B";
  clerk.getToken.mockImplementation(async () => tokenFor("user-B"));
  view.rerender(<ListedApp />);
  await flush();
  await advance(5_000);
  expect(server.messages.filter(m => m.type === "Mutation")).toEqual([]);
  expect(clients).toHaveLength(2);
  expect(server.sockets[0].closed).toBe(true);
});

it("disposes the client on sign-out and ignores late tokens without reopening a socket", async () => {
  let resolveToken: (token: string) => void = () => {};
  clerk.getToken.mockReturnValue(new Promise<string>(resolve => { resolveToken = resolve; }));
  const view = render(<ListedApp />);
  await flush();
  clerk.isSignedIn = false;
  clerk.userId = null;
  clerk.sessionId = null;
  view.rerender(<ListedApp />);
  await flush();
  const count = server.messages.length;
  await act(async () => resolveToken(tokenFor("user-A")));
  await advance(60_000);
  expect(server.messages).toHaveLength(count);
  expect(screen.getAllByRole("button", { name: "Sign in" }).length).toBeGreaterThan(0);
});

const SNAPSHOT_A = "wiscourse:qcache:v1:user-A";
const listKey = snapshotKeyFor(api.courses.list, {})!;
function save(owner: string, data: unknown = [`${owner} saved`]) {
  const store = new QuerySnapshotStore(owner);
  store.set(listKey, data);
  store.flushNow();
  store.dispose();
}
const NO_USER = { isSignedIn: false, userId: null, sessionId: null, sessionClaims: null };
function clerkLoading() {
  Object.assign(clerk, { status: "loading", isLoaded: false, loaded: false, isSignedIn: undefined, userId: undefined, sessionId: undefined, sessionClaims: undefined });
}
function clerkReports(state: Partial<typeof clerk>) {
  Object.assign(clerk, { status: "ready", isLoaded: true, loaded: true }, state);
}
const userA = { isSignedIn: true, userId: "user-A", sessionId: "session-A", sessionClaims: { aud: "convex" } };
const userB = { isSignedIn: true, userId: "user-B", sessionId: "session-B", sessionClaims: { aud: "convex" } };

let mounts = 0;
let shown: string[] = [];
let startUpload: ReturnType<typeof useOwnerBoundUploads>;
function Saved() {
  const text = JSON.stringify(useSavedQuery(api.courses.list, {}) ?? null);
  const start = useOwnerBoundUploads();
  useEffect(() => { startUpload = start; }, [start]);
  useEffect(() => { mounts += 1; }, []);
  useEffect(() => { shown.push(text); }, [text]);
  return <><p data-testid="saved">{text}</p><Draft /></>;
}
const savedApp = (strict = false) => {
  const app = <AuthProvider url="https://test.convex.cloud" createClient={createClient}><Saved /></AuthProvider>;
  return strict ? <StrictMode>{app}</StrictMode> : app;
};
const savedText = () => screen.queryByTestId("saved")?.textContent;

describe("restoring saved data before Clerk loads", () => {
  beforeEach(() => {
    mounts = 0;
    shown = [];
    clerkLoading();
  });
  afterEach(() => { document.cookie = "__client_uat=; max-age=0"; document.cookie = "__client_uat_AbC-12_x=; max-age=0"; });

  it.each([false, true])("keeps one mounted app and sends everything as the owner (StrictMode %s)", async (strict) => {
    save("user-A");
    server.results.set("courses:list", ["live"]);
    const view = render(savedApp(strict));
    expect(savedText()).toContain("user-A saved");
    const node = screen.getByTestId("saved");
    const mounted = mounts;
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "typed early" } });
    void client.mutation(api.todos.createLocal, { title: "Queued" }).catch(() => {});
    void client.action(api.credentials.connect, { token: "x" } as never).catch(() => {});
    await elapse(19);
    expect(server.sockets).toEqual([]);
    expect(savedText()).toContain("user-A saved");

    clerkReports(userA);
    view.rerender(savedApp(strict));
    await advance(100);
    expect(savedText()).toContain("live");
    expect(screen.getByTestId("saved")).toBe(node);
    expect(mounts).toBe(mounted);
    expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("typed early");
    expect(anonymousFrames(server.sockets)).toEqual([]);
    expect(server.mutationOwners).toEqual(["user-A"]);
    expect(server.messages.filter(m => m.type === "Action")).toHaveLength(1);
    await elapse(5);
    expect(localStorage.getItem(SNAPSHOT_A)).toContain("live");

    clerkReports({ sessionId: "session-A2" });
    view.rerender(savedApp(strict));
    await advance(100);
    expect(mounts).toBeGreaterThan(mounted);
    expect(anonymousFrames(server.sockets)).toEqual([]);
  });

  it("drops the saved data and the queue when Clerk reports another user", async () => {
    save("user-A");
    const view = render(savedApp());
    void client.mutation(api.todos.createLocal, { title: "A's" }).catch(() => {});
    void client.action(api.credentials.connect, { token: "x" } as never).catch(() => {});
    shown = [];
    clerkReports(userB);
    view.rerender(savedApp());
    expect(document.body.textContent).not.toContain("user-A");
    await elapse(5);
    expect(savedText()).toBe("null");
    expect(shown.join()).not.toContain("user-A");
    expect(localStorage.getItem(SNAPSHOT_A)).toBeNull();
    expect(server.messages.filter(m => m.type === "Mutation" || m.type === "Action")).toEqual([]);
    expect(server.messages.filter(m => m.type === "Authenticate").map(m => m.value && subjectOf(m.value))).not.toContain("user-A");
    expect(anonymousFrames(server.sockets)).toEqual([]);
  });

  it("removes and wipes the saved data when Clerk reports no user", async () => {
    save("user-A");
    const view = render(savedApp());
    expect(savedText()).toContain("user-A");
    clerkReports(NO_USER);
    view.rerender(savedApp());
    expect(savedText()).toBeUndefined();
    await elapse(70);
    expect(localStorage.getItem(SNAPSHOT_A)).toBeNull();
    expect(server.sockets).toEqual([]);
  });

  it.each([
    ["Clerk recorded a sign-out", () => { save("user-A"); document.cookie = "__client_uat=0"; }],
    ["Clerk recorded a sign-out under a suffix", () => { save("user-A"); document.cookie = "__client_uat=17"; document.cookie = "__client_uat_AbC-12_x=0"; }],
    ["two owners have snapshots", () => { save("user-A"); save("user-B"); }],
    ["the snapshot expired", () => { save("user-A"); vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000); }],
    ["the snapshot is corrupt", () => { localStorage.setItem(SNAPSHOT_A, "{"); }],
    ["there is no snapshot", () => {}],
  ])("waits for Clerk when %s", async (_, arrange) => {
    arrange();
    const view = render(savedApp());
    await elapse(5);
    expect(screen.getByRole("status").textContent).toBe("Loading…");
    expect(shown).toEqual([]);
    expect(clients).toEqual([]);
    // Then it signs in as before.
    clerkReports(userA);
    view.rerender(savedApp());
    await advance(100);
    expect(savedText()).toBeDefined();
    expect(anonymousFrames(server.sockets)).toEqual([]);
  });

  it("restores for a signed-in Clerk cookie", () => {
    save("user-A");
    document.cookie = "__client_uat=1760000000";
    render(savedApp());
    expect(savedText()).toContain("user-A saved");
  });

  it("leaves the app before anything goes out when the backend refuses the owner's auth", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    save("user-A");
    server.setConfirmAuth(false);
    const view = render(savedApp());
    void client.mutation(api.todos.createLocal, { title: "Queued" }).catch(() => {});
    clerkReports(userA);
    view.rerender(savedApp());
    await advance(100);
    expect(savedText()).toContain("user-A saved");
    for (let n = 0; n < 4; n++) {
      act(() => server.latest().rejectSession(true));
      await advance(100);
    }
    expect(savedText()).toBeUndefined();
    await elapse(60);
    expect(savedText()).toBeUndefined();
    expect(anonymousFrames(server.sockets)).toEqual([]);
  });

  it("falls back to the recovery screen when the first token fails, and restarts stalled auth only behind it", async () => {
    save("user-A");
    const view = render(savedApp());
    clerk.getToken.mockRejectedValue(Object.assign(new Error("expired"), { status: 401 }));
    clerkReports(userA);
    view.rerender(savedApp());
    await advance(100);
    expect(screen.getByRole("status").textContent).toContain("Your session ended");
    expect(savedText()).toBeUndefined();
    view.unmount();

    clerkLoading();
    clerk.getToken.mockImplementation(async () => tokenFor("user-A"));
    server.setConfirmAuth(false);
    const stalled = render(savedApp());
    clerkReports(userA);
    stalled.rerender(savedApp());
    await elapse(9);
    expect(savedText()).toContain("user-A saved");
    await elapse(2);
    expect(savedText()).toBeUndefined();
    await elapse(60);
    expect(anonymousFrames(server.sockets)).toEqual([]);
  });

  it("keeps the saved data through a socket dropped before auth is confirmed", async () => {
    save("user-A");
    server.setConfirmAuth(false);
    const view = render(savedApp());
    clerkReports(userA);
    view.rerender(savedApp());
    await advance(100);
    server.setConfirmAuth(true);
    server.results.set("courses:list", ["live"]);
    act(() => server.latest().close());
    await flush();
    expect(savedText()).toContain("user-A saved");
    await elapse(5);
    expect(server.sockets).toHaveLength(2);
    expect(savedText()).toContain("live");
    expect(mounts).toBe(1);
    expect(anonymousFrames(server.sockets)).toEqual([]);
  });

  it("never saves a result the server did not return to the owner", async () => {
    save("user-A");
    render(savedApp());
    act(() => {
      void client.mutation(api.todos.createLocal, { title: "x" }, {
        optimisticUpdate: store => store.setQuery(api.courses.list, {}, ["optimistic"] as never),
      }).catch(() => {});
    });
    await elapse(5);
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(savedText()).toContain("optimistic");
    expect(localStorage.getItem(SNAPSHOT_A)).toContain("user-A saved");
    expect(localStorage.getItem(SNAPSHOT_A)).not.toContain("optimistic");
  });

  it.each([5, 10, 19])("shows a normal reload when Clerk answers after %i s", async (seconds) => {
    save("user-A");
    const view = render(savedApp());
    await elapse(seconds);
    expect(savedText()).toContain("user-A saved");
    clerkReports(userA);
    view.rerender(savedApp());
    await advance(100);
    expect(screen.queryByRole("status")).toBeNull();
    expect(mounts).toBe(1);
  });

  it("hides the saved data after 20 s without Clerk, and keeps typed text and queued writes for a late answer", async () => {
    save("user-A");
    const view = render(savedApp());
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "typed early" } });
    void client.mutation(api.todos.createLocal, { title: "Queued" }).catch(() => {});
    await elapse(20);
    expect(savedText()).toBeUndefined();
    expect(screen.getByRole("status").textContent).toContain("couldn't load your sign-in session");
    // Past the SDK's 60 s inactivity reconnect, which forgets that it was paused.
    await elapse(130);
    expect(savedText()).toBeUndefined();
    expect(server.sockets).toEqual([]);
    clerkReports(userA);
    view.rerender(savedApp());
    await advance(100);
    expect(savedText()).toContain("user-A saved");
    expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("typed early");
    expect(server.mutationOwners).toEqual(["user-A"]);
    expect(anonymousFrames(server.sockets)).toEqual([]);
  });

  it.each([
    ["signs out", () => { localStorage.removeItem(SNAPSHOT_A); }, SNAPSHOT_A],
    ["switches account", () => { localStorage.removeItem(SNAPSHOT_A); save("user-B"); }, SNAPSHOT_A],
    ["clears storage", () => { localStorage.clear(); }, null],
  ])("hides the saved data when another tab %s", async (_, act_, key) => {
    save("user-A");
    const view = render(savedApp());
    void client.mutation(api.todos.createLocal, { title: "A's" }).catch(() => {});
    act_();
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key, newValue: null })); });
    expect(document.body.textContent).toBe("Loading…");
    clerkReports(userB);
    view.rerender(savedApp());
    await elapse(5);
    expect(shown.join()).not.toMatch(/user-A.*user-A/);
    expect(document.body.textContent).not.toContain("user-A");
    expect(server.mutationOwners).toEqual([]);
    expect(anonymousFrames(server.sockets)).toEqual([]);
  });

  it("warns about leaving only with a write of the user's waiting", async () => {
    const leaving = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    save("user-A");
    const view = render(savedApp());
    void client.mutation(api.syncSchedule.heartbeat, {}).catch(() => {});
    void client.mutation(api.seenState.markSeen, { kind: "assignment", canvasId: 1 }).catch(() => {});
    expect(leaving()).toBe(false);
    void client.mutation(api.todos.createLocal, { title: "Mine" }).catch(() => {});
    expect(leaving()).toBe(true);
    await elapse(30);
    expect(leaving()).toBe(true);
    clerkReports(userA);
    view.rerender(savedApp());
    await advance(100);
    expect(server.mutationOwners).toHaveLength(3);
    expect(leaving()).toBe(false);
  });

  it("saves again after a failed sign-out, but not after one that only timed out", async () => {
    let start: () => Promise<void> = async () => {};
    function SignOut() {
      const { run } = useSignOut();
      useEffect(() => { start = run; }, [run]);
      return <Saved />;
    }
    const app = () => <AuthProvider url="https://test.convex.cloud" createClient={createClient}><SignOut /></AuthProvider>;
    clerkReports(userA);
    server.results.set("courses:list", ["live"]);
    render(app());
    await elapse(5);
    clerk.signOut.mockReturnValueOnce(new Promise(() => {}));
    await act(async () => { void start(); await vi.advanceTimersByTimeAsync(11_000); });
    const change = (value: string) => act(() => {
      void client.mutation(api.todos.createLocal, { title: "x" }, {
        optimisticUpdate: store => store.setQuery(api.courses.list, {}, [value] as never),
      }).catch(() => {});
    });
    change("while pending");
    await elapse(5);
    expect(localStorage.getItem(SNAPSHOT_A)).toBeNull();
    clerk.signOut.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { await start(); });
    change("after failure");
    await elapse(5);
    expect(localStorage.getItem(SNAPSHOT_A)).toContain("after failure");
  });

  it("uploads nothing until Clerk confirms the owner", async () => {
    const fetched = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    // Like Clerk's, answers only once it has loaded.
    let loaded = () => {};
    const ready = new Promise<void>(resolve => { loaded = resolve; });
    clerk.getToken.mockImplementation(async () => { await ready; return tokenFor(clerk.userId!); });
    save("user-A");
    const view = render(savedApp());
    const upload = startUpload().upload(new File(["x"], "a.txt"));
    const failed = expect(upload).rejects.toThrow("Your account changed");
    await elapse(5);
    expect(fetched).not.toHaveBeenCalled();
    clerkReports(userB);
    view.rerender(savedApp());
    loaded();
    await advance(100);
    await failed;
    expect(fetched).not.toHaveBeenCalled();
  });

  it("explains a Clerk that never loads or an offline start, but not a normal one", async () => {
    save("user-A");
    render(savedApp());
    await elapse(3);
    expect(screen.queryByRole("status")).toBeNull();
    await elapse(2);
    expect(screen.getByRole("status").textContent).toBe("Still confirming your sign-in. Showing saved data; changes aren't saved yet.");
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
    expect(savedText()).toContain("user-A saved");
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    act(() => { window.dispatchEvent(new Event("offline")); });
    await elapse(5);
    expect(screen.getByRole("status").textContent).toBe("You're offline. Showing saved data; changes aren't saved yet.");
  });

  it("reads and writes what-if scores under the restored owner", async () => {
    save("user-A");
    localStorage.setItem("whatif:user-A:1", JSON.stringify({ 7: 80 }));
    let whatIf: ReturnType<typeof useWhatIf>;
    function WhatIf() {
      const value = useWhatIf(1);
      useEffect(() => { whatIf = value; });
      return null;
    }
    const app = () => <AuthProvider url="https://test.convex.cloud" createClient={createClient}><WhatIf /></AuthProvider>;
    const view = render(app());
    act(() => whatIf.set(8, 90));
    clerkReports(userA);
    view.rerender(app());
    await elapse(1);
    expect(JSON.parse(localStorage.getItem("whatif:user-A:1")!)).toEqual({ 7: 80, 8: 90 });
    expect(localStorage.getItem("whatif:anon:1")).toBeNull();
  });
});
