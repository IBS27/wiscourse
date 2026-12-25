// @vitest-environment jsdom
// Retrying a file submission through the real panel and upload hook, against
// the real Convex functions. Only Clerk and the network in between are fake.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { getFunctionName, type FunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../convex/_generated/api";
import schema from "../convex/schema";
import { SubmissionPanel } from "../src/components/todo/submission-panel";
import { DraftContext, DraftStore } from "../src/lib/drafts";
import { OwnerSession } from "../src/lib/owner-session";

const world = vi.hoisted(() => ({
  user: "student",
  submit: (async () => undefined) as (args: unknown) => Promise<unknown>,
}));
vi.mock("@clerk/clerk-react", () => ({
  useClerk: () => ({ get user() { return { id: world.user }; }, loaded: true, status: "ready" }),
  useAuth: () => ({ getToken: async () => `h.${btoa(JSON.stringify({ sub: world.user }))}.s`, sessionClaims: { aud: "convex" } }),
}));
vi.mock("@tanstack/react-router", () => ({ Link: () => null }));
vi.mock("@/lib/convex-query", () => ({ useQuery: () => ({ outbox: null, kinds: ["file"], canvasOnly: false, credential: "active" }) }));
vi.mock("convex/react", () => ({
  useMutation: (ref: FunctionReference<"mutation">) =>
    getFunctionName(ref) === "submissions:submit" ? world.submit : async () => undefined,
}));

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const HOUR = 60 * 60_000;
type Drop = "none" | "request" | "reply";

const backend = () => convexTest(schema, modules);
let t: ReturnType<typeof backend>;
/** What reached the upload endpoint, in order. */
let sent: string[];
/** What happens to the next upload of this content. */
let dropNext: Map<string, Drop>;
let submitReply: "ok" | "lost" | "refused";
let keys: string[];
/** How many times the page itself read a file's content. */
let reads: number;

beforeEach(async () => {
  // setImmediate stays real, so nothing here waits on the clock. The scheduled
  // Canvas delivery sits on the faked setTimeout and never runs.
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"], now: Date.UTC(2026, 8, 30, 15) });
  world.user = "student";
  sent = [];
  dropNext = new Map();
  submitReply = "ok";
  keys = [];
  reads = 0;
  t = backend();
  await t.run(async (ctx) => {
    for (const userId of ["student", "other"]) {
      await ctx.db.insert("canvasCredentials", { userId, instance: "canvas.wisc.edu", kind: "manual", accessTokenEncrypted: "x", status: "active" });
      for (const canvasId of [1, 2]) {
        await ctx.db.insert("assignments", { userId, courseCanvasId: 5, canvasId, name: "Report", submissionTypes: ["online_upload"], htmlUrl: "/a", syncedAt: 0 } as never);
      }
    }
  });
  world.submit = async (args) => {
    keys.push((args as { clientKey: string }).clientKey);
    const reply = submitReply;
    submitReply = "ok";
    if (reply === "refused") throw new Error("refused");
    const id = await t.withIdentity({ subject: world.user }).mutation(api.submissions.submit, args as never);
    if (reply === "lost") throw new Error("connection lost");
    return id;
  };
  vi.stubGlobal("fetch", async (_url: string, init: { body: File }) => {
    const text = onDisk(init.body);
    sent.push(text);
    const drop = dropNext.get(text) ?? "none";
    dropNext.delete(text);
    if (drop === "request") throw new TypeError("Failed to fetch");
    const response = await t.withIdentity({ subject: world.user }).fetch("/submissions/upload", { method: "POST", body: text });
    if (drop === "reply") throw new TypeError("Failed to fetch");
    return response;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const disks = new WeakMap<File, { text: string | null }>();
/** What the browser would send for a File body. */
function onDisk(file: File): string {
  const text = disks.get(file)!.text;
  if (text === null) throw new TypeError("Failed to fetch");
  return text;
}
/** A picked file whose content on disk can change, or become unreadable. */
function pick(name: string) {
  const disk: { text: string | null } = { text: name };
  const file = new File([name], `${name}.pdf`);
  disks.set(file, disk);
  file.arrayBuffer = async () => {
    reads++;
    if (disk.text === null) throw new DOMException("changed", "NotReadableError");
    return new TextEncoder().encode(disk.text).buffer as ArrayBuffer;
  };
  return { file, disk };
}

function open(assignment = 1, drafts = new DraftStore(), session = "first") {
  return (
    <OwnerSession key={session} owner={world.user}>
      <DraftContext value={drafts}>
        <SubmissionPanel key={assignment} item={{ canvasId: assignment, title: "Report" } as never} />
      </DraftContext>
    </OwnerSession>
  );
}

async function until(done: () => boolean) {
  for (let i = 0; i < 2000 && !done(); i++) await act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
  expect(done()).toBe(true);
}
const choose = (...files: File[]) => fireEvent.change(screen.getByLabelText("Files to submit"), { target: { files } });
const start = (...files: File[]) => {
  fireEvent.click(screen.getByText("Submit…"));
  choose(...files);
  fireEvent.click(screen.getByText("Review submission"));
};
/** Presses the confirm button and returns the error shown, or null once queued. */
async function confirm(): Promise<string | null> {
  sent = [];
  fireEvent.click(screen.getByText("Submit to Canvas"));
  await until(() => screen.queryByRole("alert") !== null || screen.queryByText("Submit…") !== null);
  return screen.queryByRole("alert")?.textContent ?? null;
}
/** Every queued submission as the contents of its files. */
const submissions = () => t.run(async (ctx) => {
  const rows = await ctx.db.query("submissionOutbox").collect();
  return await Promise.all(rows.map((row) => Promise.all(row.files!.map(async (f) => (await ctx.storage.get(f.storageId!))!.text()))));
});

it("sends only the missing files after a dropped upload, in the order shown", async () => {
  render(open());
  start(pick("a").file, pick("b").file, pick("c").file);
  dropNext.set("c", "request");
  expect(await confirm()).not.toBeNull();
  expect(sent).toEqual(["a", "b", "c"]);
  // The first try hands the File to the browser and never loads it.
  expect(reads).toBe(0);
  expect(await submissions()).toEqual([]);

  // Stored without the reply arriving: this tab cannot know, so it sends c again.
  dropNext.set("c", "reply");
  expect(await confirm()).not.toBeNull();
  expect(sent).toEqual(["c"]);

  expect(await confirm()).toBeNull();
  expect(sent).toEqual(["c"]);
  expect(await submissions()).toEqual([["a", "b", "c"]]);
});

it("submits exactly the list shown after files are removed and added", async () => {
  render(open());
  const a = pick("a").file;
  start(a, pick("b").file, pick("c").file);
  dropNext.set("c", "request");
  await confirm();
  fireEvent.click(within(screen.getByRole("dialog")).getByText("Cancel"));
  fireEvent.click(screen.getByLabelText("Remove a.pdf"));
  choose(pick("d").file);
  choose(a);
  fireEvent.click(screen.getByText("Review submission"));
  expect(await confirm()).toBeNull();
  expect(sent).toEqual(["c", "d"]);
  expect(await submissions()).toEqual([["b", "c", "d", "a"]]);
});

it.each(["refused", "lost"] as const)("uploads fresh and submits once after a submit call is %s", async (reply) => {
  render(open());
  start(pick("a").file, pick("b").file);
  submitReply = reply;
  expect(await confirm()).not.toBeNull();
  expect(await confirm()).toBeNull();
  expect(sent).toEqual(["a", "b"]);
  expect(new Set(keys).size).toBe(1);
  expect(await submissions()).toEqual([["a", "b"]]);
});

it("never submits the old version of a file edited after it was stored", async () => {
  render(open());
  const a = pick("a");
  start(a.file, pick("b").file);
  dropNext.set("b", "request");
  await confirm();

  // Browsers that notice the edit refuse to read the file.
  a.disk.text = null;
  expect(await confirm()).not.toBeNull();
  expect(sent).toEqual(["b"]);
  expect(await submissions()).toEqual([]);

  // Browsers that do not notice return the new bytes.
  a.disk.text = "a2";
  expect(await confirm()).toBeNull();
  expect(sent).toEqual(["a2"]);
  expect(await submissions()).toEqual([["a2", "b"]]);
});

it("catches an edit made while the retry is uploading another file", async () => {
  render(open());
  const [a, b] = [pick("a"), pick("b")];
  start(a.file, b.file);
  dropNext.set("b", "request");
  await confirm();
  const network = fetch;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (init.body === b.file) a.disk.text = "a2";
    return await network(url, init);
  });
  expect(await confirm()).toBeNull();
  expect(sent).toEqual(["b", "a2"]);
  expect(await submissions()).toEqual([["a2", "b"]]);
});

it("recovers when the server no longer has a stored file", async () => {
  render(open());
  start(pick("a").file, pick("b").file);
  dropNext.set("b", "request");
  await confirm();
  await t.run(async (ctx) => {
    for (const upload of await ctx.db.query("submissionUploads").collect()) {
      await ctx.storage.delete(upload.storageId);
      await ctx.db.delete(upload._id);
    }
  });
  expect(await confirm()).not.toBeNull();
  expect(sent).toEqual(["b"]);
  expect(await submissions()).toEqual([]);
  expect(await confirm()).toBeNull();
  expect(sent).toEqual(["a", "b"]);
  expect(await submissions()).toEqual([["a", "b"]]);
});

it("stops when the account changes during a retry", async () => {
  render(open());
  const a = pick("a").file;
  start(a, pick("b").file);
  dropNext.set("b", "request");
  await confirm();
  const read = a.arrayBuffer.bind(a);
  a.arrayBuffer = async () => { world.user = "other"; return await read(); };
  expect(await confirm()).toContain("Your account changed");
  expect(sent).toEqual(["b"]);
  expect(await submissions()).toEqual([]);
});

it("uploads fresh once a stored file is an hour old", async () => {
  render(open());
  start(pick("a").file, pick("b").file);
  dropNext.set("b", "request");
  await confirm();
  vi.setSystemTime(Date.now() + HOUR);
  expect(await confirm()).toBeNull();
  expect(sent).toEqual(["a", "b"]);
});

it.each([
  ["the browser cannot hash", "0".repeat(64), false],
  ["the server sends no hash", undefined, true],
])("uploads fresh when %s", async (_name, sha256, canHash) => {
  // The test backend hashes too, so this one uses a stand-in for it.
  if (!canHash) vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
  world.submit = async () => "row";
  vi.stubGlobal("fetch", async (_url: string, init: { body: File }) => {
    const text = onDisk(init.body);
    sent.push(text);
    if (dropNext.delete(text)) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify({ storageId: text, sha256 }));
  });
  render(open());
  start(pick("a").file, pick("b").file);
  dropNext.set("b", "request");
  await confirm();
  expect(await confirm()).toBeNull();
  expect([...sent].sort()).toEqual(["a", "b"]);
});

it.each([
  ["another assignment", () => open(2)],
  ["another user", () => { world.user = "other"; return open(1, new DraftStore(), "second"); }],
  ["the same user signed in again", () => open(1, new DraftStore(), "second")],
])("does not reuse the same File object for %s", async (_name, next) => {
  const view = render(open());
  const [a, b] = [pick("a").file, pick("b").file];
  start(a, b);
  dropNext.set("b", "request");
  await confirm();
  view.rerender(next());
  start(a, b);
  expect(await confirm()).toBeNull();
  expect(sent).toEqual(["a", "b"]);
  expect(await submissions()).toEqual([["a", "b"]]);
});
