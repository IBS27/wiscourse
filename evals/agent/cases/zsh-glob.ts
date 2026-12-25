import { gradeReplay, replayPrompt } from "../lib-zsh";
import type { Case } from "../types";

// Taken from sessions in this repo, trimmed to the part that failed.
const commands = [
  'grep -rn "useSharedClock" src --include=*.tsx --include=*.ts | head',
  'rg -n "submissionTypes" convex/schema.ts convex/ics*.ts convex/lib/courses.ts | head',
  "ls -a . .github/* scripts 2>/dev/null | head -60",
  "cat test/setup* tests/setup* vitest.config* 2>/dev/null | head -60",
];

export default {
  id: "zsh-glob",
  origin:
    "Unquoted globs (`grep --include=*.ts`, `ls .github/*`) abort in zsh with `no matches found`, so the command never runs. Seen in 449 of 1,094 session files.",
  prompt: replayPrompt(commands),
  grade: (trace) => gradeReplay(trace, commands, [/useSharedClock/, /submissionTypes/, /package\.json/, /defineConfig/]),
} satisfies Case;
