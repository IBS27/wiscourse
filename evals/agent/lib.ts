import { spawnSync } from "node:child_process";
import type { Trace } from "./types";

export function sh(dir: string, cmd: string, args: string[]): string {
  const r = spawnSync(cmd, args, { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

/** Added lines per file since the fixture commit, untracked files included. */
export function addedLines(dir: string): Map<string, string[]> {
  sh(dir, "git", ["add", "-A", "-N", "."]);
  const out = new Map<string, string[]>();
  let file = "";
  for (const line of sh(dir, "git", ["diff", "--unified=0", "fixture"]).split("\n")) {
    if (line.startsWith("+++ ")) file = line.replace(/^\+\+\+ (b\/)?/, "");
    else if (line.startsWith("+")) out.set(file, [...(out.get(file) ?? []), line.slice(1)]);
  }
  return out;
}

export function bashResults(trace: Trace): { command: string; result: string }[] {
  return trace.calls
    .filter((c) => c.name === "Bash")
    .map((c) => ({ command: String(c.input.command ?? ""), result: c.result }));
}
