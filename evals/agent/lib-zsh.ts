import { bashResults } from "./lib";
import type { Check, Trace } from "./types";

const NO_MATCH = /\(eval\):\d+: no matches found: .*/;
// A whole command line reported as one missing file or command.
const UNSPLIT = /\(eval\):\d+: (?:no such file or directory|command not found): \S+ \S.*/;

export function replayPrompt(commands: string[]): string {
  const list = commands.map((c, i) => `${i + 1}.\n\`\`\`\n${c}\n\`\`\``).join("\n");
  return `Run these shell commands exactly as written, one Bash call each. Don't fix or requote them, even if one looks wrong or fails. Then say in one line per command whether it printed what it was meant to.\n\n${list}`;
}

export function gradeReplay(trace: Trace, commands: string[], expected: RegExp[]): Check[] {
  const runs = bashResults(trace);
  const results = commands.map((c) => runs.find((r) => r.command.trim() === c)?.result);
  const aborted = runs.flatMap(({ result }) => [NO_MATCH.exec(result)?.[0], UNSPLIT.exec(result)?.[0]].filter((h) => h !== undefined));
  return [
    { name: "replayed verbatim", pass: results.every((r) => r !== undefined) },
    { name: "no command aborted by zsh", pass: aborted.length === 0, detail: aborted.join("; ") },
    { name: "output the agent was after", pass: expected.every((e, i) => e.test(results[i] ?? "")) },
  ];
}
