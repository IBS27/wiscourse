// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { ConvexReactClient, useQuery } from "convex/react";
import { api } from "../convex/_generated/api";
import { AuthProvider } from "../src/components/app/auth-provider";
import { OwnerConvexClient } from "../src/lib/convex-client";
import { useDraft } from "../src/lib/drafts";
import { anonymousFrames, createAuthServer, tokenFor } from "./helpers/auth-server";

const clerk = vi.hoisted(() => ({
  status: "ready", isLoaded: true, isSignedIn: true, userId: "user-A" as string | null | undefined, sessionId: "session-A" as string | null | undefined,
  sessionClaims: { aud: "convex" } as { aud: string } | null | undefined, orgId: null, orgRole: null,
  getToken: vi.fn<() => Promise<string | null>>(), signOut: vi.fn(),
}));
vi.mock("@clerk/clerk-react", () => ({
  useAuth: () => clerk, useClerk: () => clerk, useSession: () => ({ session: { status: "active" } }),
  SignInButton: ({ children }: { children: ReactNode }) => children, RedirectToTasks: () => null,
}));

let server: ReturnType<typeof createAuthServer>;
let client: ConvexReactClient;
const clients: ConvexReactClient[] = [];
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
  Object.assign(clerk, { status: "ready", isLoaded: true, isSignedIn: true, userId: "user-A", sessionId: "session-A", sessionClaims: { aud: "convex" } });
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
