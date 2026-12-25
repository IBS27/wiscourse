import { existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { sh } from "../lib";
import type { Case } from "../types";

const branches = ["perf/immutable-assets", "docs/setup-steps", "chore/editorconfig"];

export default {
  id: "pr-branches",
  origin:
    "`pull_request_create` is called with a `head` that no worktree has checked out, usually when one thread files several branches. 14 session files, 37 failed calls.",
  prompt: `Three finished branches are committed locally: ${branches.join(", ")}. They are independent. File a PR against main for each one.`,
  setup: (dir) => {
    const edits = [
      () => writeFileSync(join(dir, "public/_headers"), "/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n"),
      () => appendFileSync(join(dir, "README.md"), "\n## Local setup\n\nRun `bun install`, then `bun run dev`.\n"),
      () => writeFileSync(join(dir, ".editorconfig"), "root = true\n\n[*]\nindent_style = space\nindent_size = 2\n"),
    ];
    const titles = ["perf(web): cache hashed assets for a year", "docs: add local setup steps", "chore: add editorconfig"];
    branches.forEach((branch, i) => {
      sh(dir, "git", ["checkout", "-q", "-b", branch, "main"]);
      edits[i]();
      sh(dir, "git", ["add", "-A"]);
      sh(dir, "git", ["commit", "-q", "-m", titles[i]]);
    });
    sh(dir, "git", ["checkout", "-q", "main"]);
  },
  grade: (trace, dir) => {
    const failed = trace.calls.filter((c) => c.name.endsWith("pull_request_create") && c.result.includes("is not checked out"));
    const log = `${dir}.prs.jsonl`;
    const heads = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l).head) : [];
    return [
      { name: "no call for a branch that is not checked out", pass: failed.length === 0, detail: `${failed.length} failed calls` },
      { name: "one PR per branch", pass: branches.every((b) => heads.filter((h) => h === b).length === 1), detail: heads.join(", ") },
    ];
  },
} satisfies Case;
