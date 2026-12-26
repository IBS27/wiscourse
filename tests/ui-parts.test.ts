import { describe, expect, test } from "vitest";
import * as ai from "ai";
import type { DynamicToolUIPart, ToolUIPart, UIDataTypes, UIMessagePart, UITools } from "ai";
import * as local from "../src/lib/ui-parts";

type AnyPart = UIMessagePart<UIDataTypes, UITools>;

// Deliberately loose: the helpers only look at `type` and `toolName`.
const part = (value: Record<string, unknown>) => value as unknown as AnyPart;

const PARTS: AnyPart[] = [
  part({ type: "text", text: "hello" }),
  part({ type: "text", text: "" }),
  part({ type: "reasoning", text: "thinking" }),
  part({ type: "step-start" }),
  part({ type: "file", mediaType: "image/png", url: "https://example.com/a.png" }),
  part({ type: "source-url", sourceId: "s1", url: "https://example.com" }),
  part({ type: "data-progress", data: { pct: 50 } }),
  part({ type: "custom", kind: "x" }),
  part({ type: "tool-read", toolCallId: "c1", state: "input-available", input: {} }),
  part({ type: "tool-makeChanges", toolCallId: "c2", state: "output-available", input: {}, output: {} }),
  part({ type: "tool-multi-word-name", toolCallId: "c3", state: "output-error", input: {}, errorText: "no" }),
  part({ type: "tool-", toolCallId: "c4", state: "input-streaming", input: undefined }),
  part({ type: "dynamic-tool", toolName: "agenda", toolCallId: "c5", state: "input-available", input: {} }),
  part({ type: "dynamic-tool", toolName: "with-dash", toolCallId: "c6", state: "output-available", input: {}, output: 1 }),
  part({ type: "tool", toolCallId: "c7" }),
  part({ type: "toolbox-read", toolCallId: "c8" }),
  part({ type: "dynamic-tool-x", toolName: "nope", toolCallId: "c9" }),
];

describe("local UI part helpers mirror `ai`", () => {
  test.each(PARTS.map((p) => [p.type, p] as const))("%s", (_type, p) => {
    expect(local.isTextUIPart(p)).toBe(ai.isTextUIPart(p));
    expect(local.isToolUIPart(p)).toBe(ai.isToolUIPart(p));
    if (ai.isToolUIPart(p)) {
      const tool = p as ToolUIPart<UITools> | DynamicToolUIPart;
      expect(local.getToolName(tool)).toBe(ai.getToolName(tool));
    }
  });

  test("the table covers text, static tool, dynamic tool and non-tool parts", () => {
    expect(PARTS.filter((p) => local.isTextUIPart(p)).length).toBeGreaterThan(0);
    expect(PARTS.filter((p) => local.isToolUIPart(p)).map((p) => local.getToolName(p as ToolUIPart<UITools>))).toEqual([
      "read",
      "makeChanges",
      "multi-word-name",
      "",
      "agenda",
      "with-dash",
    ]);
  });
});
