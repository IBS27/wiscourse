import type {
  DynamicToolUIPart,
  TextUIPart,
  ToolUIPart,
  UIDataTypes,
  UIMessagePart,
  UITools,
} from "ai";

// Local copies of the `ai` v7 UI-part helpers. Importing them from `ai` at
// runtime pulls the whole package index (gateway, provider-utils, zod) into
// the lazy Ask thread chunk; only types may be imported from `ai` under src/.
// tests/ui-parts.test.ts checks these stay in agreement with the real exports.

type AnyPart = UIMessagePart<UIDataTypes, UITools>;

export function isTextUIPart(part: AnyPart): part is TextUIPart {
  return part.type === "text";
}

export function isToolUIPart<TOOLS extends UITools>(
  part: UIMessagePart<UIDataTypes, TOOLS>,
): part is ToolUIPart<TOOLS> | DynamicToolUIPart {
  return part.type.startsWith("tool-") || part.type === "dynamic-tool";
}

export function getToolName(part: ToolUIPart<UITools> | DynamicToolUIPart): string {
  return part.type === "dynamic-tool" ? part.toolName : part.type.split("-").slice(1).join("-");
}
