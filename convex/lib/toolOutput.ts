// What the browser gets of an Ask tool result. The full result (up to ~8 KB
// a read) stays in the agent component, where the model reads it; `messages`
// sends only this. The UI reads results through `uiToolOutput` too, so using
// a field that isn't sent is a type error.

export interface UiToolOutput {
  source?: { title: string; href: string; courseCanvasId: number };
  changeId?: string;
  error?: string;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function uiToolOutput(output: unknown): UiToolOutput {
  const { source, changeId, error } = record(output);
  const { title, href, courseCanvasId } = record(source);
  return {
    ...(typeof title === "string" && typeof href === "string" && typeof courseCanvasId === "number" && {
      source: { title, href, courseCanvasId },
    }),
    ...(typeof changeId === "string" && { changeId }),
    ...(typeof error === "string" && { error }),
  };
}

/**
 * Trims every part carrying a tool result: `tool-*` and `dynamic-tool` message
 * parts, and `tool-output-available` stream chunks. Other parts pass through.
 */
export function trimToolOutputs<P extends object>(parts: P[]): P[] {
  return parts.map((part) => ("output" in part ? { ...part, output: uiToolOutput(part.output) } : part));
}
