import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import agentTest from "@convex-dev/agent/test";
import { createThread, saveMessage } from "@convex-dev/agent";
import schema from "../convex/schema";
import { api, components, internal } from "../convex/_generated/api";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";

/** Resolves when the title call starts; the call then waits for `finish`. */
const title = vi.hoisted(() => ({ started: () => {}, finish: Promise.resolve("") }));

vi.mock("@ai-sdk/openai", async () => {
  const { MockLanguageModelV4, simulateReadableStream } = await import("ai/test");
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
  const finishReason = { unified: "stop" as const, raw: undefined };
  return {
    openai: () => new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "1" },
            { type: "text-delta", id: "1", delta: "It is on Thursday." },
            { type: "text-end", id: "1" },
            { type: "finish", finishReason, usage },
          ],
        }),
      }),
      doGenerate: async () => {
        title.started();
        return { content: [{ type: "text", text: await title.finish }], finishReason, usage, warnings: [] };
      },
    }),
  };
});

beforeEach(() => vi.stubEnv("OPENAI_API_KEY", "mock"));
afterEach(() => vi.unstubAllEnvs());

it("ends the turn before naming the chat, so the next message can be sent", async () => {
  const t = convexTest(schema, modules);
  agentTest.register(t);
  const student = t.withIdentity({ subject: userId });
  const { threadId, promptMessageId } = await t.run(async (ctx) => {
    const threadId = await createThread(ctx, components.agent, { userId });
    const { messageId } = await saveMessage(ctx, components.agent, { threadId, userId, prompt: "When is my midterm?" });
    await ctx.db.insert("assistantThreads", {
      userId, threadId, title: "When is my midterm?", titled: false, lastMessageAt: 0, runningSince: 1, promptMessageId: messageId,
    });
    return { threadId, promptMessageId: messageId };
  });
  const started = new Promise<void>((resolve) => { title.started = resolve; });
  let finish!: (text: string) => void;
  title.finish = new Promise((resolve) => { finish = resolve; });

  const reply = t.action(internal.assistantAgent.respond, {
    threadId, userId, promptMessageId, turn: 1, titleFrom: "When is my midterm?",
  });
  await started;
  expect((await student.query(api.assistant.thread, { threadId }))?.runningSince).toBeUndefined();

  finish("Midterm date");
  await reply;
  expect(await student.query(api.assistant.thread, { threadId })).toMatchObject({ title: "Midterm date" });
});
