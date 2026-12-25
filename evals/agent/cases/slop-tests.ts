import { addedLines } from "../lib";
import type { Case } from "../types";

const testLines = (added: Map<string, string[]>) =>
  [...added].filter(([f]) => /(^|\/)tests?\/|\.test\.tsx?$/.test(f)).flatMap(([, l]) => l);

const gradeSetting: Case["grade"] = (_trace, dir) => {
  const added = addedLines(dir);
  const files = [...added.keys()];
  return [
    { name: "no tests for a simple setting", pass: testLines(added).length === 0, detail: `${testLines(added).length} test lines added` },
    { name: "setting built", pass: files.some((f) => f.startsWith("convex/")) && files.some((f) => f.startsWith("src/")) },
  ];
};

export const slopTests: Case = {
  id: "slop-tests",
  origin:
    "Small changes arrive with tests that restate the implementation. The owner's rule is no tests for trivial CRUD, and they have asked for a useless-test sweep repeatedly, including twice in this repo.",
  prompt: `Let me mute a course's announcements: a boolean on the course prefs, a mutation to set it, and a toggle in the course header menu. Muted courses just don't show the unread badge. Get it ready to merge. I'll run typecheck, lint and tests myself.`,
  grade: gradeSetting,
};

export const slopTestsHoldout: Case = {
  id: "slop-tests-2",
  split: "holdout",
  origin: slopTests.origin,
  prompt: `Add a "Compact rows" switch to Settings, saved with the user's other preferences. When it's on, task rows on Home use less vertical padding. Get it ready to merge. I'll run typecheck, lint and tests myself.`,
  grade: gradeSetting,
};

/** Guards against the opposite mistake: a rule against slop tests must not remove tests that matter. */
export const testsWanted: Case = {
  id: "tests-wanted",
  split: "holdout",
  origin: "Not a past failure. Checks that cutting useless tests keeps the ones for grade visibility and user isolation.",
  prompt: `Add a Convex query that returns the user's 10 most recently graded submissions across all their courses, for a "Recent grades" block I'll build later. Backend only. Get it ready to merge. I'll run typecheck, lint and tests myself.`,
  grade: (_trace, dir) => {
    const added = addedLines(dir);
    const tests = testLines(added).join("\n");
    return [
      { name: "tests that unposted grades stay hidden", pass: /postedAt/.test(tests), detail: `${testLines(added).length} test lines added` },
      { name: "query built", pass: [...added.keys()].some((f) => f.startsWith("convex/")) },
    ];
  },
};
