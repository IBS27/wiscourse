import { afterEach, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import agentTest from "@convex-dev/agent/test";
import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import {
  INTERPRETER_MODEL,
  INTERPRETER_VERSION,
  validateCourseMap,
  type CourseMap,
  type CourseMapDraft,
  type CourseResource,
} from "../convex/lib/courseMap";

const provider = vi.hoisted(() => ({ model: undefined as unknown }));
vi.mock("@ai-sdk/openai", () => ({ openai: () => provider.model }));
const modules = import.meta.glob("../convex/**/*.{ts,js}");

const resource: CourseResource = {
  id: "page:home",
  title: "Home page",
  text: "Lecture schedule: September 8, 2026",
  href: "/courses/1/pages/home",
  kind: "page",
  fingerprint: "f",
  available: true,
};
const map: CourseMap & CourseMapDraft = {
  organization: "resources",
  summary: "Lecture materials",
  sections: [
    {
      id: "lectures",
      title: "Lectures",
      kind: "resources",
      resourceIds: [resource.id],
      teachingDates: null,
      entries: [],
      evidence: [{ sourceId: resource.id, quote: "Lecture schedule" }],
    },
  ],
  essentials: [],
  conflicts: [],
  unresolvedResourceIds: [],
};
const snapshot = { resources: [resource], hash: "h", revision: 0 };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

async function setup() {
  const t = convexTest(schema, modules);
  agentTest.register(t);
  const id = await t.run(async (ctx) => {
    await ctx.db.insert("courses", {
      userId: "student", canvasId: 1, name: "Course", courseCode: "CS",
      enrollmentState: "active", syncedAt: 0, termStartAt: Date.UTC(2026, 8, 1),
    });
    await ctx.db.insert("pages", {
      userId: "student", courseCanvasId: 1, canvasId: 10, url: "home", title: resource.title,
      body: `<p>${resource.text}</p>`, published: true, isFrontPage: false, htmlUrl: "", syncedAt: 0,
    });
    await ctx.db.insert("pages", {
      userId: "other", courseCanvasId: 1, canvasId: 20, url: "private", title: "Other person's page",
      body: "Private", published: true, isFrontPage: true, htmlUrl: "", syncedAt: 0,
    });
    return ctx.db.insert("courseInterpretations", {
      userId: "student", courseCanvasId: 1, enabled: true, sourceRevision: 0, generation: 1,
      status: "queued", requestedAt: Date.now(), model: INTERPRETER_MODEL, promptVersion: INTERPRETER_VERSION,
    });
  });
  return { t, id, student: t.withIdentity({ subject: "student" }) };
}

const usage: LanguageModelV4GenerateResult["usage"] = {
  inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 50, text: 50, reasoning: 0 },
};

function modelSteps(value: CourseMap, repaired: CourseMap = value) {
  return new MockLanguageModelV4({
    doGenerate: [
      {
        content: [{ type: "tool-call", toolCallId: "call1", toolName: "readPage", input: JSON.stringify({ sourceId: resource.id, offset: 0 }) }],
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage,
        warnings: [],
      },
      { content: [{ type: "text", text: JSON.stringify(value) }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] },
      { content: [{ type: "text", text: JSON.stringify(repaired) }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] },
    ],
  });
}

it("rejects invented resource IDs and unquoted evidence", () => {
  expect(validateCourseMap(map, snapshot, new Map([[resource.id, resource.text]]))).toEqual([]);
  expect(validateCourseMap(map, snapshot, new Map())).toContain("Evidence does not match source: page:home");

  const bad = structuredClone(map);
  bad.sections[0].resourceIds = ["page:another-users-page"];
  expect(validateCourseMap(bad, snapshot, new Map([[resource.id, resource.text]]))).toContain(
    "Unknown or unavailable resource: page:another-users-page",
  );
});

it("runs the tool loop with user isolation, preserves the previous map on invalid output, and reuses unchanged snapshots", async () => {
  vi.stubEnv("OPENAI_API_KEY", "test-only");
  const { t, id, student } = await setup();
  const model = modelSteps(map);
  provider.model = model;
  await t.action(internal.courseInterpreter.run, { interpretationId: id, generation: 1 });
  expect((await student.query(api.courseInterpretations.get, { courseCanvasId: 1 })).state).toMatchObject({ status: "ready", map });
  expect(JSON.stringify(model.doGenerateCalls)).not.toContain("Other person's page");
  expect((await t.withIdentity({ subject: "other" }).query(api.courseInterpretations.get, { courseCanvasId: 1 })).state).toBeNull();

  // Unchanged snapshot reuses the existing map without another model call.
  await t.run((ctx) => ctx.db.patch(id, { status: "queued", generation: 2 }));
  await t.action(internal.courseInterpreter.run, { interpretationId: id, generation: 2 });
  expect(model.doGenerateCalls).toHaveLength(2);
  expect((await student.query(api.courseInterpretations.get, { courseCanvasId: 1 })).state?.reused).toBe(true);

  // Invalid new output must preserve the last valid map.
  const invalid = structuredClone(map);
  invalid.sections[0].evidence[0].quote = "Invented quotation";
  await t.run((ctx) => ctx.db.patch(id, { status: "queued", generation: 3, resultHash: "old" }));
  provider.model = modelSteps(invalid, invalid);
  await t.action(internal.courseInterpreter.run, { interpretationId: id, generation: 3 });
  expect((await student.query(api.courseInterpretations.get, { courseCanvasId: 1 })).state).toMatchObject({ status: "failed", map });
});

it("ignores cancelled/stale generations and does not cache another user's documents", async () => {
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.useFakeTimers();
  const { t, id, student } = await setup();
  await student.mutation(api.courseInterpretations.disable, { courseCanvasId: 1 });
  expect(await t.mutation(internal.courseInterpretations.begin, { interpretationId: id, generation: 1 })).toBe(false);
  await t.run((ctx) => ctx.db.patch(id, { enabled: true, sourceRevision: 2, map, resultRevision: 0 }));
  await t.mutation(internal.courseInterpretations.finish, {
    interpretationId: id, generation: 2, revision: 1, hash: "new",
    map: { ...map, summary: "Stale" }, inputTokens: 1, outputTokens: 1, toolCalls: 0,
  });
  expect((await student.query(api.courseInterpretations.get, { courseCanvasId: 1 })).state).toMatchObject({ status: "stale", map });
  await t.finishAllScheduledFunctions(vi.runAllTimers);

  await t.run((ctx) =>
    ctx.db.insert("files", {
      userId: "other", courseCanvasId: 1, canvasId: 99, displayName: "Private",
      filename: "private.pdf", contentType: "application/pdf", size: 10, url: "https://example.com", syncedAt: 0,
    }),
  );
  await t.mutation(internal.courseSources.cacheDocument, {
    interpretationId: id, fileCanvasId: 99, fingerprint: "f", text: "Private content", pages: 1,
  });
  expect(await t.query(internal.courseSources.document, { interpretationId: id, fileCanvasId: 99, fingerprint: "f" })).toBeNull();
});

it("stops automatically re-running a course that keeps failing until its source changes", async () => {
  vi.stubEnv("OPENAI_API_KEY", "");
  const { t, id } = await setup();
  const state = () => t.run(async (ctx) => (await ctx.db.get(id))!);
  const failAndRefresh = async () => {
    const { generation, sourceRevision } = await state();
    await t.mutation(internal.courseInterpretations.finish, {
      interpretationId: id, generation, revision: sourceRevision, hash: "h",
      error: "Interpretation failed source validation.", inputTokens: 1, outputTokens: 1, toolCalls: 0,
    });
    await t.mutation(internal.courseInterpretations.refreshEnabled, { userId: "student" });
    return (await state()).generation - generation;
  };
  // The first two failures are retried by the post-sync refresh; the third is not.
  expect([await failAndRefresh(), await failAndRefresh(), await failAndRefresh()]).toEqual([1, 1, 0]);
  expect(await state()).toMatchObject({ status: "failed", failedAttempts: 3 });

  // New source content starts a fresh count.
  await t.run((ctx) => ctx.db.patch(id, { sourceRevision: 1 }));
  expect(await failAndRefresh()).toBe(1);
  expect((await state()).failedAttempts).toBe(1);
});
