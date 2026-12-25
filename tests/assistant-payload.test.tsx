// @vitest-environment jsdom
// What `assistant.messages` sends the browser: tool results trimmed to the
// fields the chat shows, with the chat looking exactly as it would untrimmed.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ConvexProvider, useQuery, type ConvexReactClient } from "convex/react";
import { getFunctionName, type FunctionReference } from "convex/server";
import { convexToJson, type Value } from "convex/values";
import { convexTest } from "convex-test";
import agentTest from "@convex-dev/agent/test";
import { createThread, listUIMessages, saveMessage, saveMessages, syncStreams } from "@convex-dev/agent";
import { optimisticallySendMessage, useUIMessages, type UIMessage } from "@convex-dev/agent/react";
import { MockLanguageModelV4 } from "ai/test";
import schema from "../convex/schema";
import { api, components, internal } from "../convex/_generated/api";
import { trimToolOutputs, uiToolOutput } from "../convex/lib/toolOutput";
import { AssistantMessage, UserMessage } from "../src/components/ask/message";

const provider = vi.hoisted(() => ({ model: undefined as unknown }));
vi.mock("@ai-sdk/openai", () => ({ openai: () => provider.model }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => () => {} }));

type StreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;
type Chunk = StreamResult["stream"] extends ReadableStream<infer C> ? C : never;
type MessagesArgs = (typeof api.assistant.messages)["_args"];

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";
/** Appears only inside full tool results. */
const SECRET = "attendance-policy-paragraph";
const BIG = `${SECRET} `.repeat(150);

async function setup() {
  const t = convexTest(schema, modules);
  agentTest.register(t);
  const threadId = await t.run(async (ctx) => {
    const threadId = await createThread(ctx, components.agent, { userId });
    await ctx.db.insert("courses", {
      userId, canvasId: 1, name: "Operating Systems", courseCode: "CS 537",
      enrollmentState: "active", syncedAt: 0, syllabusBody: `<p>${BIG}</p>`,
    });
    await ctx.db.insert("pages", {
      userId, courseCanvasId: 1, canvasId: 5, url: "locked", title: "Locked page", published: true,
      isFrontPage: false, htmlUrl: "", syncedAt: 0, contentUnavailable: true,
    });
    await ctx.db.insert("assistantThreads", { userId, threadId, title: "Plans", titled: true, lastMessageAt: 0 });
    return threadId;
  });
  const student = t.withIdentity({ subject: userId });
  /** The query's result before trimming. */
  const untrimmed = (args: MessagesArgs) =>
    t.run(async (ctx) => ({
      ...(await listUIMessages(ctx, components.agent, args)),
      streams: await syncStreams(ctx, components.agent, args),
    }));

  // Just enough of ConvexReactClient for the real `useUIMessages` to run.
  const client = (trimmed: boolean) => {
    const results = new Map<string, { value?: unknown; listeners: Set<() => void> }>();
    return {
      watchQuery(query: FunctionReference<"query">, args: Record<string, Value>) {
        const key = JSON.stringify([getFunctionName(query), convexToJson(args)]);
        let entry = results.get(key);
        if (entry === undefined) {
          const created: { value?: unknown; listeners: Set<() => void> } = { listeners: new Set() };
          results.set(key, (entry = created));
          const full = !trimmed && getFunctionName(query) === getFunctionName(api.assistant.messages);
          void (full ? untrimmed(args as MessagesArgs) : student.query(query, args)).then((value: unknown) => {
            created.value = value;
            for (const listener of created.listeners) listener();
          });
        }
        const { listeners } = entry;
        return {
          onUpdate: (listener: () => void) => (listeners.add(listener), () => listeners.delete(listener)),
          localQueryResult: () => results.get(key)!.value,
          journal: () => undefined,
        };
      },
    } as unknown as ConvexReactClient;
  };

  function Chat({ pageSize }: { pageSize: number }) {
    const { results, status, loadMore } = useUIMessages(api.assistant.messages, { threadId }, { initialNumItems: pageSize, stream: true });
    const changes = useQuery(api.assistantChanges.forThread, { threadId });
    return (
      <>
        {status === "CanLoadMore" && <button onClick={() => loadMore(pageSize)}>Older</button>}
        <main data-ready={changes !== undefined && status !== "LoadingFirstPage"}>
          {results.map((m) =>
            m.role === "user" ? (
              <UserMessage key={m.key} message={m} />
            ) : (
              <AssistantMessage key={m.key} message={m} changes={new Map(changes?.map((c) => [c._id as string, c]))} />
            ),
          )}
        </main>
      </>
    );
  }
  /** Shows the chat untrimmed and trimmed, waits for both to match and contain `text`, and returns the HTML. */
  const expectSameChat = async (text: string[], { pageSize = 40, allPages = false } = {}) => {
    const views = [false, true].map((trimmed) =>
      render(<ConvexProvider client={client(trimmed)}><Chat pageSize={pageSize} /></ConvexProvider>),
    );
    try {
      return await waitFor(() => {
        if (allPages) {
          const older = screen.queryAllByText("Older");
          older.forEach((button) => fireEvent.click(button));
          expect(older).toHaveLength(0);
        }
        // Open every collapsed list of lookups so each line is compared.
        document.querySelectorAll("button[aria-expanded=false]").forEach((button) => fireEvent.click(button));
        const [full, trimmed] = views.map((view) => view.container.querySelector("main")!);
        for (const part of text) expect(full.textContent).toContain(part);
        expect(trimmed.outerHTML).toBe(full.outerHTML);
        return full.outerHTML;
      }, { timeout: 15_000 });
    } finally {
      views.forEach((view) => view.unmount());
    }
  };
  const query = (args: Partial<MessagesArgs> = {}) =>
    student.query(api.assistant.messages, { threadId, paginationOpts: { numItems: 40, cursor: null }, ...args });
  return { t, threadId, student, untrimmed, query, expectSameChat };
}

const call = (toolCallId: string, toolName: string, input: unknown): Chunk => ({
  type: "tool-call", toolCallId, toolName, input: JSON.stringify(input),
});
const say = (text: string): Chunk[] => [
  { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: text }, { type: "text-end", id: "t" },
];

/**
 * Streams each step's chunks; `paused(i)` runs as step i starts, while the
 * reply is live. Waiting out the delta throttle first makes the new step's
 * opening chunk flush every result of the step before it.
 */
function scriptedModel(steps: Chunk[][], paused: (step: number) => Promise<void> = async () => {}) {
  let next = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      const step = next++;
      await new Promise((resolve) => setTimeout(resolve, 100));
      const chunks: Chunk[] = [
        { type: "text-end", id: "opening" },
        ...steps[step],
        {
          type: "finish",
          finishReason: { unified: steps[step].some((c) => c.type === "tool-call") ? "tool-calls" : "stop", raw: undefined },
          usage: { inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
        },
      ];
      return {
        stream: new ReadableStream<Chunk>({
          async start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "opening" });
            await paused(step);
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        }),
      };
    },
  });
}

beforeEach(() => vi.stubEnv("OPENAI_API_KEY", "test-only"));
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

it("streams and saves a reply that looks the same trimmed, while the model still reads full results", async () => {
  const { t, threadId, untrimmed, query, expectSameChat } = await setup();
  const { messageId } = await t.run((ctx) => saveMessage(ctx, components.agent, { threadId, userId, prompt: "Attendance?" }));
  await t.run(async (ctx) => {
    const row = (await ctx.db.query("assistantThreads").first())!;
    await ctx.db.patch(row._id, { runningSince: 1, promptMessageId: messageId });
  });

  const lookups = ["Read “Syllabus”", "Read “Locked page”", "Checked your tasks", "Read a bogus"];
  const model = scriptedModel(
    [
      [
        call("a", "read", { courseId: 1, kind: "syllabus" }),
        call("b", "read", { courseId: 1, kind: "page", id: "locked" }),
        call("c", "tasks", { status: "open" }),
        call("d", "read", { courseId: 1, kind: "bogus" }),
      ],
      [
        call("e", "makeChanges", { summary: "Plan reading", changes: [{ type: "createTask", title: "Read chapter 1" }] }),
        call("f", "makeChanges", { summary: "Bad", changes: [{ type: "deleteTask", ref: "local:nope" }] }),
      ],
      say("Attendance is required."),
      say("Sure."), // the next turn; the agent keeps the model it was created with
    ],
    async (step) => {
      if (step === 0 || step === 3) return;
      const [{ streamId }] = await t.run((ctx) => ctx.runQuery(components.agent.streams.list, { threadId }));
      const streamArgs = { kind: "deltas" as const, cursors: [{ streamId, cursor: 0 }] };
      const args = { threadId, paginationOpts: { numItems: 0, cursor: null }, streamArgs };
      // Deltas are written in the background: wait for this step's results.
      await waitFor(async () => {
        const chunks = JSON.stringify((await untrimmed(args)).streams);
        expect(chunks.match(/"tool-output-available"/g)).toHaveLength(step === 1 ? 3 : 5);
      }, { timeout: 15_000 });
      expect(JSON.stringify((await untrimmed(args)).streams)).toContain(SECRET);
      expect(JSON.stringify((await query(args)).streams)).not.toContain(SECRET);
      await expectSameChat(step === 1 ? lookups : [...lookups, "Read chapter 1", "Couldn’t make that change: "]);
    },
  );
  provider.model = model;
  await t.action(internal.assistantAgent.respond, { threadId, userId, promptMessageId: messageId, turn: 1 });

  const html = await expectSameChat([...lookups, "Read chapter 1", "Couldn’t make that change: ", "Attendance is required."]);
  expect(html).toContain('href="/courses/1/syllabus"');
  expect(JSON.stringify(await query())).not.toContain(SECRET);

  // The model's context comes from the component, in this turn and the next.
  expect(model.doStreamCalls).toHaveLength(3);
  expect(JSON.stringify(model.doStreamCalls[1].prompt)).toContain(SECRET);
  const followUp = await t.run((ctx) => saveMessage(ctx, components.agent, { threadId, userId, prompt: "Thanks" }));
  await t.action(internal.assistantAgent.respond, { threadId, userId, promptMessageId: followUp.messageId, turn: 2 });
  expect(JSON.stringify(model.doStreamCalls[3].prompt)).toContain(SECRET);
}, 60_000);

it("trims every stored result shape, on any page, and leaves optimistic sends working", async () => {
  const { t, threadId, untrimmed, query, expectSameChat } = await setup();
  const value = { source: { title: "Week 1", href: "/courses/1/pages/week-1", courseCanvasId: 1, extra: BIG }, text: BIG };
  const results = [
    { output: { type: "json" as const, value } },
    { output: { type: "text" as const, value: BIG } },
    { output: { type: "content" as const, value: [{ type: "text" as const, text: BIG }] } },
    { result: value }, // chats saved before results had an `output`
    { output: { type: "error-text" as const, value: "Timed out" }, isError: true },
  ];
  await t.run(async (ctx) => {
    for (const [i, result] of results.entries()) {
      const { messageId } = await saveMessage(ctx, components.agent, { threadId, userId, prompt: `Question ${i}` });
      const id = { toolCallId: `call${i}`, toolName: "read" };
      await saveMessages(ctx, components.agent, {
        threadId, userId, promptMessageId: messageId,
        messages: [
          { role: "assistant", content: [{ type: "tool-call", ...id, input: { courseId: 1, kind: "page" } }] },
          { role: "tool", content: [{ type: "tool-result", ...id, ...result }] },
          { role: "assistant", content: `Answer ${i}` },
        ] as Parameters<typeof saveMessages>[2]["messages"],
      });
    }
  });
  const all = results.flatMap((_, i) => [`Question ${i}`, `Answer ${i}`]);
  await expectSameChat([...all, "Week 1"]);
  // Pages of 3 separate some calls from their results.
  await expectSameChat([...all, "Week 1"], { pageSize: 3, allPages: true });

  const args = { threadId, paginationOpts: { numItems: 40, cursor: null } };
  const before = await query();
  expect(JSON.stringify(await untrimmed(args))).toContain(SECRET);
  expect(JSON.stringify(before)).not.toContain(SECRET);

  const setQuery = vi.fn();
  const store = { getAllQueries: () => [{ args, value: before }], getQuery: () => before, setQuery };
  optimisticallySendMessage(api.assistant.messages)(store as never, { threadId, prompt: "Next" });
  const page = setQuery.mock.lastCall![2].page as UIMessage[];
  expect(page[0]).toMatchObject({ role: "user", text: "Next", status: "pending", order: 5 });
  expect(page.slice(1)).toEqual(before.page);
}, 60_000);

it("keeps only valid fields, for static and dynamic tools and stream chunks", () => {
  const source = { title: "Syllabus", href: "/courses/1/syllabus", courseCanvasId: 1 };
  const output = { source: { ...source, body: BIG }, changeId: "c1", error: "No", text: BIG };
  const kept = { source, changeId: "c1", error: "No" };
  const untouched = [
    { type: "text", text: "Hi" },
    { type: "tool-makeChanges", toolCallId: "b", state: "input-available", input: { summary: "Plan" } },
    { type: "tool-output-error", toolCallId: "a", errorText: "Bad" },
  ];
  expect(
    trimToolOutputs([
      { type: "tool-read", toolCallId: "a", input: { id: "1" }, output },
      { type: "dynamic-tool", toolCallId: "a", toolName: "x", output },
      { type: "tool-output-available", toolCallId: "a", preliminary: true, output },
      ...untouched,
    ]),
  ).toEqual([
    { type: "tool-read", toolCallId: "a", input: { id: "1" }, output: kept },
    { type: "dynamic-tool", toolCallId: "a", toolName: "x", output: kept },
    { type: "tool-output-available", toolCallId: "a", preliminary: true, output: kept },
    ...untouched,
  ]);
  for (const bad of [undefined, null, BIG, [BIG], { source: { title: "No link" }, changeId: 1, error: {} }]) {
    expect(uiToolOutput(bad)).toEqual({});
  }
});
