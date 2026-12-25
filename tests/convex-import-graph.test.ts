import { readFileSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

// Convex evaluates a function's whole import graph each time it starts one, so
// one import in a shared file can slow every query. This walks the runtime
// imports (type-only ones are erased) of each backend module.
const root = path.resolve(import.meta.dirname, "../convex");
const importLine = /^(?:import|export)\s+(?!type\b)(?:([^"';]*?)\s*from\s*)?"([^"]+)"/gm;

function reached(entry: string): Set<string> {
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(path.relative(root, file))) return;
    seen.add(path.relative(root, file));
    for (const [, names, source] of readFileSync(file, "utf8").matchAll(importLine)) {
      const named = names?.match(/^\{([^}]*)\}$/)?.[1].split(",").map((name) => name.trim()).filter(Boolean);
      if (named?.every((name) => name.startsWith("type "))) continue;
      if (!source.startsWith(".")) seen.add(source);
      else {
        const target = path.resolve(path.dirname(file), source);
        if (existsSync(`${target}.ts`)) visit(`${target}.ts`);
      }
    }
  };
  visit(path.join(root, entry));
  return seen;
}

const entries = readdirSync(root).filter((name) => name.endsWith(".ts") && !name.endsWith(".d.ts"));

it("keeps zod out of every backend module except the two that call a model", () => {
  expect(entries.filter((entry) => reached(entry).has("zod"))).toEqual(["assistantAgent.ts", "courseInterpreter.ts"]);
});

it("keeps the full schema out of the modules the app subscribes to", () => {
  const subscribed = [
    "calendar.ts", "courses.ts", "discussions.ts", "files.ts", "grades.ts", "inbox.ts", "meetings.ts",
    "modules.ts", "pages.ts", "prefs.ts", "quizzes.ts", "search.ts", "seenState.ts", "todos.ts",
  ];
  expect(subscribed.filter((entry) => reached(entry).has("schema.ts"))).toEqual([]);
});
