// `convex/assistant.ts` calls the agent component directly so that its small
// queries don't load the AI SDK. That repeats a few lines of the library, so
// these compare against the installed library: an upgrade that changes them fails here.
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, it } from "vitest";
import { convexTest } from "convex-test";
import { v } from "convex/values";
import { paginationOptsValidator, queryGeneric } from "convex/server";
import agentTest from "@convex-dev/agent/test";
import { createThread, listStreams, listUIMessages, saveMessage, syncStreams, vStreamArgs } from "@convex-dev/agent";
import schema from "../convex/schema";
import * as assistant from "../convex/assistant";
import { api, components } from "../convex/_generated/api";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";

type MessagesArgs = (typeof api.assistant.messages)["_args"];

it("keeps the AI SDK and zod out of what assistant.ts loads once deployed", async () => {
  // As in `convex deploy`: every entry point in one split build, "use node" files apart.
  const dir = path.resolve(import.meta.dirname, "../convex");
  const convexRequire = createRequire(createRequire(import.meta.url).resolve("convex/package.json"));
  const esbuild = convexRequire("esbuild") as typeof import("esbuild");
  const entryPoints = readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => /^[^.]+\.ts$/.test(file) && file !== "schema.ts" && !file.startsWith("_generated"))
    .map((file) => path.join(dir, file))
    .filter((file) => !/^\s*["']use node["']/m.test(readFileSync(file, "utf8")));
  const { metafile } = await esbuild.build({
    entryPoints, outbase: dir, outdir: "out", write: false, metafile: true,
    bundle: true, splitting: true, treeShaking: true, minifySyntax: true,
    format: "esm", platform: "browser", target: "esnext", conditions: ["convex", "module"],
    external: ["node:async_hooks", "async_hooks"], // shimmed by convex
    define: { "process.env.NODE_ENV": '"production"' },
  });

  const loaded = (entry: string) => {
    const files = new Set<string>();
    const visit = (file: string) => {
      const output = metafile.outputs[file];
      if (output === undefined || files.has(file)) return;
      files.add(file);
      for (const { path: next, kind } of output.imports) if (kind === "import-statement") visit(next);
    };
    visit(`out/${entry}.js`);
    const sources = [...files].flatMap((file) => Object.keys(metafile.outputs[file].inputs));
    return ["ai", "zod"].filter((name) => sources.some((source) => source.includes(`node_modules/${name}/`)));
  };
  expect(loaded("assistantMessages")).toEqual(["ai", "zod"]); // the check can see them
  expect(metafile.outputs["out/assistant.js"]).toBeDefined();
  expect(loaded("assistant")).toEqual([]);
}, 30_000);

/** A chat with three exchanges, then a finished, a stopped and two in-progress streams. */
async function setup() {
  const t = convexTest(schema, modules);
  agentTest.register(t);
  const seeded = await t.run(async (ctx) => {
    const threadId = await createThread(ctx, components.agent, { userId });
    await ctx.db.insert("assistantThreads", {
      userId, threadId, title: "Plans", titled: true, lastMessageAt: 0, runningSince: Date.now(),
    });
    for (const n of [1, 2, 3]) {
      const { messageId } = await saveMessage(ctx, components.agent, { threadId, userId, prompt: `Question ${n}` });
      await saveMessage(ctx, components.agent, {
        threadId, promptMessageId: messageId, message: { role: "assistant", content: `Answer ${n}` },
      });
    }
    const stream = async (order: number, stepOrder: number) => {
      const streamId = await ctx.runMutation(components.agent.streams.create, {
        threadId, userId, order, stepOrder, agentName: "Ask", format: "UIMessageChunk",
      });
      for (const start of [0, 1, 2]) {
        await ctx.runMutation(components.agent.streams.addDelta, {
          streamId, start, end: start + 1, parts: [{ type: "text-delta", id: "t", delta: `word${start} ` }],
        });
      }
      return streamId;
    };
    const finished = await stream(3, 1);
    await ctx.runMutation(components.agent.streams.finish, { streamId: finished });
    const stopped = await stream(3, 2);
    await ctx.runMutation(components.agent.streams.abort, { streamId: stopped, reason: "Stopped" });
    return { threadId, finished, stopped, live: [await stream(4, 1), await stream(5, 1)] };
  });
  const library = (args: MessagesArgs) =>
    t.run(async (ctx) => ({
      ...(await listUIMessages(ctx, components.agent, args)),
      streams: await syncStreams(ctx, components.agent, args),
    }));
  return { t, ...seeded, library, student: t.withIdentity({ subject: userId }), other: t.withIdentity({ subject: "other" }) };
}

it("returns exactly what the library returns, for pages, finished streams and live ones", async () => {
  const { threadId, finished, stopped, live, library, student } = await setup();
  const none = { cursor: null, numItems: 0 };
  const same = async (args: Omit<MessagesArgs, "threadId">) => {
    const result = await student.query(api.assistant.messages, { threadId, ...args });
    expect(result).toEqual(await library({ threadId, ...args }));
    return result;
  };

  const first = await same({ paginationOpts: { cursor: null, numItems: 2 } });
  expect(first.page).not.toHaveLength(0);
  expect(first.isDone).toBe(false);
  const second = await same({ paginationOpts: { cursor: first.continueCursor, numItems: 40 } });
  expect(second.page).not.toHaveLength(0);
  await same({ paginationOpts: { cursor: null, endCursor: first.continueCursor, numItems: 2 } });
  await same({ paginationOpts: { cursor: first.continueCursor, numItems: 0 } });

  const list = await same({ paginationOpts: none, streamArgs: { kind: "list" } });
  expect(list.streams).toMatchObject({ messages: [{ streamId: live[1] }, { streamId: live[0] }] });
  const later = await same({ paginationOpts: none, streamArgs: { kind: "list", startOrder: 5 } });
  expect(later.streams).toMatchObject({ messages: [{ streamId: live[1] }] });

  // Different cursors: from the start, resuming mid-reply, already caught up.
  const cursors = [
    { streamId: finished, cursor: 0 }, { streamId: live[1], cursor: 2 },
    { streamId: live[0], cursor: 3 }, { streamId: stopped, cursor: 1 },
  ];
  const deltas = await same({ paginationOpts: none, streamArgs: { kind: "deltas", cursors } });
  expect(deltas.streams?.kind === "deltas" && deltas.streams.deltas.map((d) => [d.streamId, d.start])).toEqual([
    [finished, 0], [finished, 1], [finished, 2], [live[1], 2], [stopped, 1], [stopped, 2],
  ]);

  const exported = (query: unknown) => JSON.parse((query as { exportArgs(): string }).exportArgs()) as unknown;
  expect(exported(assistant.messages)).toEqual(
    exported(queryGeneric({
      args: { threadId: v.string(), paginationOpts: paginationOptsValidator, streamArgs: vStreamArgs },
      handler: () => null,
    })),
  );
});

it("gives another user nothing, and lets only the owner stop the live streams", async () => {
  const { t, threadId, live, student, other } = await setup();
  const empty = { page: [], isDone: true, continueCursor: "" };
  for (const stranger of [other, t]) {
    for (const args of [
      { paginationOpts: { cursor: null, numItems: 40 } },
      { paginationOpts: { cursor: null, numItems: 0 }, streamArgs: { kind: "list" as const } },
      {
        paginationOpts: { cursor: null, numItems: 0 },
        streamArgs: { kind: "deltas" as const, cursors: [{ streamId: live[0], cursor: 0 }] },
      },
    ]) {
      expect(await stranger.query(api.assistant.messages, { threadId, ...args })).toEqual(empty);
    }
    await expect(stranger.mutation(api.assistant.stop, { threadId })).rejects.toThrow();
    await expect(stranger.mutation(api.assistant.send, { threadId, prompt: "Hi" })).rejects.toThrow();
  }

  const streams = (status: "streaming" | "aborted") =>
    t.run((ctx) => listStreams(ctx, components.agent, { threadId, includeStatuses: [status] }));
  expect(await streams("streaming")).toHaveLength(2);
  await student.mutation(api.assistant.stop, { threadId });
  expect(await streams("streaming")).toEqual([]);
  expect(await streams("aborted")).toHaveLength(3);
});

it("saves a sent message as the library would", async () => {
  const { t, threadId, student } = await setup();
  await t.run(async (ctx) => {
    const row = (await ctx.db.query("assistantThreads").first())!;
    await ctx.db.patch(row._id, { runningSince: undefined });
  });
  const newest = async () => {
    const { page } = await t.run((ctx) =>
      ctx.runQuery(components.agent.messages.listMessagesByThreadId, {
        threadId, order: "desc", paginationOpts: { cursor: null, numItems: 1 },
      }),
    );
    const { _id, _creationTime, order, ...message } = page[0];
    return { id: _id, at: _creationTime, order, message };
  };
  await t.run((ctx) => saveMessage(ctx, components.agent, { threadId, userId, prompt: "Plan my week" }));
  const expected = await newest();
  await student.mutation(api.assistant.send, { threadId, prompt: "Plan my week" });
  const sent = await newest();
  expect(sent.message).toEqual(expected.message);
  expect(sent.order).toBe(expected.order + 1);
  expect(await t.run((ctx) => ctx.db.query("assistantThreads").first())).toMatchObject({ promptMessageId: sent.id });
});
